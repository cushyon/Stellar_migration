// The database rules that keep reward rows and payout batch rows (migration referral_rows_append_only).
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { deleteReferralRows, withoutReferralRowRules } from "./referralRowsSetup.js";

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("referral rows are append-only, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vaults: string[] = [];
  const account = () => Keypair.random().publicKey();
  const hash = () => randomBytes(32).toString("hex");
  const START = new Date(Date.UTC(2026, 11, 10, 9, 0, 0));

  function newVault(): string {
    const vault = StrKey.encodeContract(randomBytes(32));
    vaults.push(vault);
    return vault;
  }
  const reward = (vault: string, extra: object = {}) =>
    db.referralReward.create({
      data: { vault, feeEventId: `e-${hash().slice(0, 12)}`, referrer: account(), referee: account(), shares: "100", status: "pending", ts: START, ...extra },
    });
  const batch = (vault: string, rewardIds: number[], extra: object = {}) =>
    db.referralPayout.create({
      data: { vault, referrer: account(), payer: account(), shares: "100", rewardIds, txHash: hash(), status: "sending", validUntil: START, startLedger: 1000, ...extra },
    });
  const logOf = async (subject: "reward" | "payout", rowId: number) =>
    (await db.referralRowLog.findMany({ where: { subject, rowId }, orderBy: { id: "asc" } })).map((row) => [row.fromStatus, row.toStatus, row.payoutId, row.txHash]);

  after(async () => {
    for (const vault of vaults) await deleteReferralRows(db, vault);
    await db.$disconnect();
  });

  test("a new reward row is pending or review, and it has no payout", async () => {
    const vault = newVault();
    await assert.rejects(reward(vault, { status: "paid" }), /a new row is pending or review/);
    await assert.rejects(reward(vault, { status: "sending" }), /a new row is pending or review/);
    await assert.rejects(reward(vault, { payoutTx: hash() }), /a new row is pending or review/);
    assert.equal((await reward(vault, { status: "review" })).status, "review");
    assert.equal(await db.referralReward.count({ where: { vault } }), 1);
  });

  test("a reward row cannot be deleted, and its amount and inputs cannot change", async () => {
    const vault = newVault();
    const row = await reward(vault, { refereeShares: "1000", supply: "5000", shareBps: 2000, createdAt: START });
    await assert.rejects(db.referralReward.delete({ where: { id: row.id } }), /the row \d+ cannot be deleted/);
    await assert.rejects(db.referralReward.deleteMany({ where: { vault } }), /cannot be deleted/);
    const changes: object[] = [
      { shares: "101" },
      { referrer: account() },
      { referee: account() },
      { feeEventId: "another-event" },
      { vault: StrKey.encodeContract(randomBytes(32)) },
      { ts: new Date(START.getTime() + 1000) },
      { refereeShares: "999" },
      { refereeShares: null },
      { supply: "4999" },
      { supplyLedger: 12 },
      { shareBps: 1000 },
      { createdAt: null },
    ];
    for (const data of changes) {
      await assert.rejects(db.referralReward.update({ where: { id: row.id }, data }), /the amount and the inputs of the row \d+ cannot change/, JSON.stringify(data));
    }
    const kept = await db.referralReward.findUniqueOrThrow({ where: { id: row.id } });
    assert.deepEqual([kept.shares.toFixed(0), kept.refereeShares?.toFixed(0), kept.supply?.toFixed(0), kept.shareBps], ["100", "1000", "5000", 2000]);
  });

  test("a reward row becomes paid only with a paid batch that has the same hash, and a paid row cannot change", async () => {
    const vault = newVault();
    const row = await reward(vault);
    // No batch.
    await assert.rejects(db.referralReward.update({ where: { id: row.id }, data: { status: "paid", payoutTx: hash() } }), /becomes paid only with a paid payout batch/);
    const sent = await batch(vault, [row.id]);
    await db.referralReward.update({ where: { id: row.id }, data: { status: "sending", payoutId: sent.id } });
    // The batch is not paid yet.
    await assert.rejects(db.referralReward.update({ where: { id: row.id }, data: { status: "paid", payoutTx: sent.txHash } }), /becomes paid only with a paid payout batch/);
    await db.referralPayout.update({ where: { id: sent.id }, data: { status: "paid", ledger: 1001, resolvedAt: START, resolution: "the transfer is in ledger 1001" } });
    // Another hash than the hash of the batch.
    await assert.rejects(db.referralReward.update({ where: { id: row.id }, data: { status: "paid", payoutTx: hash() } }), /becomes paid only with a paid payout batch/);
    await db.referralReward.update({ where: { id: row.id }, data: { status: "paid", payoutTx: sent.txHash } });

    for (const data of [{ status: "pending" }, { status: "pending", payoutId: null }, { payoutTx: hash() }, { releaseReason: "x" }]) {
      await assert.rejects(db.referralReward.update({ where: { id: row.id }, data }), /the row \d+ is paid and cannot change/, JSON.stringify(data));
    }
    assert.deepEqual(await logOf("reward", row.id), [
      [null, "pending", null, null],
      ["pending", "sending", sent.id, null],
      ["sending", "paid", sent.id, sent.txHash],
    ]);
  });

  test("a payout batch keeps its facts, cannot be deleted, and is final when it is paid or failed", async () => {
    const vault = newVault();
    const row = await reward(vault);
    await assert.rejects(batch(vault, [row.id], { status: "paid" }), /a new batch is sending/);
    const sent = await batch(vault, [row.id]);
    await assert.rejects(db.referralPayout.delete({ where: { id: sent.id } }), /the batch \d+ cannot be deleted/);
    const changes: object[] = [
      { txHash: hash() },
      { shares: "101" },
      { rewardIds: [] },
      { referrer: account() },
      { payer: account() },
      { vault: StrKey.encodeContract(randomBytes(32)) },
      { validUntil: new Date(START.getTime() + 1000) },
      { startLedger: 1001 },
    ];
    for (const data of changes) {
      await assert.rejects(db.referralPayout.update({ where: { id: sent.id }, data }), /the facts of the batch \d+ cannot change/, JSON.stringify(data));
    }
    // An unknown result can be read again. A final result cannot change.
    await db.referralPayout.update({ where: { id: sent.id }, data: { status: "unknown", resolution: "not found" } });
    await db.referralPayout.update({ where: { id: sent.id }, data: { status: "unknown", resolution: "not found, second read" } });
    await db.referralPayout.update({ where: { id: sent.id }, data: { status: "failed", resolvedAt: START, resolution: "the time bounds have ended" } });
    for (const data of [{ status: "paid" }, { status: "sending" }, { resolution: "x" }]) {
      await assert.rejects(db.referralPayout.update({ where: { id: sent.id }, data }), /the batch \d+ is failed and cannot change/, JSON.stringify(data));
    }
    const paid = await batch(vault, [row.id]);
    await db.referralPayout.update({ where: { id: paid.id }, data: { status: "paid", ledger: 1002, resolvedAt: START } });
    await assert.rejects(db.referralPayout.update({ where: { id: paid.id }, data: { status: "failed" } }), /the batch \d+ is paid and cannot change/);
    assert.deepEqual(await logOf("payout", sent.id), [
      [null, "sending", sent.id, sent.txHash],
      ["sending", "unknown", sent.id, sent.txHash],
      ["unknown", "unknown", sent.id, sent.txHash],
      ["unknown", "failed", sent.id, sent.txHash],
    ]);
  });

  test("a log row cannot change and cannot be deleted, and the tables cannot be emptied", async () => {
    const vault = newVault();
    const row = await reward(vault);
    const first = await db.referralRowLog.findFirstOrThrow({ where: { subject: "reward", rowId: row.id } });
    await assert.rejects(db.referralRowLog.update({ where: { id: first.id }, data: { toStatus: "paid" } }), /referral_row_log is append-only/);
    await assert.rejects(db.referralRowLog.delete({ where: { id: first.id } }), /referral_row_log is append-only/);
    for (const table of ["referral_row_log", "referral_reward", "referral_payout"]) {
      await assert.rejects(db.$executeRawUnsafe(`TRUNCATE "${table}"`), /cannot be emptied|cannot truncate/, table);
    }
    assert.equal(await db.referralReward.count({ where: { id: row.id } }), 1);
  });

  test("the test setup changes a row with the rules off, and the rules are on again after it", async () => {
    const vault = newVault();
    const row = await reward(vault);
    await withoutReferralRowRules(db, (tx) => tx.referralReward.update({ where: { id: row.id }, data: { shares: "7" } }));
    assert.equal((await db.referralReward.findUniqueOrThrow({ where: { id: row.id } })).shares.toFixed(0), "7");
    await assert.rejects(db.referralReward.update({ where: { id: row.id }, data: { shares: "8" } }), /cannot change/);
    // A failed setup step leaves the rules on: the transaction is rolled back.
    await assert.rejects(withoutReferralRowRules(db, () => Promise.reject(new Error("setup failed"))), /setup failed/);
    await assert.rejects(db.referralReward.delete({ where: { id: row.id } }), /cannot be deleted/);
  });
});
