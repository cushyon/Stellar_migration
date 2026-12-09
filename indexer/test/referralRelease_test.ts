// The inputs that a reward stores, and the release rule of a `review` reward.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, type DecodedEvent } from "../src/decode.js";
import { persist, type IngestContext } from "../src/ingest.js";
import { releaseReviewRewards } from "../src/referralRewards.js";
import { claimReferral } from "../src/referral.js";
import { legacyClaimMessage } from "../src/referralMessage.js";
import { deleteReferralRows, withoutReferralRowRules } from "./referralRowsSetup.js";

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("reward inputs and the release of review rewards, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vaults: string[] = [];
  const sym = (name: string) => xdr.ScVal.scvSymbol(name);
  const addr = (address: string) => new Address(address).toScVal();
  const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
  const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
  const log = { info: () => {}, error: () => {} };

  /// A vault with one referee that holds 47000000000 of 147000000000 shares, and one fee event.
  /// `snapshotShares` is the supply of the last snapshot before the fee event. `lateDeposit` adds a
  /// deposit of the other holder between that snapshot and the fee event.
  async function rewardWhile(open: "gap" | "drift" | "none", snapshotShares: string | null = "147000000000", lateDeposit = 0n) {
    const vault = StrKey.encodeContract(randomBytes(32));
    vaults.push(vault);
    const first = randomInt(100_000_000, 2_000_000_000);
    let sequence = 0;
    const event = (type: string, topics: xdr.ScVal[], value: xdr.ScVal): DecodedEvent => {
      const ledger = first + ++sequence;
      return decodeEvent({
        id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000001`,
        ledger,
        ledgerClosedAt: new Date(Date.UTC(2026, 11, 9, 12, 0, sequence)).toISOString(),
        contractId: vault,
        txHash: randomBytes(32).toString("hex"),
        topic: [sym(type), ...topics],
        value,
      });
    };
    const ctx: IngestContext = {
      db,
      source: {
        latestLedger: () => Promise.reject(new Error("no ledger")),
        oldestLedger: () => Promise.reject(new Error("no ledger")),
        getEvents: () => Promise.reject(new Error("no event")),
      },
      vaultId: vault,
      startLedger: undefined,
      mainnet: false,
      referrerShareBps: 2000,
    };
    const referee = Keypair.random().publicKey();
    const [other, referrer, recipient] = [1, 2, 3].map(() => Keypair.random().publicKey());
    await db.referral.create({
      data: { vault, referee, referrer, code: "K2RWCV", message: "m", signature: "s", claimedAt: new Date(Date.UTC(2026, 11, 9, 11)) },
    });
    const deposit = event("deposit", [addr(referee), addr(referee)], vec([i128(1n), i128(47000000000n)]));
    const otherDeposit = event("deposit", [addr(other), addr(other)], vec([i128(1n), i128(100000000000n)]));
    const late = lateDeposit > 0n ? [event("deposit", [addr(other), addr(other)], vec([i128(1n), i128(lateDeposit)]))] : [];
    const fee = event("fees", [addr(recipient)], vec([i128(636543n), i128(13732053n), i128(13738450425n)]));
    if (snapshotShares !== null) {
      await db.vaultSnapshot.create({
        data: { contractId: vault, ledger: otherDeposit.ledger, totalShares: snapshotShares, nav: 0, sharePrice: 0, allocBase: 0, allocRisky: 0 },
      });
    }
    for (const ev of [deposit, otherDeposit, ...late]) await persist(ctx, ev, log);
    if (open === "gap") await db.ingestGap.create({ data: { contractId: vault, fromLedger: 1, toLedger: 2, detectedAt: new Date(Date.now() - 1000) } });
    if (open === "drift") {
      await db.positionCorrection.create({ data: { vault, address: null, before: 1, after: 2, ledger: 1, detectedAt: new Date(Date.now() - 1000) } });
    }
    await persist(ctx, fee, log);
    const reward = await db.referralReward.findFirstOrThrow({ where: { vault } });
    return { vault, referee, reward };
  }

  after(async () => {
    for (const vault of vaults) {
      await deleteReferralRows(db, vault);
      await db.referral.deleteMany({ where: { vault } });
      await db.userPosition.deleteMany({ where: { vault } });
      await db.stellarEvent.deleteMany({ where: { contractId: vault } });
      await db.vaultSnapshot.deleteMany({ where: { contractId: vault } });
      await db.ingestGap.deleteMany({ where: { contractId: vault } });
      await db.positionCorrection.deleteMany({ where: { vault } });
    }
    await db.$disconnect();
  });

  test("a new reward stores the position of the referee, the sum of the positions as the supply, and the share", async () => {
    const { reward } = await rewardWhile("none");
    assert.equal(reward.status, "pending");
    assert.deepEqual(
      [reward.refereeShares?.toFixed(0), reward.supply?.toFixed(0), reward.shareBps, reward.createdAt instanceof Date],
      ["47000000000", "147000000000", 2000, true]
    );
    assert.equal(reward.supplyLedger, null);
    // 13738450425 x 13732053 / 14368596 = 13129823496; x 47000000000 / 147000000000 = 4197970777; 2000 bps.
    assert.equal(reward.shares.toFixed(0), "839594155");
  });

  test("the supply is the sum of the positions at the fee event, not the supply of an earlier snapshot", async () => {
    // The last snapshot is older than a deposit of 853000000000 shares. Supply at the fee event: 1000000000000.
    const { reward } = await rewardWhile("none", "147000000000", 853000000000n);
    assert.deepEqual([reward.refereeShares?.toFixed(0), reward.supply?.toFixed(0), reward.supplyLedger], ["47000000000", "1000000000000", null]);
    // 13129823496 x 47000000000 / 1000000000000 = 617101704; 2000 bps.
    assert.equal(reward.shares.toFixed(0), "123420340");

    // A snapshot with a supply under the position of the referee cannot give a part above the whole.
    const small = await rewardWhile("none", "1000");
    assert.deepEqual([small.reward.supply?.toFixed(0), small.reward.shares.toFixed(0)], ["147000000000", "839594155"]);

    // With no snapshot the result is the same.
    const none = await rewardWhile("none", null);
    assert.deepEqual([none.reward.supply?.toFixed(0), none.reward.shares.toFixed(0), none.reward.status], ["147000000000", "839594155", "pending"]);
  });

  test("a review reward stays review while the gap is open, and goes to pending with the reason when it closes", async () => {
    const { vault, reward } = await rewardWhile("gap");
    assert.equal(reward.status, "review");
    assert.deepEqual(await releaseReviewRewards(db, vault), []);
    const gap = await db.ingestGap.findFirstOrThrow({ where: { contractId: vault } });
    await db.ingestGap.update({ where: { id: gap.id }, data: { resolvedAt: new Date(), resolution: "checked" } });
    const lines = await releaseReviewRewards(db, vault);
    assert.equal(lines.length, 1);
    const row = await db.referralReward.findUniqueOrThrow({ where: { id: reward.id } });
    assert.equal(row.status, "pending");
    assert.ok(row.releasedAt);
    assert.match(row.releaseReason ?? "", new RegExp(`ingest_gap: ${gap.id};`));
    assert.match(row.releaseReason ?? "", /The supply 147000000000 is the sum of the stored positions before the fee event\./);
    // A second call changes nothing.
    assert.deepEqual(await releaseReviewRewards(db, vault), []);
  });

  test("a correction of the position of the referee after the reward keeps it in review", async () => {
    const { vault, referee, reward } = await rewardWhile("drift");
    await db.positionCorrection.create({ data: { vault, address: referee, before: 1, after: 2, ledger: 1, detectedAt: new Date(Date.now() + 1000) } });
    await db.positionCorrection.updateMany({ where: { vault }, data: { resolvedAt: new Date(Date.now() + 2000), resolution: "checked" } });
    assert.deepEqual(await releaseReviewRewards(db, vault), []);
    assert.equal((await db.referralReward.findUniqueOrThrow({ where: { id: reward.id } })).status, "review");
  });

  test("a correction of the position of another holder after the reward keeps it in review", async () => {
    const { vault, reward } = await rewardWhile("drift");
    const holder = Keypair.random().publicKey();
    await db.positionCorrection.create({ data: { vault, address: holder, before: 1, after: 2, ledger: 1, detectedAt: new Date(Date.now() + 1000) } });
    await db.positionCorrection.updateMany({ where: { vault }, data: { resolvedAt: new Date(Date.now() + 2000), resolution: "checked" } });
    assert.deepEqual(await releaseReviewRewards(db, vault), []);
    assert.equal((await db.referralReward.findUniqueOrThrow({ where: { id: reward.id } })).status, "review");
  });

  test("an older review reward with a snapshot supply keeps its reason text, and a reward with no stored inputs stays in review", async () => {
    const snap = await rewardWhile("gap");
    // A row from before the rule that uses the positions at the fee event. The database rules refuse this change of an input.
    await withoutReferralRowRules(db, (tx) => tx.referralReward.update({ where: { id: snap.reward.id }, data: { supplyLedger: 4242 } }));
    await db.ingestGap.updateMany({ where: { contractId: snap.vault }, data: { resolvedAt: new Date(), resolution: "checked" } });
    assert.equal((await releaseReviewRewards(db, snap.vault)).length, 1);
    const released = await db.referralReward.findUniqueOrThrow({ where: { id: snap.reward.id } });
    assert.match(released.releaseReason ?? "", /onchain total_supply of the snapshot at ledger 4242\./);

    const old = await rewardWhile("gap");
    await withoutReferralRowRules(db, (tx) =>
      tx.referralReward.update({ where: { id: old.reward.id }, data: { refereeShares: null, supply: null, createdAt: null } })
    );
    await db.ingestGap.updateMany({ where: { contractId: old.vault }, data: { resolvedAt: new Date(), resolution: "checked" } });
    assert.deepEqual(await releaseReviewRewards(db, old.vault), []);
  });

  test("a claim stores the signature with no space around it", async () => {
    const vault = StrKey.encodeContract(randomBytes(32));
    vaults.push(vault);
    const referee = Keypair.random();
    const owner = Keypair.random().publicKey();
    const code = `T${randomInt(10_000, 99_999)}`;
    await db.referralCode.create({ data: { code, address: owner } });
    const issuedAt = Math.floor(Date.now() / 1000);
    const text = legacyClaimMessage(vault, referee.publicKey(), code, issuedAt);
    const signature = Buffer.from(referee.signMessage(text)).toString("base64");
    const result = await claimReferral(
      db,
      { vault, referee: referee.publicKey(), code, issuedAt, signature: `  ${signature}\n` },
      { network: "testnet", vaultId: vault, appDomain: undefined }
    );
    assert.equal(result.ok, true);
    const row = await db.referral.findUniqueOrThrow({ where: { vault_referee: { vault, referee: referee.publicKey() } } });
    assert.equal(row.signature, signature);
    await db.referralCode.delete({ where: { code } });
  });
});
