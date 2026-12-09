// The scan cursor and the ledger gap, on pages that the public testnet RPC sent on 2026-12-09.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { ledgerOfCursor } from "../src/decode.js";
import { ingestOnce, type EventPage, type EventSource, type IngestContext } from "../src/ingest.js";

const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const TOPIC = ["AAAADwAAAAhzdHJhdGVneQ==", "AAAAEgAAAAAAAAAAMapW20Zzo/dka/t2TOHFy8Qe81hsjjpEirdFfv7w1SY="];

// A `strategy` event as the RPC sends it. The value is the one of the event at ledger 6139298.
function strategyEvent(id: string, ledger: number, ledgerClosedAt: string, txHash: string) {
  return {
    type: "contract",
    ledger,
    ledgerClosedAt,
    contractId: VAULT,
    id,
    txHash,
    topic: TOPIC,
    value:
      "AAAAEAAAAAEAAAAHAAAABQAAAAAAAABjAAAAEgAAAAF3Ndv8aFDp7DSzs7nRnolGXwOGqiNIRhkATdU91F8SlwAAABIAAAAB15KLcsJwPM/q9+uf9O9NUEpVqLl5/JtFDqLIQrTRzmEAAAAKAAAAAAAAAAAAAAAAABMdJAAAAAoAAAAAAAAAAAAAAAAAmm3jAAAACgAAAAAAAAAAAAAAADtKJMAAAAAKAAAAAAAAAAAAAAAAO0nWJA==",
  };
}

const event = {
  l6035859: strategyEvent("0025923817008312320-0000000007", 6035859, "2026-12-02T09:15:41Z", "3adec9c92f49cb6b247d331a90c16e7f7c4d1ffb86ccaf42712569bf388496db"),
  l6044919: strategyEvent("0025962729412009984-0000000007", 6044919, "2026-12-02T21:50:42Z", "86213cb6058e2733c212a4a02d9829d7e8edf6a7d71eaa1fb428a6abe40028ff"),
  l6050319: strategyEvent("0025985922235420672-0000000007", 6050319, "2026-12-03T05:20:42Z", "42193d48f620491ec90da674ec2a31bf422211465cf1d63041601ff7905c2f42"),
  l6050619: strategyEvent("0025987210725666816-0000000007", 6050619, "2026-12-03T05:45:42Z", "aa614d3063fccc40aad69956bee15520bf6ba251c4f2afd862b226e17d781d12"),
  l6051039: strategyEvent("0025989014611841024-0000000007", 6051039, "2026-12-03T06:20:42Z", "00d88af0cfaf1d57f42604351093f2e7828f8f164782cfa104a75dc792a16b11"),
  l6053259: strategyEvent("0025998549439275008-0000000007", 6053259, "2026-12-03T09:25:42Z", "71acd8607fe202dd35358fa4f77468cc9123efd313153c9aec9aab66c78c5823"),
  l6139298: strategyEvent("0026368084130451456-0000000007", 6139298, "2026-12-08T08:55:39Z", "9e5940e29f908dcf492e8695fddba110179521d389a2892c46cbe91ed74be386"),
  l6141758: strategyEvent("0026378649749987328-0000000007", 6141758, "2026-12-08T12:20:39Z", "c91290c92a60caa216dc044386d3430f818ef20884a1c0f83127a48b3875f29a"),
  l6142178: strategyEvent("0026380453636268032-0000000007", 6142178, "2026-12-08T12:55:39Z", "eef6cb5d414d883ccae23b39c6bccf5d8418b9e0e71d2f37225a556f677e5b8e"),
  l6144458: strategyEvent("0026390246161702912-0000000007", 6144458, "2026-12-08T16:05:39Z", "b575765bac9032cd04e99f3b5dacb08a898df228a82bf606780a26fa1e408ac5"),
};

// The cursors as the RPC sent them.
const CURSOR = {
  // End of a scan window of 10000 ledgers that started at 6138774.
  windowEnd: "0026408783240495103-4294967295",
  // The latest ledger, 6156055. The next page gives the same cursor.
  tip: "0026440059192344575-4294967295",
  // A page that the limit cut: the cursor is the id of its last event.
  cutAt6044919: "0025962729412009984-0000000007",
  cutAt6050619: "0025987210725666816-0000000007",
  // End of the window that started at 6050619.
  windowEnd6060618: "0026030160398516223-4294967295",
};
const LATEST = 6156055;
const OLDEST = 6035096;
// The text of the RPC for a start ledger outside its window.
const RANGE_ERROR = "startLedger must be within the ledger range: 6035105 - 6156064";

