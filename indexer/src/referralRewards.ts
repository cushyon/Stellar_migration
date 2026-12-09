import { Prisma } from "@prisma/client";
import type { DecodedEvent } from "./decode.js";

type Db = Prisma.TransactionClient;

/// The positions of a vault are proven when no ledger gap and no position
/// difference is open for it.
export async function positionsTrusted(db: Db, vault: string): Promise<boolean> {
  const gap = await db.ingestGap.findFirst({ where: { contractId: vault, resolvedAt: null }, select: { id: true } });
  if (gap) return false;
  const drift = await db.positionCorrection.findFirst({ where: { vault, resolvedAt: null }, select: { id: true } });
  return drift === null;
}

/// The reward status that the API serves: `pending` or `paid`. `review` and
/// `sending` are internal statuses: the reward is not paid yet, so it is served as `pending`.
export function publicRewardStatus(status: string): string {
  return status === "review" || status === "sending" ? "pending" : status;
}

/// Link the first deposit of a referred wallet to its binding. Runs before the
/// share delta of the event is applied, so a binding without a deposit stays
/// without one until the wallet really deposits. Only a referral with a deposit
/// earns rewards. A deposit with a ledger time before the claim is not linked: the
/// invitation rewards a deposit that follows it. Returns the log lines of what it did.
export async function attributeDeposit(db: Db, ev: DecodedEvent): Promise<string[]> {
  const vault = ev.contractId;
  const receiver = String(ev.topics[2]);
  const referral = await db.referral.findUnique({
    where: { vault_referee: { vault, referee: receiver } },
  });
  if (!referral || referral.depositTx) return [];
  if (ev.ts.getTime() < referral.claimedAt.getTime()) {
    return [`[referral] deposit of ${receiver} (tx ${ev.txHash}) is before its claim, so it is not linked`];
  }
  await db.referral.update({
    where: { vault_referee: { vault, referee: receiver } },
    data: { depositTx: ev.txHash, ledger: ev.ledger, ts: ev.ts },
  });
  return [`[referral] first deposit of ${receiver} linked to ${referral.referrer} (tx ${ev.txHash})`];
}

/// Credit the referrers for one `fees` event. Runs before the share delta of
/// the event is applied, so the positions and their sum are the holdings that
/// the fee diluted. Idempotent: one reward row per (fee event, referee).
/// Returns the log lines of what it did.
export async function rewardFeeEvent(db: Db, ev: DecodedEvent, referrerShareBps: number): Promise<string[]> {
  const vault = ev.contractId;
  const d = ev.data as unknown[];
  const mgmtFee = BigInt(String(d[0]));
  const perfFee = BigInt(String(d[1]));
  const minted = BigInt(String(d[2]));
  if (perfFee <= 0n || minted <= 0n) return [];
  // Only the performance part of the minted shares is shared.
  const perfShares = (minted * perfFee) / (mgmtFee + perfFee);

  const referrals = await db.referral.findMany({ where: { vault, depositTx: { not: null } } });
  if (referrals.length === 0) return [];

  // The share supply that the fee diluted: the sum of the stored positions before
  // the share delta of this event. It has the same source and the same moment as
  // the position of each referee, so the parts of the referees are never above
  // the whole. The reconcile step proves this sum against the onchain
  // `total_supply`. A snapshot is not used here: it holds the supply of another
  // moment, and a deposit between the snapshot and the fee event gives a wrong part.
  const agg = await db.userPosition.aggregate({ where: { vault }, _sum: { shares: true } });
  const supply = BigInt(agg._sum.shares?.toFixed(0) ?? "0");
  if (supply <= 0n) return [];

  const positions = await db.userPosition.findMany({
    where: { vault, address: { in: referrals.map((r) => r.referee) } },
  });
  const heldBy = new Map(positions.map((p) => [p.address, BigInt(p.shares.toFixed(0))]));

  const shareBps = BigInt(referrerShareBps);
  const rewards: { referrer: string; referee: string; shares: bigint; held: bigint }[] = [];
  for (const r of referrals) {
    const held = heldBy.get(r.referee) ?? 0n;
    if (held <= 0n) continue;
    const refereePart = (perfShares * held) / supply;
    const reward = (refereePart * shareBps) / 10_000n;
    if (reward > 0n) rewards.push({ referrer: r.referrer, referee: r.referee, shares: reward, held });
  }
  if (rewards.length === 0) return [];

  // A reward on positions that are not proven waits for the release rule.
  const status = (await positionsTrusted(db, vault)) ? "pending" : "review";
  const createdAt = new Date();
  const { count } = await db.referralReward.createMany({
    data: rewards.map((r) => ({
      vault,
      feeEventId: ev.id,
      referrer: r.referrer,
      referee: r.referee,
      shares: new Prisma.Decimal(r.shares.toString()),
      status,
      ts: ev.ts,
      refereeShares: new Prisma.Decimal(r.held.toString()),
      supply: new Prisma.Decimal(supply.toString()),
      // No snapshot ledger: the supply is the sum of the positions at the fee event.
      supplyLedger: null,
      shareBps: referrerShareBps,
      createdAt,
    })),
    skipDuplicates: true, // already credited
  });
  if (count !== rewards.length) {
    return [`[referral] event ${ev.id}: ${count} of ${rewards.length} rewards are new, the others were already stored`];
  }
  const note = status === "review" ? ", status review: the positions are not proven" : "";
  return rewards.map(
    (r) => `[referral] ${r.referrer} earns ${r.shares} shares from the fee of ${r.referee} (event ${ev.id}${note})`
  );
}

