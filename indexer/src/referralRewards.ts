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

/// The reward status that the API serves: `pending` or `paid`. `review` is an
/// internal status, and it is served as `pending`.
export function publicRewardStatus(status: string): string {
  return status === "review" ? "pending" : status;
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

  // The share supply that the fee diluted. The snapshot reads `total_supply`
  // from the contract every cycle, so it stays right even when the event
  // history has a hole; the sum of the positions is the fallback.
  const snapshot = await db.vaultSnapshot.findFirst({
    where: { contractId: vault, ledger: { lte: ev.ledger } },
    orderBy: { ledger: "desc" },
  });
  let supply = BigInt(snapshot?.totalShares.toString() ?? "0");
  if (supply <= 0n) {
    const agg = await db.userPosition.aggregate({ where: { vault }, _sum: { shares: true } });
    supply = BigInt(agg._sum.shares?.toString() ?? "0");
  }
  if (supply <= 0n) return [];

  const positions = await db.userPosition.findMany({
    where: { vault, address: { in: referrals.map((r) => r.referee) } },
  });
  const heldBy = new Map(positions.map((p) => [p.address, BigInt(p.shares.toString())]));

  const shareBps = BigInt(referrerShareBps);
  const rewards: { referrer: string; referee: string; shares: bigint }[] = [];
  for (const r of referrals) {
    const held = heldBy.get(r.referee) ?? 0n;
    if (held <= 0n) continue;
    const refereePart = (perfShares * held) / supply;
    const reward = (refereePart * shareBps) / 10_000n;
    if (reward > 0n) rewards.push({ referrer: r.referrer, referee: r.referee, shares: reward });
  }
  if (rewards.length === 0) return [];

  // A reward on positions that are not proven waits for a person.
  const status = (await positionsTrusted(db, vault)) ? "pending" : "review";
  const { count } = await db.referralReward.createMany({
    data: rewards.map((r) => ({
      vault,
      feeEventId: ev.id,
      referrer: r.referrer,
      referee: r.referee,
      shares: new Prisma.Decimal(r.shares.toString()),
      status,
      ts: ev.ts,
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
