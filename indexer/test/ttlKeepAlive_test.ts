// The TTL keep-alive: the decision, the result of a row, and the runs with a fake RPC and a fake sender.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { StrKey } from "@stellar/stellar-sdk";
import {
  keepAliveDecision,
  rowResult,
  runKeepAlive,
  type ExtensionRow,
  type KeepAliveReads,
  type KeepAliveSender,
  type TxResult,
  type VaultTtl,
} from "../src/ttlKeepAlive.js";

const WASM = "ab".repeat(32);
const ttl = (latestLedger: number, instanceLiveUntil: number | null, codeLiveUntil: number | null, wasmHash: string | null = WASM): VaultTtl => ({
  latestLedger,
  instanceLiveUntil,
  wasmHash,
  codeLiveUntil,
});
const row = (over: Partial<ExtensionRow>): ExtensionRow => ({
  id: 1,
  status: "success",
  instanceLiveUntil: 1500,
  codeLiveUntil: 1600,
  txHash: "00",
  resolution: null,
  ...over,
});

describe("the keep-alive decision", () => {
  test("enough ledgers left: nothing; the lower of the two entries counts", () => {
    assert.deepEqual(keepAliveDecision(ttl(1000, 2000, 3000), 1000, []), { action: "none", left: 1000 });
    assert.deepEqual(keepAliveDecision(ttl(1000, 3000, 1999), 1000, []), { action: "send", left: 999 });
  });

  test("an entry that is not found cannot be extended", () => {
    assert.equal(keepAliveDecision(ttl(1000, null, null, null), 1000, []).action, "archived");
    assert.equal(keepAliveDecision(ttl(1000, 1500, null), 1000, []).action, "archived");
    assert.equal(keepAliveDecision(ttl(1000, 1500, null, null), 1000, []).action, "archived");
  });

  test("a row in flight makes the run wait", () => {
    const open = row({ status: "sending" });
    assert.deepEqual(keepAliveDecision(ttl(1000, 1500, 1600), 1000, [row({ id: 2 }), open]), { action: "wait", row: open });
  });

  test("a failed row with the same TTL blocks until a person writes a resolution", () => {
    const failed = row({ status: "failed" });
    assert.equal(keepAliveDecision(ttl(1000, 1500, 1600), 1000, [failed]).action, "blocked");
    assert.equal(keepAliveDecision(ttl(1000, 1500, 1600), 1000, [{ ...failed, resolution: "fee raised" }]).action, "send");
    assert.equal(keepAliveDecision(ttl(1000, 1400, 1600), 1000, [failed]).action, "send");
  });

  test("an expired or unknown row lets the run send after a new read", () => {
    for (const status of ["expired", "unknown", "success"]) {
      assert.equal(keepAliveDecision(ttl(1000, 1500, 1600), 1000, [row({ status })]).action, "send", status);
    }
  });
});

describe("the result of a sent row", () => {
  const sent = { validUntil: new Date(1_000_000 * 1000), readLedger: 500 };
  const notFound = (latestCloseTime: number, oldestLedger: number): TxResult => ({ status: "not_found", latestCloseTime, oldestLedger });

  test("success and failed come from the chain", () => {
    assert.deepEqual(rowResult(sent, { status: "success", ledger: 7 }), { status: "success", ledger: 7 });
    assert.deepEqual(rowResult(sent, { status: "failed", ledger: 8 }), { status: "failed", ledger: 8 });
  });

  test("not found inside the time bounds: no result yet", () => {
    assert.equal(rowResult(sent, notFound(1_000_000, 1)), null);
  });

  test("not found after the time bounds: expired when the server has the ledgers, else unknown", () => {
    assert.deepEqual(rowResult(sent, notFound(1_000_001, 500)), { status: "expired", ledger: null });
    assert.deepEqual(rowResult(sent, notFound(1_000_001, 501)), { status: "unknown", ledger: null });
  });
});

const url = process.env.TEST_DATABASE_URL;