// The first start of the service with no START_LEDGER: three requests, and the scan is complete.
const COLD_START: Record<string, EventPage> = {
  "start 6138774": {
    events: [event.l6139298, event.l6141758, event.l6142178, event.l6144458],
    cursor: CURSOR.windowEnd,
    latestLedger: LATEST,
  },
  [CURSOR.windowEnd]: { events: [], cursor: CURSOR.tip, latestLedger: LATEST },
  [CURSOR.tip]: { events: [], cursor: CURSOR.tip, latestLedger: LATEST },
};

function recordedSource(pages: Record<string, EventPage | Error>, latest: number, oldest: number | null | Error) {
  const requests: string[] = [];
  const source: EventSource = {
    latestLedger: async () => latest,
    oldestLedger: async () => {
      if (oldest instanceof Error) throw oldest;
      return oldest;
    },
    getEvents: async (request) => {
      const key = "cursor" in request ? request.cursor : `start ${request.startLedger}`;
      requests.push(key);
      const page = pages[key];
      assert.ok(page, `no recorded page for the request "${key}"`);
      if (page instanceof Error) throw page;
      return page;
    },
  };
  return { source, requests };
}

// The tables that the scan uses, in memory.
function memoryDb(lastLedger?: number) {
  const state = new Map<string, number>();
  if (lastLedger !== undefined) state.set(VAULT, lastLedger);
  const gaps: { id: number; contractId: string; fromLedger: number; toLedger: number; resolvedAt: Date | null }[] = [];
  const events = new Map<string, { ledger: number; txHash: string | null }>();
  const db: any = {
    ingestState: {
      findUnique: async ({ where }: any) =>
        state.has(where.contractId) ? { contractId: where.contractId, lastLedger: state.get(where.contractId) } : null,
      upsert: async ({ where, create }: any) => void state.set(where.contractId, create.lastLedger),
    },
    ingestGap: {
      findFirst: async ({ where }: any) =>
        gaps.find((g) => g.contractId === where.contractId && g.resolvedAt === null && g.toLedger === where.toLedger) ?? null,
      create: async ({ data }: any) => void gaps.push({ id: gaps.length + 1, resolvedAt: null, ...data }),
      update: async ({ where, data }: any) => void Object.assign(gaps.find((g) => g.id === where.id)!, data),
    },
    stellarEvent: {
      createMany: async ({ data }: any) => {
        const fresh = data.filter((row: any) => !events.has(row.id));
        for (const row of fresh) events.set(row.id, row);
        return { count: fresh.length };
      },
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
  };
  return { db: db as PrismaClient, state, gaps, events };
}

function setup(
  pages: Record<string, EventPage | Error>,
  options: { lastLedger?: number; latest?: number; oldest?: number | null | Error } & Partial<IngestContext> = {}
) {
  const { lastLedger, latest = LATEST - 1, oldest = OLDEST, ...context } = options;
  const memory = memoryDb(lastLedger);
  const { source, requests } = recordedSource(pages, latest, oldest);
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(`ERROR ${m}`) };
  const ctx: IngestContext = {
    db: memory.db,
    source,
    vaultId: VAULT,
    startLedger: undefined,
    mainnet: false,
    referrerShareBps: 1000,
    ...context,
  };
  return { ...memory, requests, lines, run: (extra: Partial<IngestContext> = {}) => ingestOnce({ ...ctx, ...extra }, log) };
}

describe("ledgerOfCursor", () => {
  test("the ledger is the id part shifted right by 32 bits", () => {
    assert.equal(ledgerOfCursor("0022233112956125184-0000000000"), 5176550);
    assert.equal(ledgerOfCursor(event.l6035859.id), 6035859);
    assert.equal(ledgerOfCursor(CURSOR.cutAt6050619), 6050619);
    assert.equal(ledgerOfCursor(CURSOR.windowEnd), 6148773);
    assert.equal(ledgerOfCursor(CURSOR.windowEnd6060618), 6060618);
    assert.equal(ledgerOfCursor(CURSOR.tip), LATEST);
  });

  test("another form gives null", () => {
    for (const cursor of ["", "abc", "6156055", "-7", "1-2-3", "0x10-1", " 0026440059192344575-4294967295", "0000000000000000007-0000000001"]) {
      assert.equal(ledgerOfCursor(cursor), null, `"${cursor}"`);
    }
  });
});

