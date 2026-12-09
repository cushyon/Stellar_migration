// One event in one database transaction, and the referral rows that it writes.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, type DecodedEvent } from "../src/decode.js";
import { persist, type IngestContext } from "../src/ingest.js";
import { positionsTrusted, publicRewardStatus } from "../src/referralRewards.js";
import { deleteReferralRows } from "./referralRowsSetup.js";

const sym = (name: string) => xdr.ScVal.scvSymbol(name);
const addr = (address: string) => new Address(address).toScVal();
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

describe("publicRewardStatus", () => {
  test("the API serves review as pending", () => {
    assert.equal(publicRewardStatus("review"), "pending");
    assert.equal(publicRewardStatus("pending"), "pending");
    assert.equal(publicRewardStatus("paid"), "paid");
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("persist, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  // New ids for each run, so that two runs on one database do not meet.
  const VAULT = StrKey.encodeContract(randomBytes(32));
  const FIRST_LEDGER = randomInt(100_000_000, 2_000_000_000);
  const [REFEREE, OTHER, REFERRER, FEE_RECIPIENT] = [1, 2, 3, 4].map(() => Keypair.random().publicKey());

  let sequence = 0;
  function event(type: string, topics: xdr.ScVal[], value: xdr.ScVal, txHash?: string): DecodedEvent {
    const ledger = FIRST_LEDGER + ++sequence;
    return decodeEvent({
      id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000001`,
      ledger,
      ledgerClosedAt: new Date(Date.UTC(2026, 11, 9, 12, 0, sequence)).toISOString(),
      contractId: VAULT,
      txHash: txHash === undefined ? sequence.toString(16).padStart(64, "0") : txHash || undefined,
      topic: [sym(type), ...topics],
      value,
    });
  }
  // The amounts of the deposit and of the fee event are the ones of two events of a testnet vault.
  const deposit = (receiver: string, shares = 47804697450n, txHash?: string) =>
    event("deposit", [addr(receiver), addr(receiver)], vec([i128(50000000n), i128(shares)]), txHash);
  const fees = (perfFee = 13732053n) =>
    event("fees", [addr(FEE_RECIPIENT)], vec([i128(636543n), i128(perfFee), i128(13738450425n)]));

  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(`ERROR ${m}`) };
  const ctx: IngestContext = {
    db,
    source: {
      latestLedger: () => Promise.reject(new Error("persist reads no ledger")),
      oldestLedger: () => Promise.reject(new Error("persist reads no ledger")),
      getEvents: () => Promise.reject(new Error("persist reads no event")),
    },
    vaultId: VAULT,
    startLedger: undefined,
    mainnet: false,
    referrerShareBps: 1000,
  };

  async function clean() {
    await deleteReferralRows(db, VAULT);
    await db.referral.deleteMany({ where: { vault: VAULT } });
    await db.userPosition.deleteMany({ where: { vault: VAULT } });
    await db.stellarEvent.deleteMany({ where: { contractId: VAULT } });
    await db.vaultSnapshot.deleteMany({ where: { contractId: VAULT } });
    await db.ingestGap.deleteMany({ where: { contractId: VAULT } });
    await db.positionCorrection.deleteMany({ where: { vault: VAULT } });
  }
  beforeEach(async () => {
    await clean();
    lines.length = 0;
  });
  after(async () => {
    await clean();
    await db.$disconnect();
  });

  const positions = async () =>
    Object.fromEntries(
      (await db.userPosition.findMany({ where: { vault: VAULT } })).map((p) => [p.address, p.shares.toFixed(0)])
    );
  const rewards = async () =>
    (await db.referralReward.findMany({ where: { vault: VAULT }, orderBy: { id: "asc" } })).map((r) => ({
      feeEventId: r.feeEventId,
      referrer: r.referrer,
      referee: r.referee,
      shares: r.shares.toFixed(0),
      status: r.status,
      payoutTx: r.payoutTx,
      ts: r.ts.toISOString(),
    }));
  // The claim comes before each test event: a deposit is linked only after its claim.
  const refer = (referee: string, claimedAt = new Date(Date.UTC(2026, 11, 9, 11, 0, 0))) =>
    db.referral.create({
      data: { vault: VAULT, referee, referrer: REFERRER, code: "TEST22", message: "test message", signature: "test", claimedAt },
    });

  /// The same client, but the first write of a position fails. That write comes after the event insert.
  function failingOnce(client: PrismaClient): PrismaClient {
    let failed = false;
    return new Proxy(client, {
      get(target, property) {
        if (property !== "$transaction") return Reflect.get(target, property);
        return (run: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) =>
          target.$transaction(
            (tx) =>
              run(
                new Proxy(tx, {
                  get(inner, name) {
                    if (name !== "userPosition" || failed) return Reflect.get(inner, name);
                    failed = true;
                    return { upsert: () => Promise.reject(new Error("injected failure")) };
                  },
                })
              ),
            options
          );
      },
    });
  }

  test("a failure after the event insert leaves no event row, and the second run applies the delta once", async () => {
    const ev = deposit(REFEREE);
    const failing = { ...ctx, db: failingOnce(db) };

    await assert.rejects(persist(failing, ev, log), /injected failure/);
    assert.equal(await db.stellarEvent.count({ where: { id: ev.id } }), 0);
    assert.deepEqual(await positions(), {});

    assert.equal(await persist(failing, ev, log), true);
    assert.equal(await db.stellarEvent.count({ where: { id: ev.id } }), 1);
    assert.deepEqual(await positions(), { [REFEREE]: "47804697450" });

    // The event is stored now, so a third run changes nothing.
    assert.equal(await persist(ctx, ev, log), false);
    assert.deepEqual(await positions(), { [REFEREE]: "47804697450" });
  });

  test("the event row holds the transaction hash, or null when the RPC gives none", async () => {
    const withHash = deposit(REFEREE, 1000n, "ab".repeat(32));
    const noHash = deposit(REFEREE, 1000n, "");
    await persist(ctx, withHash, log);
    await persist(ctx, noHash, log);
    const row = await db.stellarEvent.findUniqueOrThrow({ where: { id: withHash.id } });
    assert.equal(row.txHash, "ab".repeat(32));
    assert.equal(row.ledger, withHash.ledger);
    assert.equal(row.type, "deposit");
    assert.deepEqual(row.data, ["50000000", "1000"]);
    assert.equal((await db.stellarEvent.findUniqueOrThrow({ where: { id: noHash.id } })).txHash, null);
    assert.deepEqual(await positions(), { [REFEREE]: "2000" });
  });

  test("with no gap and no drift, the referral rows are the rows of before", async () => {
    await refer(REFEREE);
    const first = deposit(REFEREE);
    const second = deposit(REFEREE, 5n);
    const other = deposit(OTHER, 100000000000n);
    const fee = fees();
    for (const ev of [first, other, fee, second]) assert.equal(await persist(ctx, ev, log), true);

    // The first deposit is linked, and a later deposit does not change the link.
    const referral = await db.referral.findUniqueOrThrow({ where: { vault_referee: { vault: VAULT, referee: REFEREE } } });
    assert.equal(referral.depositTx, first.txHash);
    assert.equal(referral.ledger, first.ledger);
    assert.equal(referral.ts?.toISOString(), first.ts.toISOString());

    // Performance part of the minted shares: 13738450425 x 13732053 / (636543 + 13732053) = 13129823496.
    // Part of the referee: 13129823496 x 47804697450 / 147804697450 = 4246598725. The referrer gets 1000 bps of it.
    assert.deepEqual(await rewards(), [
      {
        feeEventId: fee.id,
        referrer: REFERRER,
        referee: REFEREE,
        shares: "424659872",
        status: "pending",
        payoutTx: null,
        ts: fee.ts.toISOString(),
      },
    ]);
    assert.deepEqual(await positions(), {
      [REFEREE]: "47804697455",
      [OTHER]: "100000000000",
      [FEE_RECIPIENT]: "13738450425",
    });
    assert.deepEqual(lines, [
      `[referral] first deposit of ${REFEREE} linked to ${REFERRER} (tx ${first.txHash})`,
      `[referral] ${REFERRER} earns 424659872 shares from the fee of ${REFEREE} (event ${fee.id})`,
    ]);

    // A fee event that is stored gives no second reward.
    assert.equal(await persist(ctx, fee, log), false);
    assert.equal((await rewards()).length, 1);
  });

  test("the supply of the reward is the sum of the positions at the fee event, and a snapshot does not change it", async () => {
    await refer(REFEREE);
    await persist(ctx, deposit(REFEREE), log);
    const fee = fees();
    const snapshot = { contractId: VAULT, nav: 0, sharePrice: 0, allocBase: 0, allocRisky: 0 };
    await db.vaultSnapshot.create({ data: { ...snapshot, ledger: fee.ledger - 1, totalShares: "200000000000" } });
    await db.vaultSnapshot.create({ data: { ...snapshot, ledger: fee.ledger + 1, totalShares: "1" } });
    await persist(ctx, fee, log);
    // The referee holds each share: 13129823496 x 47804697450 / 47804697450 = 13129823496, and 1000 bps of it.
    assert.deepEqual((await rewards()).map((r) => r.shares), ["1312982349"]);
  });

  test("a deposit before the claim is not linked; the first deposit after the claim is linked", async () => {
    const early = deposit(REFEREE);
    await refer(REFEREE, new Date(early.ts.getTime() + 1000));
    assert.equal(await persist(ctx, early, log), true);
    let referral = await db.referral.findUniqueOrThrow({ where: { vault_referee: { vault: VAULT, referee: REFEREE } } });
    assert.equal(referral.depositTx, null);
    assert.ok(lines.some((line) => line.includes("is before its claim, so it is not linked")));
    const later = deposit(REFEREE, 5n);
    assert.equal(await persist(ctx, later, log), true);
    referral = await db.referral.findUniqueOrThrow({ where: { vault_referee: { vault: VAULT, referee: REFEREE } } });
    assert.equal(referral.depositTx, later.txHash);
  });

  test("no reward for a fee event with no performance fee, and for a referee with no deposit", async () => {
    await refer(REFEREE);
    await refer(OTHER);
    await persist(ctx, deposit(REFEREE), log);
    await persist(ctx, fees(0n), log);
    assert.deepEqual(await rewards(), []);
    await persist(ctx, fees(), log);
    assert.deepEqual((await rewards()).map((r) => r.referee), [REFEREE]);
  });

  test("with an open gap or an open correction, a new reward has the status review", async () => {
    await refer(REFEREE);
    await persist(ctx, deposit(REFEREE), log);
    assert.equal(await positionsTrusted(db, VAULT), true);

    const gap = await db.ingestGap.create({ data: { contractId: VAULT, fromLedger: 2, toLedger: 99 } });
    assert.equal(await positionsTrusted(db, VAULT), false);
    const inGap = fees();
    await persist(ctx, inGap, log);
    assert.match(lines.at(-1) ?? "", /status review: the positions are not proven\)$/);

    await db.ingestGap.update({ where: { id: gap.id }, data: { resolvedAt: new Date(), resolution: "test" } });
    assert.equal(await positionsTrusted(db, VAULT), true);
    await persist(ctx, fees(), log);

    const drift = await db.positionCorrection.create({
      data: { vault: VAULT, address: REFEREE, before: 1, after: 2, ledger: 5 },
    });
    assert.equal(await positionsTrusted(db, VAULT), false);
    await persist(ctx, fees(), log);
    await db.positionCorrection.update({ where: { id: drift.id }, data: { resolvedAt: new Date() } });
    assert.equal(await positionsTrusted(db, VAULT), true);

    assert.deepEqual((await rewards()).map((r) => r.status), ["review", "pending", "review"]);
    // The amount follows the same formula in each status.
    assert.equal((await rewards())[0].shares, "1312982349");
    // The gap of another vault does not change this vault.
    await db.ingestGap.create({ data: { contractId: `${VAULT}-other`, fromLedger: 2, toLedger: 99 } });
    assert.equal(await positionsTrusted(db, VAULT), true);
    await db.ingestGap.deleteMany({ where: { contractId: `${VAULT}-other` } });
  });
});
