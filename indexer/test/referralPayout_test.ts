// Referral payouts with a fake chain and a fake sender. No transaction goes to a network.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  applyOutcome,
  decideOutcome,
  payoutSettingsFromEnv,
  planPayouts,
  resolveByHash,
  runPayouts,
  singleConnectionUrl,
  tryPayoutLock,
  releasePayoutLock,
  writeBatch,
  type Outcome,
  type PayoutChain,
  type PayoutSender,
} from "../src/referralPayout.js";
import { referralLog } from "../src/referral.js";
import { deleteReferralRows, withoutReferralRowRules } from "./referralRowsSetup.js";
import { runProof, type ChainTx, type ReferralLog } from "../src/referralProof.js";

const hash = () => randomBytes(32).toString("hex");
const contract = () => StrKey.encodeContract(randomBytes(32));
const account = () => Keypair.random().publicKey();

describe("payout result from the chain", () => {
  const vault = contract();
  const batch = { payer: account(), referrer: account(), shares: 500n, validUntil: new Date(1_000_000 * 1000), startLedger: 100 };
  const transfer = { contract: vault, from: batch.payer, to: batch.referrer, amount: 500n };

  test("success with the transfer of the batch is paid", () => {
    assert.equal(decideOutcome(batch, vault, { status: "success", ledger: 120, transfers: [transfer] }).result, "paid");
  });
  test("success with another amount, another vault or another referrer stays open", () => {
    for (const t of [{ ...transfer, amount: 499n }, { ...transfer, contract: contract() }, { ...transfer, to: account() }]) {
      assert.equal(decideOutcome(batch, vault, { status: "success", ledger: 120, transfers: [t] }).result, "open");
    }
  });
  test("failed is failed", () => {
    assert.equal(decideOutcome(batch, vault, { status: "failed", ledger: 120 }).result, "failed");
  });
  test("not found is failed only after the time bounds, while the RPC window covers the start ledger", () => {
    const notFound = (latestCloseTime: number, oldestLedger: number): Outcome => ({ status: "not_found", latestCloseTime, oldestLedger });
    assert.equal(decideOutcome(batch, vault, notFound(1_000_001, 100)).result, "failed");
    assert.equal(decideOutcome(batch, vault, notFound(1_000_000, 100)).result, "open");
    assert.equal(decideOutcome(batch, vault, notFound(1_000_001, 101)).result, "open");
  });
});