describe("the cursor of a scan", () => {
  test("a complete scan stores the ledger of its last cursor", async () => {
    const t = setup(COLD_START);
    assert.deepEqual(await t.run(), { inserted: 4, scannedTo: LATEST, caughtUp: true });
    // One day back from the latest ledger, then each cursor until it stops.
    assert.deepEqual(t.requests, ["start 6138774", CURSOR.windowEnd, CURSOR.tip]);
    assert.equal(t.state.get(VAULT), LATEST);
    assert.equal(t.events.get(event.l6139298.id)?.txHash, event.l6139298.txHash);
    assert.deepEqual(t.lines, [`[ingest] +4 events, ledger → ${LATEST}`]);

    // The next cycle starts after it. With no new ledger, it sends no request.
    assert.deepEqual(await t.run(), { inserted: 0, scannedTo: LATEST, caughtUp: true });
    assert.equal(t.requests.length, 3);
  });

  test("a complete scan stores the smaller of the latest ledger and the cursor ledger", async () => {
    // Not recorded: a last cursor that is before the latest ledger of the answer, and one that is after it.
    const before = setup({
      "start 6138774": { events: [], cursor: CURSOR.windowEnd, latestLedger: LATEST },
      [CURSOR.windowEnd]: { events: [], cursor: CURSOR.windowEnd, latestLedger: LATEST },
    });
    assert.deepEqual(await before.run(), { inserted: 0, scannedTo: 6148773, caughtUp: true });

    const after = setup({
      "start 6138774": { events: [], cursor: CURSOR.tip, latestLedger: LATEST - 5 },
      [CURSOR.tip]: { events: [], cursor: CURSOR.tip, latestLedger: LATEST - 5 },
    });
    assert.deepEqual(await after.run(), { inserted: 0, scannedTo: LATEST - 5, caughtUp: true });
  });

  test("when the page budget ends, the cursor does not pass an event that is not read", async () => {
    const t = setup(
      {
        // Recorded with a page limit of 2.
        "start 6035115": { events: [event.l6035859, event.l6044919], cursor: CURSOR.cutAt6044919, latestLedger: LATEST },
        [CURSOR.cutAt6044919]: { events: [event.l6050319, event.l6050619], cursor: CURSOR.cutAt6050619, latestLedger: LATEST },
        // The first events of the recorded answer, and one event that is not recorded: a second event in ledger 6050619.
        "start 6050619": {
          events: [
            event.l6050619,
            { ...event.l6050619, id: "0025987210725666816-0000000008" },
            event.l6051039,
            event.l6053259,
          ],
          cursor: CURSOR.windowEnd6060618,
          latestLedger: LATEST,
        },
      },
      { startLedger: 6035115, pageBudget: 2 }
    );
    // The cursor is in ledger 6050619, and that ledger can hold more events. The latest ledger is not stored.
    assert.deepEqual(await t.run(), { inserted: 4, scannedTo: 6050618, caughtUp: false });
    assert.equal(t.state.get(VAULT), 6050618);
    assert.ok(t.lines.includes("[ingest] the page budget ended at ledger 6050618. The next cycle continues the scan."));

    // The next cycle reads ledger 6050619 again: the stored event is skipped, and the others are inserted.
    assert.deepEqual(await t.run({ pageBudget: 1 }), { inserted: 3, scannedTo: 6060617, caughtUp: false });
    assert.deepEqual(t.requests, ["start 6035115", CURSOR.cutAt6044919, "start 6050619"]);
    assert.equal(t.events.size, 7);
  });

  test("a cursor in a form that is not known stops the scan, and the stored cursor does not move", async () => {
    const pages = { "start 6138774": { events: [event.l6139298], cursor: "next-page-token", latestLedger: LATEST } };
    const first = setup({ ...pages, "next-page-token": { events: [], cursor: "next-page-token", latestLedger: LATEST } });
    await assert.rejects(first.run(), /cursor in a form that is not known\. The ingest cursor stays at 6138773\./);
    assert.equal(first.state.has(VAULT), false);
    assert.equal(first.events.size, 1);

    const stored = setup({ "start 6140001": { events: [], latestLedger: LATEST } }, { lastLedger: 6140000 });
    await assert.rejects(stored.run(), /gave no event cursor/);
    assert.equal(stored.state.get(VAULT), 6140000);
  });
});