/// The release rule of a `review` reward. It goes to `pending` when each of these is true:
/// 1. No row of `ingest_gap` or `position_correction` of the vault is open now.
/// 2. The row has its inputs: the position of the referee and the supply.
/// 3. No correction of a position of the vault was found at or after the time of the reward.
///    The supply is the sum of the positions, so a correction of any holder says that an
///    input of the amount was not the onchain value.
/// A row that fails 2 or 3 stays `review` for a person. Returns the log lines.
export async function releaseReviewRewards(db: Db, vault: string, now: Date = new Date()): Promise<string[]> {
  const rows = await db.referralReward.findMany({ where: { vault, status: "review" }, orderBy: { id: "asc" } });
  if (rows.length === 0 || !(await positionsTrusted(db, vault))) return [];

  const since = rows.reduce<Date | null>(
    (min, row) => (row.createdAt && (!min || row.createdAt < min) ? row.createdAt : min),
    null
  );
  if (!since) return [];
  const gaps = await db.ingestGap.findMany({ where: { contractId: vault, resolvedAt: { gt: since } } });
  const drifts = await db.positionCorrection.findMany({ where: { vault, resolvedAt: { gt: since } } });
  const laterDrifts = await db.positionCorrection.findMany({
    where: { vault, detectedAt: { gte: since } },
    select: { detectedAt: true },
  });

  const lines: string[] = [];
  for (const row of rows) {
    const created = row.createdAt;
    if (!created || row.refereeShares === null || row.supply === null) continue;
    if (laterDrifts.some((drift) => drift.detectedAt >= created)) continue;
    const openThen = (detectedAt: Date, resolvedAt: Date | null) => detectedAt <= created && resolvedAt !== null && resolvedAt > created;
    const gapIds = gaps.filter((gap) => openThen(gap.detectedAt, gap.resolvedAt)).map((gap) => gap.id);
    const driftIds = drifts.filter((drift) => openThen(drift.detectedAt, drift.resolvedAt)).map((drift) => drift.id);
    const reason =
      `The rows that were open when the reward was stored are resolved (ingest_gap: ${gapIds.join(", ") || "none"}; ` +
      `position_correction: ${driftIds.join(", ") || "none"}). No row of ingest_gap or position_correction is open. ` +
      `No correction of a position was found after the reward. ` +
      (row.supplyLedger === null
        ? `The supply ${row.supply.toFixed(0)} is the sum of the stored positions before the fee event.`
        : `The supply ${row.supply.toFixed(0)} is the onchain total_supply of the snapshot at ledger ${row.supplyLedger}.`);
    const { count } = await db.referralReward.updateMany({
      where: { id: row.id, status: "review" },
      data: { status: "pending", releasedAt: now, releaseReason: reason },
    });
    if (count === 1) lines.push(`[referral] reward ${row.id} of ${row.referrer} goes from review to pending. ${reason}`);
  }
  return lines;
}