describe("payout settings", () => {
  const base = { DATABASE_URL: "postgresql://u@localhost/x", VAULT_CONTRACT_ID: contract() };
  test("mainnet needs the RPC URL and the holding time; a send needs the key, the fee limit and the life", () => {
    const { problems } = payoutSettingsFromEnv({ ...base, STELLAR_NETWORK: "mainnet" }, "send");
    assert.deepEqual(
      problems.map((p) => p.split(" ")[0]),
      ["SOROBAN_RPC_URL", "REFERRAL_MIN_HOLDING_SECONDS", "REFERRAL_PAYOUT_SECRET", "REFERRAL_PAYOUT_MAX_FEE_STROOPS", "REFERRAL_PAYOUT_VALID_SECONDS"]
    );
  });
  test("a testnet dry run needs no key, and the holding rule is off with a warning", () => {
    const { problems, warnings, settings } = payoutSettingsFromEnv({ ...base, STELLAR_NETWORK: "testnet" }, "plan");
    assert.deepEqual(problems, []);
    assert.match(warnings.join(" "), /REFERRAL_MIN_HOLDING_SECONDS has no value/);
    assert.equal(settings.rules.minHoldingSeconds, undefined);
  });
  test("http for a host that is not local is refused, and no message holds the URL", () => {
    const { problems } = payoutSettingsFromEnv({ ...base, STELLAR_NETWORK: "testnet", SOROBAN_RPC_URL: "http://rpc.example.org/key123" }, "plan");
    assert.equal(problems.length, 1);
    assert.doesNotMatch(problems[0], /key123/);
  });
  test("the client of the run has one connection", () => {
    assert.match(singleConnectionUrl("postgresql://u@localhost:5432/db?schema=public"), /connection_limit=1/);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("payout runs, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url: singleConnectionUrl(url ?? "postgresql://x@localhost/x") } } });
  const other = new PrismaClient({ datasources: { db: { url: singleConnectionUrl(url ?? "postgresql://x@localhost/x") } } });
  const vaults: string[] = [];
  const log = { lines: [] as string[], info(m: string) { this.lines.push(m); }, warn(m: string) { this.lines.push(m); } };
  const START = new Date(Date.UTC(2026, 11, 9, 12, 0, 0));

  /// A vault with two referrers and three referees, each with a pending reward.
  async function seed() {
    const vault = contract();
    vaults.push(vault);
    const [r1, r2] = [account(), account()];
    const referees = [account(), account(), account()];
    const referrerOf = [r1, r1, r2];
    for (const [i, referee] of referees.entries()) {
      await db.referral.create({
        data: { vault, referee, referrer: referrerOf[i], code: "K2RWCV", message: "m", signature: "s", ts: new Date(START.getTime() - 86_400_000), depositTx: hash(), ledger: 10 },
      });
      await db.userPosition.create({ data: { vault, address: referee, shares: "1000" } });
      await db.referralReward.create({
        data: { vault, feeEventId: `e-${i}`, referrer: referrerOf[i], referee, shares: String(100 * (i + 1)), status: "pending", ts: START },
      });
    }
    return { vault, r1, r2, referees };
  }

  /// A chain where each sent transaction gives `result`, at the time of the fake clock.
  function world(vault: string, payer: string, result: "success" | "failed" | "lost" | "not_found_window_gone") {
    let nowMs = START.getTime();
    let ledger = 1000;
    const sent = new Map<string, { referrer: string; shares: bigint; validUntil: number }>();
    const balances = new Map<string, bigint>([[payer, 10_000n]]);
    const prepared: string[] = [];
    // The three referees of `seed` hold 1000 shares each, and no other address holds shares.
    const supply = { value: 3000n };
    const chain: PayoutChain = {
      latestLedger: async () => ledger,
      balance: async (_v, address) => balances.get(address) ?? 1000n,
      totalSupply: async () => supply.value,
      async outcome(h) {
        const tx = sent.get(h);
        if (tx && result === "success") return { status: "success", ledger: 1001, transfers: [{ contract: vault, from: payer, to: tx.referrer, amount: tx.shares }] };
        if (tx && result === "failed") return { status: "failed", ledger: 1001 };
        return { status: "not_found", latestCloseTime: Math.floor(nowMs / 1000), oldestLedger: result === "not_found_window_gone" ? 999_999 : 1 };
      },
    };
    const sender: PayoutSender = {
      payer,
      async prepare(_vault, referrer, shares) {
        const h = hash();
        prepared.push(h);
        const validUntil = Math.floor(nowMs / 1000) + 30;
        return {
          hash: h,
          validUntil,
          fee: 100n,
          send: async () => {
            if (result !== "lost") sent.set(h, { referrer, shares, validUntil });
            return { status: "PENDING" };
          },
        };
      },
    };
    const options = {
      now: () => new Date(nowMs),
      sleep: async (ms: number) => {
        nowMs += ms;
        ledger += 1;
      },
      pollMs: 5000,
    };
    return { chain, sender, options, balances, supply, prepared, sent, advance: (ms: number) => (nowMs += ms) };
  }

  beforeEach(() => (log.lines = []));

  after(async () => {
    for (const vault of vaults) {
      await deleteReferralRows(db, vault);
      await db.referral.deleteMany({ where: { vault } });
      await db.userPosition.deleteMany({ where: { vault } });
      await db.ingestGap.deleteMany({ where: { contractId: vault } });
    }
    await db.$disconnect();
    await other.$disconnect();
  });

  test("the dry run signs nothing, sends nothing and writes nothing", async () => {
    const { vault } = await seed();
    const w = world(vault, account(), "success");
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: false, ...w.options }, log);
    assert.equal(report.status, "planned");
    assert.deepEqual(report.plan!.batches.map((b) => [b.shares, b.rewardIds.length]), [[300n, 2], [300n, 1]]);
    assert.equal(w.prepared.length, 0);
    assert.equal(await db.referralPayout.count({ where: { vault } }), 0);
    assert.equal(await db.referralReward.count({ where: { vault, status: "pending" } }), 3);
  });

  test("a run pays one batch for each referrer, with the hash in the row before the send; a second run pays nothing", async () => {
    const { vault, r1, r2 } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: 3600 }, { send: true, ...w.options }, log);
    assert.equal(report.status, "done");
    assert.equal(report.paid, 2);
    const batches = await db.referralPayout.findMany({ where: { vault }, orderBy: { id: "asc" } });
    assert.deepEqual(batches.map((b) => [b.referrer, b.shares.toFixed(0), b.status, b.ledger, b.payer]), [[r1, "300", "paid", 1001, payer], [r2, "300", "paid", 1001, payer]]);
    assert.deepEqual(batches.map((b) => b.txHash), w.prepared);
    const rewards = await db.referralReward.findMany({ where: { vault }, orderBy: { id: "asc" } });
    assert.deepEqual(rewards.map((r) => [r.status, r.payoutId, r.payoutTx]), [
      ["paid", batches[0].id, batches[0].txHash],
      ["paid", batches[0].id, batches[0].txHash],
      ["paid", batches[1].id, batches[1].txHash],
    ]);

    const again = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: 3600 }, { send: true, ...w.options }, log);
    assert.equal(again.status, "done");
    assert.equal(again.message, "nothing to pay");
    assert.equal(w.prepared.length, 2);
  });

  test("a stop after the row is written pays nothing twice: the next run resolves the batch by its hash", async () => {
    const { vault } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    const plan = await planPayouts(db, w.chain, { vault, minHoldingSeconds: undefined }, START);
    const prepared = await w.sender.prepare(vault, plan.batches[0].referrer, plan.batches[0].shares);
    await writeBatch(db, vault, payer, plan.batches[0], prepared, 1000);
    await prepared.send();
    // The process stops here. The next run finds the batch as `sending`.
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "done");
    assert.equal(report.paid, 1);
    assert.match(log.lines.join("\n"), /of a stopped run is paid/);
    // One transaction for each referrer, and the first one only once.
    assert.equal(w.prepared.length, 2);
    assert.equal(await db.referralReward.count({ where: { vault, status: "paid" } }), 3);
  });

  test("a sent batch with no result becomes unknown and blocks the next run until a person resolves it by hash", async () => {
    const { vault } = await seed();
    const payer = account();
    const w = world(vault, payer, "not_found_window_gone");
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "stopped");
    assert.match(log.lines.join("\n"), /ALERT referral_payout_unknown/);
    const [batch] = await db.referralPayout.findMany({ where: { vault } });
    assert.equal(batch.status, "unknown");
    assert.equal(await db.referralReward.count({ where: { vault, status: "sending", payoutId: batch.id } }), 2);

    const blocked = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.message, /open batches/);
    assert.equal(w.prepared.length, 1);

    // The chain cannot decide, so a person sets the result with a reason.
    assert.equal((await resolveByHash(db, w.chain, batch.txHash, null)).ok, false);
    const set = await resolveByHash(db, w.chain, batch.txHash, { as: "failed", reason: "not on the explorer after its time bounds" });
    assert.equal(set.ok, true);
    assert.equal(await db.referralReward.count({ where: { vault, status: "pending", payoutId: null } }), 3);
    const row = await db.referralPayout.findUniqueOrThrow({ where: { id: batch.id } });
    assert.equal(row.status, "failed");
    assert.match(row.resolution ?? "", /set by a person: not on the explorer/);
  });

  test("a person cannot set failed when the chain says paid", async () => {
    const { vault } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    const plan = await planPayouts(db, w.chain, { vault, minHoldingSeconds: undefined }, START);
    const prepared = await w.sender.prepare(vault, plan.batches[0].referrer, plan.batches[0].shares);
    const batch = await writeBatch(db, vault, payer, plan.batches[0], prepared, 1000);
    await prepared.send();
    const refused = await resolveByHash(db, w.chain, batch.txHash, { as: "failed", reason: "wrong" });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /the chain says paid/);
    const done = await resolveByHash(db, w.chain, batch.txHash, null);
    assert.equal(done.ok, true);
    assert.equal((await db.referralPayout.findUniqueOrThrow({ where: { id: batch.id } })).status, "paid");
  });

  test("a failed transaction returns the rows to pending, and the same run sends nothing more", async () => {
    const { vault } = await seed();
    const w = world(vault, account(), "failed");
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "stopped");
    assert.match(report.message, /failed; its rewards are pending again/);
    assert.equal(w.prepared.length, 1);
    assert.equal(await db.referralReward.count({ where: { vault, status: "pending", payoutId: null } }), 3);
    assert.equal((await db.referralPayout.findFirstOrThrow({ where: { vault } })).status, "failed");
  });

  test("a transaction that never reaches a ledger is failed after its time bounds, while the RPC window covers it", async () => {
    const { vault } = await seed();
    const w = world(vault, account(), "lost");
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "stopped");
    const batch = await db.referralPayout.findFirstOrThrow({ where: { vault } });
    assert.equal(batch.status, "failed");
    assert.match(batch.resolution ?? "", /in no ledger from 1000/);
  });

  test("a second run stops at the lock", async () => {
    const { vault } = await seed();
    const w = world(vault, account(), "success");
    assert.equal(await tryPayoutLock(other), true);
    try {
      const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
      assert.equal(report.status, "locked");
      assert.equal(w.prepared.length, 0);
      assert.equal((await resolveByHash(db, w.chain, hash(), null)).message, "another payout run holds the lock");
    } finally {
      await releasePayoutLock(other);
    }
  });

  test("the holding time, a balance that differs from the stored position, and a review reward hold the rows back", async () => {
    const { vault, referees } = await seed();
    await db.referral.update({ where: { vault_referee: { vault, referee: referees[0] } }, data: { ts: new Date(START.getTime() - 60_000) } });
    await db.referralReward.updateMany({ where: { vault, referee: referees[2] }, data: { status: "review" } });
    const w = world(vault, account(), "success");
    w.balances.set(referees[1], 999n);
    const plan = await planPayouts(db, w.chain, { vault, minHoldingSeconds: 3600 }, START);
    assert.deepEqual(plan.batches, []);
    assert.deepEqual(plan.held.map((h) => h.reason.split(",")[0]), ["first deposit 60 s ago", "onchain balance 999"]);
  });

  test("a sum of the stored positions that is not the onchain supply blocks the run", async () => {
    const { vault } = await seed();
    const w = world(vault, account(), "success");
    // A holder that the stored event history does not know: the onchain supply is above the sum.
    w.supply.value = 3500n;
    const report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "blocked");
    assert.match(report.message, /the sum of the stored positions is 3000, and the onchain total_supply is 3500/);
    assert.equal(w.prepared.length, 0);
    assert.equal(await db.referralPayout.count({ where: { vault } }), 0);
    // The dry run says the same.
    assert.match((await planPayouts(db, w.chain, { vault, minHoldingSeconds: undefined }, START)).blocked ?? "", /is not proven/);

    // With no reward to pay, the run reads no supply and is not blocked.
    await withoutReferralRowRules(db, (tx) => tx.referralReward.updateMany({ where: { vault }, data: { status: "paid" } }));
    assert.equal((await planPayouts(db, w.chain, { vault, minHoldingSeconds: undefined }, START)).blocked, null);

    // The sum is the supply again: the run pays.
    await withoutReferralRowRules(db, (tx) => tx.referralReward.updateMany({ where: { vault }, data: { status: "pending" } }));
    w.supply.value = 3000n;
    const paid = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.deepEqual([paid.status, paid.paid], ["done", 2]);
  });

  test("an open ingest gap blocks the run, and a payer with too few shares sends nothing", async () => {
    const { vault } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    await db.ingestGap.create({ data: { contractId: vault, fromLedger: 1, toLedger: 2 } });
    let report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "blocked");
    await db.ingestGap.updateMany({ where: { contractId: vault }, data: { resolvedAt: new Date(), resolution: "test" } });
    w.balances.set(payer, 599n);
    report = await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    assert.equal(report.status, "stopped");
    assert.match(report.message, /the payer holds 599 shares, and the plan needs 600/);
    assert.equal(w.prepared.length, 0);
  });

  test("the referral log serves the batches, and the check passes; a reward in two paid batches fails", async () => {
    const { vault, r1 } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    await runPayouts(db, w.chain, w.sender, { vault, minHoldingSeconds: undefined }, { send: true, ...w.options }, log);
    const body = JSON.parse(JSON.stringify(await referralLog(db, vault, 2000, "testnet"))) as ReferralLog;
    assert.deepEqual(body.payouts!.map((p) => [p.referrer, p.shares, p.rewardIds.length, p.status]).slice(0, 1), [[r1, "300", 2, "paid"]]);

    const chain: ChainTx[] = body.payouts!.map((p) => ({
      hash: p.txHash,
      ledger: 1001,
      successful: true,
      source: payer,
      invocations: [{ contract: vault, fn: "transfer", args: [payer, p.referrer, BigInt(p.shares)] }],
      events: [{ contract: vault, topics: ["transfer", payer, p.referrer], data: BigInt(p.shares) }],
      from: "fake",
    }));
    const reader = { transaction: async (h: string) => chain.find((tx) => tx.hash === h) ?? null, transactionOfEvent: async () => null };
    const proof = await runProof({ ...body, claims: [], rewards: [] }, reader, { network: "testnet" });
    assert.deepEqual(proof.rows.map((r) => [r.kind, r.verdict]), [["payout", "FAIL"], ["payout", "FAIL"]]);
    const payoutsOnly = await runProof({ ...body, claims: [] }, reader, { network: "testnet" });
    assert.deepEqual(payoutsOnly.rows.filter((r) => r.kind === "payout").map((r) => r.verdict), ["ok", "ok"]);

    const twice = { ...body, payouts: [...body.payouts!, { ...body.payouts![0], id: 999, txHash: body.payouts![1].txHash }] };
    const result = await runProof({ ...twice, claims: [] }, reader, { network: "testnet" });
    assert.match(result.rows.flatMap((r) => r.notes).join("; "), /more than one paid batch/);
  });

  test("applyOutcome refuses a batch whose rows do not match", async () => {
    const { vault } = await seed();
    const payer = account();
    const w = world(vault, payer, "success");
    const plan = await planPayouts(db, w.chain, { vault, minHoldingSeconds: undefined }, START);
    const prepared = await w.sender.prepare(vault, plan.batches[0].referrer, plan.batches[0].shares);
    const batch = await writeBatch(db, vault, payer, plan.batches[0], prepared, 1000);
    await db.referralReward.updateMany({ where: { payoutId: batch.id }, data: { status: "pending" } });
    await assert.rejects(applyOutcome(db, batch, { result: "paid", ledger: 1, note: "x" }, START), /names 2 rewards, but 0 rows are sending/);
    assert.equal((await db.referralPayout.findUniqueOrThrow({ where: { id: batch.id } })).status, "sending");
    await assert.rejects(writeBatch(db, vault, payer, plan.batches[0], { ...prepared, hash: hash() }, 1000), /2 of 2 rewards|0 of 2 rewards|are still pending/);
  });
});