describe("a start that is older than the RPC window", () => {
  const AFTER_GAP = {
    [`start ${OLDEST}`]: { events: [event.l6139298], cursor: CURSOR.tip, latestLedger: LATEST },
    [CURSOR.tip]: { events: [], cursor: CURSOR.tip, latestLedger: LATEST },
  };

  test("the ledgers that the RPC no longer has go in one gap row, and the scan goes on", async () => {
    const t = setup(AFTER_GAP, { lastLedger: 1 });
    assert.deepEqual(await t.run(), { inserted: 1, scannedTo: LATEST, caughtUp: true });
    assert.deepEqual(
      t.gaps.map(({ contractId, fromLedger, toLedger, resolvedAt }) => ({ contractId, fromLedger, toLedger, resolvedAt })),
      [{ contractId: VAULT, fromLedger: 2, toLedger: OLDEST - 1, resolvedAt: null }]
    );
    assert.equal(t.lines[0], `ERROR [ingest] cursor 2 is older than the RPC window; restarting at ${OLDEST}`);
    assert.deepEqual(t.requests, [`start ${OLDEST}`, CURSOR.tip]);
  });

  test("the cursor moves with the gap row, so a failed read does not record the gap twice", async () => {
    const t = setup({ [`start ${OLDEST}`]: new Error("the RPC server did not answer") }, { lastLedger: 1 });
    await assert.rejects(t.run(), /did not answer/);
    assert.equal(t.gaps.length, 1);
    assert.equal(t.state.get(VAULT), OLDEST - 1);
    await assert.rejects(t.run(), /did not answer/);
    assert.equal(t.gaps.length, 1);
  });

  test("a second stop makes the open row longer when its ledgers follow", async () => {
    const t = setup(AFTER_GAP, { lastLedger: 99 });
    t.gaps.push({ id: 1, contractId: VAULT, fromLedger: 2, toLedger: 99, resolvedAt: null });
    await t.run();
    assert.deepEqual(t.gaps.map((g) => [g.fromLedger, g.toLedger]), [[2, OLDEST - 1]]);

    // A resolved row stays as it is, and a new row is written.
    const resolved = setup(AFTER_GAP, { lastLedger: 99 });
    resolved.gaps.push({ id: 1, contractId: VAULT, fromLedger: 2, toLedger: 99, resolvedAt: new Date() });
    await resolved.run();
    assert.deepEqual(resolved.gaps.map((g) => [g.fromLedger, g.toLedger]), [[2, 99], [100, OLDEST - 1]]);
  });

  test("with no oldest ledger from the RPC, the range in its error text gives the gap", async () => {
    for (const oldest of [null, new Error("getHealth failed")]) {
      const t = setup(
        {
          "start 2": Object.assign(new Error(RANGE_ERROR), { code: -32600 }),
          "start 6035105": { events: [], cursor: CURSOR.tip, latestLedger: LATEST },
          [CURSOR.tip]: { events: [], cursor: CURSOR.tip, latestLedger: LATEST },
        },
        { lastLedger: 1, oldest }
      );
      assert.deepEqual(await t.run(), { inserted: 0, scannedTo: LATEST, caughtUp: true });
      assert.deepEqual(t.gaps.map((g) => [g.fromLedger, g.toLedger]), [[2, 6035104]]);
      assert.deepEqual(t.requests, ["start 2", "start 6035105", CURSOR.tip]);
    }
  });

  test("another RPC error is not a gap", async () => {
    const t = setup({ "start 6140001": new Error("timeout of 15000ms exceeded") }, { lastLedger: 6140000 });
    await assert.rejects(t.run(), /timeout/);
    assert.equal(t.gaps.length, 0);
    assert.equal(t.state.get(VAULT), 6140000);
  });

  test("a first start on testnet begins at the oldest ledger and records the gap", async () => {
    const t = setup(AFTER_GAP, { startLedger: 5895834 });
    assert.deepEqual(await t.run(), { inserted: 1, scannedTo: LATEST, caughtUp: true });
    assert.deepEqual(t.gaps.map((g) => [g.fromLedger, g.toLedger]), [[5895834, OLDEST - 1]]);
  });

  test("a first start on mainnet does not begin", async () => {
    const t = setup(AFTER_GAP, { startLedger: 5895834, mainnet: true });
    await assert.rejects(t.run(), /first ledger to read \(5895834\) is older than the oldest ledger of the RPC server \(6035096\)/);
    assert.equal(t.gaps.length, 0);
    assert.equal(t.state.has(VAULT), false);
    assert.deepEqual(t.requests, []);

    // After the first sync, a long stop on mainnet is a gap row and not a stop of the ingest.
    const later = setup(AFTER_GAP, { lastLedger: 5895834, mainnet: true });
    assert.equal((await later.run()).caughtUp, true);
    assert.equal(later.gaps.length, 1);
  });
});
