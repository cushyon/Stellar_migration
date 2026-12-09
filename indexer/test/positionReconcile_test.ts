// The stored positions against the onchain balances. It needs a database.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { EventSource, IngestContext } from "../src/ingest.js";
import { positionAlerts, reconcilePositions, type ShareReads } from "../src/positionReconcile.js";
import { positionsTrusted } from "../src/referralRewards.js";

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("reconcilePositions, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  // New ids for each run, so that two runs on one database do not meet.
  const VAULT = StrKey.encodeContract(randomBytes(32));
  const SYNCED = randomInt(100_000_000, 2_000_000_000);
  const [A, B, C] = [1, 2, 3].map(() => Keypair.random().publicKey()).sort();

  // The chain as the reconcile sees it: the latest ledger, the events that the ingest did not read, the balances.
  const chain = {
    latest: SYNCED + 3,
    unread: [] as unknown[],
    balances: new Map<string, bigint>(),
    supply: 0n,
    /// The ledger of the reads, when the RPC server of the reads is not at the latest ledger.
    readLedger: undefined as number | undefined,
    reads: 0,
  };
  // The form of the cursor that the RPC gives at its latest ledger.
  const tipCursor = () => `${((BigInt(chain.latest) << 32n) | 0xffffffffn).toString().padStart(19, "0")}-4294967295`;
  const source: EventSource = {
    latestLedger: async () => chain.latest,
    oldestLedger: async () => 1,
    getEvents: async (request) =>
      "cursor" in request
        ? { events: [], cursor: request.cursor, latestLedger: chain.latest }
        : { events: chain.unread.splice(0), cursor: tipCursor(), latestLedger: chain.latest },
  };
  const read = (value: bigint) => {
    chain.reads++;
    return { value, ledger: chain.readLedger ?? chain.latest };
  };
  const reads: ShareReads = {
    totalSupply: async () => read(chain.supply),
    balance: async (_vault, address) => read(chain.balances.get(address) ?? 0n),
  };
  const ctx: IngestContext = { db, source, vaultId: VAULT, startLedger: undefined, mainnet: false, referrerShareBps: 1000 };
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(`ERROR ${m}`) };
  const reconcile = (maxAddresses = 10) => reconcilePositions(ctx, reads, { maxAddresses }, log);

  function depositEvent(ledger: number, receiver: string, shares: bigint) {
    const address = new Address(receiver).toScVal();
    return {
      id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000001`,
      ledger,
      ledgerClosedAt: "2026-12-09T12:00:00Z",
      contractId: VAULT,
      txHash: "cd".repeat(32),
      topic: [xdr.ScVal.scvSymbol("deposit"), address, address],
      value: xdr.ScVal.scvVec([nativeToScVal(1n, { type: "i128" }), nativeToScVal(shares, { type: "i128" })]),
    };
  }

  async function clean() {
    await db.userPosition.deleteMany({ where: { vault: VAULT } });
    await db.stellarEvent.deleteMany({ where: { contractId: VAULT } });
    await db.ingestGap.deleteMany({ where: { contractId: VAULT } });
    await db.positionCorrection.deleteMany({ where: { vault: VAULT } });
    await db.ingestState.deleteMany({ where: { contractId: VAULT } });
  }
  /// The stored positions and the chain agree, and the ingest is at ledger SYNCED.
  async function start(shares: Record<string, bigint>) {
    await clean();
    await db.ingestState.create({ data: { contractId: VAULT, lastLedger: SYNCED } });
    Object.assign(chain, { latest: SYNCED + 3, unread: [], supply: 0n, readLedger: undefined, reads: 0 });
    chain.balances.clear();
    for (const [address, amount] of Object.entries(shares)) {
      await db.userPosition.create({ data: { vault: VAULT, address, shares: amount.toString() } });
      chain.balances.set(address, amount);
      chain.supply += amount;
    }
    lines.length = 0;
  }
  beforeEach(() => start({ [A]: 100n, [B]: 200n, [C]: 300n }));
  after(async () => {
    await clean();
    await db.$disconnect();
  });

  const stored = async () =>
    Object.fromEntries(
      (await db.userPosition.findMany({ where: { vault: VAULT } })).map((p) => [p.address, p.shares.toFixed(0)])
    );
  const row = (address: string) => db.userPosition.findUniqueOrThrow({ where: { vault_address: { vault: VAULT, address } } });
  const corrections = async () =>
    (await db.positionCorrection.findMany({ where: { vault: VAULT }, orderBy: { id: "asc" } })).map((c) => ({
      address: c.address,
      before: c.before.toFixed(0),
      after: c.after.toFixed(0),
      ledger: c.ledger,
      open: c.resolvedAt === null,
    }));

  test("positions that agree with the chain get a check time and nothing more", async () => {
    const before = await row(A);
    const startedAt = Date.now();
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    const checked = await row(A);
    assert.equal(checked.updatedAt.getTime(), before.updatedAt.getTime());
    // The check time is the time of the run, in UTC as each other date of the table.
    assert.ok(checked.checkedAt && checked.checkedAt.getTime() >= startedAt - 1 && checked.checkedAt.getTime() <= Date.now());
    assert.deepEqual(await corrections(), []);
    assert.equal(chain.reads, 4);
    assert.equal(await positionsTrusted(db, VAULT), true);
    assert.deepEqual(await positionAlerts(db, VAULT, true), { alerts: [], evaluated: ["ingest_gap", "position_drift"] });
  });

  test("a position that is different is set to the onchain balance, with a row in position_correction", async () => {
    chain.balances.set(B, 250n);
    chain.supply = 650n;
    const untouched = await row(A);
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 1, resolved: 0 });
    assert.deepEqual(await stored(), { [A]: "100", [B]: "250", [C]: "300" });
    assert.deepEqual(await corrections(), [{ address: B, before: "200", after: "250", ledger: chain.latest, open: true }]);
    assert.equal((await row(A)).updatedAt.getTime(), untouched.updatedAt.getTime());
    assert.ok((await row(B)).checkedAt);
    assert.deepEqual(lines, [
      `ERROR [reconcile] the position of ${B} was 200. It is now 250, the onchain balance at ledger ${chain.latest}.`,
    ]);

    // The row of this run stays open, so the alert goes out. New rewards wait for a person.
    assert.equal(await positionsTrusted(db, VAULT), false);
    const { alerts, evaluated } = await positionAlerts(db, VAULT, true);
    assert.deepEqual(evaluated, ["ingest_gap", "position_drift"]);
    assert.deepEqual(alerts, [
      {
        key: "position_drift",
        message:
          "the stored positions did not agree with the chain. Positions that the reconcile corrected: 1. " +
          "Open rows in position_correction: 1. " +
          "New referral rewards get the status review until a full check of the positions passes.",
      },
    ]);

    // A later run checks each address again. The positions add up to the supply, so the row closes.
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 1 });
    assert.deepEqual((await corrections()).map((c) => c.open), [false]);
    assert.equal(await positionsTrusted(db, VAULT), true);
    assert.deepEqual((await positionAlerts(db, VAULT, true)).alerts, []);
  });

  test("a new event during the reads gives no correction", async () => {
    // A deposit of 50 lands in the latest ledger: the read sees it, and the stored position does not.
    chain.balances.set(A, 150n);
    chain.supply = 650n;
    chain.unread.push(depositEvent(chain.latest, A, 50n));
    assert.deepEqual(await reconcile(), { counted: false, checked: 0, corrected: 0, resolved: 0 });
    assert.deepEqual(await corrections(), []);
    // The second ingest pass applied the event.
    assert.deepEqual(await stored(), { [A]: "150", [B]: "200", [C]: "300" });
    assert.equal((await row(A)).checkedAt, null);

    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    assert.deepEqual(await corrections(), []);
  });

  test("reads that are not between the last stored event and the end of the scan do not count", async () => {
    chain.balances.set(B, 250n);
    await db.stellarEvent.create({
      data: { id: `test-${VAULT}`, ledger: SYNCED, ts: new Date(), contractId: VAULT, type: "strategy", topic: [], data: [] },
    });
    // The RPC server of the reads is behind the last stored event.
    chain.readLedger = SYNCED - 1;
    assert.equal((await reconcile()).counted, false);
    // The RPC server of the reads is ahead of the scan.
    chain.readLedger = chain.latest + 1;
    assert.equal((await reconcile()).counted, false);
    assert.deepEqual(await stored(), { [A]: "100", [B]: "200", [C]: "300" });
    assert.deepEqual(await corrections(), []);

    chain.readLedger = SYNCED;
    assert.equal((await reconcile()).corrected, 1);
  });

  test("one run reads the addresses that wait the longest, up to the limit", async () => {
    const checkedCount = () => db.userPosition.count({ where: { vault: VAULT, checkedAt: { not: null } } });
    assert.equal((await reconcile(2)).checked, 2);
    assert.equal(await checkedCount(), 2);
    assert.equal((await row(C)).checkedAt, null);
    const firstCheckOfA = (await row(A)).checkedAt;

    // The address with no check comes first, then the oldest check.
    assert.equal((await reconcile(2)).checked, 2);
    assert.ok((await row(C)).checkedAt);
    assert.ok((await row(A)).checkedAt!.getTime() >= firstCheckOfA!.getTime());
    assert.equal(chain.reads, 6);
  });

  test("a gap row closes after a check of each address, when the positions add up to the supply", async () => {
    await db.ingestGap.create({ data: { contractId: VAULT, fromLedger: 2, toLedger: 99 } });
    assert.deepEqual((await positionAlerts(db, VAULT, false)).alerts, [
      {
        key: "ingest_gap",
        message:
          "the ingest did not read a part of the vault history, between the ledgers 2 and 99 " +
          "(ledgers not read: 98, open rows in ingest_gap: 1). " +
          "The events of this part are missing, so the positions are not proven. " +
          "New referral rewards get the status review. The position reconcile is off, so the rows stay open.",
      },
    ]);
    assert.match(
      (await positionAlerts(db, VAULT, true)).alerts?.[0]?.message ?? "",
      /The position reconcile closes a row after a full check of the positions\.$/
    );

    // Two of the three addresses are checked: the row stays open.
    assert.deepEqual(await reconcile(2), { counted: true, checked: 2, corrected: 0, resolved: 0 });
    assert.equal(await positionsTrusted(db, VAULT), false);

    assert.deepEqual(await reconcile(2), { counted: true, checked: 2, corrected: 0, resolved: 1 });
    const gap = await db.ingestGap.findFirstOrThrow({ where: { contractId: VAULT } });
    assert.ok(gap.resolvedAt);
    assert.equal(
      gap.resolution,
      `Each known address was checked after this row, and the sum of the positions is equal to total_supply at ledger ${chain.latest}. ` +
        "The events of the ledgers 2 to 99 stay missing."
    );
    assert.equal(await positionsTrusted(db, VAULT), true);
    assert.deepEqual(lines, ["[reconcile] rows of ingest_gap and position_correction that are resolved now: 1"]);
  });

  test("a gap row stays open when a holder is missing from the positions", async () => {
    await db.ingestGap.create({ data: { contractId: VAULT, fromLedger: 2, toLedger: 99 } });
    // An address that got shares in the gap holds 50. The index does not know it.
    chain.supply = 650n;
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    assert.equal(await positionsTrusted(db, VAULT), false);
    // The open gap says it already, so no second row is written.
    assert.deepEqual(await corrections(), []);
  });

  test("with no open row, a sum that is different from total_supply opens one row", async () => {
    chain.supply = 650n;
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 0 });
    assert.deepEqual(await corrections(), [{ address: null, before: "600", after: "650", ledger: chain.latest, open: true }]);
    assert.equal(
      (await positionAlerts(db, VAULT, true)).alerts?.[0]?.message,
      "the stored positions did not agree with the chain. " +
        `The sum of the positions was 600, and total_supply was 650 at ledger ${chain.latest}. ` +
        "Open rows in position_correction: 1. " +
        "New referral rewards get the status review until a full check of the positions passes."
    );

    chain.supply = 600n;
    assert.deepEqual(await reconcile(), { counted: true, checked: 3, corrected: 0, resolved: 1 });
    assert.equal(await positionsTrusted(db, VAULT), true);
  });

  test("with no ingest cursor, the reconcile reads nothing", async () => {
    await db.ingestState.deleteMany({ where: { contractId: VAULT } });
    assert.deepEqual(await reconcile(), { counted: false, checked: 0, corrected: 0, resolved: 0 });
    assert.equal(chain.reads, 0);
  });
});