describe("the keep-alive with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vaults: string[] = [];
  const quiet = { info: () => {}, warn: () => {} };
  after(async () => {
    await db.ttlExtension.deleteMany({ where: { contractId: { in: vaults } } });
    await db.$disconnect();
  });

  function setup(fee = 600_000n) {
    const vault = StrKey.encodeContract(randomBytes(32));
    vaults.push(vault);
    const chain = {
      ttl: ttl(1000, 1500, 1600),
      results: new Map<string, TxResult>(),
      closeTime: 1_000,
      ttlReads: 0,
    };
    const reads: KeepAliveReads = {
      vaultTtl: async () => {
        chain.ttlReads++;
        return chain.ttl;
      },
      result: async (hash) => chain.results.get(hash) ?? { status: "not_found", latestCloseTime: chain.closeTime, oldestLedger: 1 },
      maxEntryTtl: async () => 3_110_400,
    };
    const sends: { hash: string; extendTo: number; wasm: string }[] = [];
    const sender: KeepAliveSender = {
      async prepare(_vault, wasm, extendTo) {
        const hash = randomBytes(32).toString("hex");
        return {
          hash,
          validUntil: chain.closeTime + 120,
          fee,
          send: async () => {
            const count = await db.ttlExtension.count({ where: { txHash: hash, status: "sending" } });
            assert.equal(count, 1, "the row is written before the send");
            sends.push({ hash, extendTo, wasm });
            return { status: "PENDING" };
          },
        };
      },
    };
    const settings = { vault, belowLedgers: 1000, extendTo: 2000, maxFeeStroops: 1_000_000n };
    const run = () => runKeepAlive(db, reads, sender, settings, quiet);
    return { vault, chain, sends, run, settings, reads, sender };
  }

  test("a low TTL sends one extension, a row in flight waits, and the next cycle resolves it by hash", async () => {
    const { vault, chain, sends, run } = setup();
    assert.deepEqual(await run(), { evaluated: ["ttl_keep_alive"] });
    assert.deepEqual(sends.map((s) => [s.extendTo, s.wasm]), [[2000, WASM]]);
    const first = await db.ttlExtension.findFirstOrThrow({ where: { contractId: vault } });
    assert.equal(first.status, "sending");
    assert.equal(first.instanceLiveUntil, 1500);
    assert.equal(first.readLedger, 1000);
    assert.equal(first.feeStroops.toString(), "600000");

    await run();
    assert.equal(sends.length, 1, "no second send while the first is in flight");

    chain.results.set(first.txHash, { status: "success", ledger: 1001 });
    chain.ttl = ttl(1002, 3001, 3001);
    await run();
    assert.equal(sends.length, 1);
    const done = await db.ttlExtension.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(done.status, "success");
    assert.equal(done.ledger, 1001);
  });

  test("an extension that does not reach a ledger expires, and only a new read sends again", async () => {
    const { vault, chain, sends, run } = setup();
    await run();
    chain.closeTime += 121;
    const reads = chain.ttlReads;
    await run();
    assert.ok(chain.ttlReads > reads, "the new send follows a new read");
    const rows = await db.ttlExtension.findMany({ where: { contractId: vault }, orderBy: { id: "asc" } });
    assert.deepEqual(rows.map((r) => r.status), ["expired", "sending"]);
    assert.equal(sends.length, 2);
  });

  test("a failed extension blocks a new try with an alert, until a person writes a resolution", async () => {
    const { vault, chain, sends, run } = setup();
    await run();
    const first = await db.ttlExtension.findFirstOrThrow({ where: { contractId: vault } });
    chain.results.set(first.txHash, { status: "failed", ledger: 1001 });
    const blocked = await run();
    assert.equal(blocked.alerts?.[0].key, "ttl_keep_alive");
    assert.match(blocked.alerts![0].message, /failed onchain.+writes a resolution/);
    assert.equal(sends.length, 1);
    await db.ttlExtension.update({ where: { id: first.id }, data: { resolution: "checked by hand" } });
    await run();
    assert.equal(sends.length, 2);
  });

  test("a fee over the limit or a target over the network maximum sends nothing and writes no row", async () => {
    const costly = setup(1_000_001n);
    const alert = await costly.run();
    assert.match(alert.alerts![0].message, /costs 1000001 stroops, over TTL_EXTEND_MAX_FEE_STROOPS/);
    assert.equal(await db.ttlExtension.count({ where: { contractId: costly.vault } }), 0);

    const far = setup();
    const result = await runKeepAlive(db, far.reads, far.sender, { ...far.settings, extendTo: 3_110_400 }, quiet);
    assert.match(result.alerts![0].message, /over the network maximum of 3110399 ledgers/);
    assert.equal(far.sends.length, 0);
  });

  test("a send with no answer keeps the row, and the next cycle reads it by hash", async () => {
    const { vault, chain, run, sender } = setup();
    const prepare = sender.prepare;
    sender.prepare = async (...args) => ({ ...(await prepare(...args)), send: () => Promise.reject(new Error("socket hang up")) });
    await run();
    const sent = await db.ttlExtension.findFirstOrThrow({ where: { contractId: vault } });
    assert.equal(sent.status, "sending");
    assert.match(sent.detail ?? "", /socket hang up/);
    chain.results.set(sent.txHash, { status: "success", ledger: 1001 });
    chain.ttl = ttl(1002, 3001, 3001);
    await run();
    assert.equal((await db.ttlExtension.findUniqueOrThrow({ where: { id: sent.id } })).status, "success");
  });

  test("enough ledgers left: no row, no send, no alert", async () => {
    const { vault, chain, sends, run } = setup();
    chain.ttl = ttl(1000, 5000, 5000);
    assert.deepEqual(await run(), { evaluated: ["ttl_keep_alive"] });
    assert.equal(sends.length, 0);
    assert.equal(await db.ttlExtension.count({ where: { contractId: vault } }), 0);
  });
});
