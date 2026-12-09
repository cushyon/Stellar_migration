import { Prisma, type PrismaClient } from "@prisma/client";
import type { Alert } from "./alerts.js";
import type { StepResult } from "./cycle.js";
import { ingestOnce, type IngestContext } from "./ingest.js";

type Log = { info: (m: string) => void; error: (m: string) => void };

export interface ShareRead {
  value: bigint;
  /// The ledger that the RPC server used for the read.
  ledger: number;
}

export interface ShareReads {
  totalSupply(vault: string): Promise<ShareRead>;
  balance(vault: string, address: string): Promise<ShareRead>;
}

export interface ReconcileResult {
  /// False when the chain reads and the stored events are not for the same
  /// state. Nothing is compared then, and the next run tries again.
  counted: boolean;
  checked: number;
  corrected: number;
  resolved: number;
}

const units = (value: Prisma.Decimal | null | undefined): bigint => BigInt(value?.toFixed(0) ?? "0");

/// Compare the stored positions with the chain: `total_supply`, and `balance`
/// for the `maxAddresses` positions that wait the longest for a check. A
/// position that is different gets the onchain value, and a row in
/// `position_correction` records it.
export async function reconcilePositions(
  ctx: IngestContext,
  reads: ShareReads,
  options: { maxAddresses: number },
  log?: Log
): Promise<ReconcileResult> {
  const { db, vaultId: vault } = ctx;
  const notCounted = { counted: false, checked: 0, corrected: 0, resolved: 0 };
  if (!(await db.ingestState.findUnique({ where: { contractId: vault } }))) return notCounted;

  const positions = await db.userPosition.findMany({
    where: { vault },
    orderBy: [{ checkedAt: { sort: "asc", nulls: "first" } }, { address: "asc" }],
    take: options.maxAddresses,
  });
  const supply = await reads.totalSupply(vault);
  const balances: ShareRead[] = [];
  for (const position of positions) balances.push(await reads.balance(vault, position.address));

  // The reads and the stored positions are for the same state only when no
  // event is between them. So a second ingest pass must find nothing new, it
  // must scan to a ledger at or after each read, and no read can be older than
  // the last stored event.
  const pass = await ingestOnce(ctx, log);
  const lastEvent = await db.stellarEvent.aggregate({ where: { contractId: vault }, _max: { ledger: true } });
  const ledgers = [supply.ledger, ...balances.map((read) => read.ledger)];
  const sameState =
    pass.inserted === 0 &&
    pass.caughtUp &&
    Math.max(...ledgers) <= pass.scannedTo &&
    Math.min(...ledgers) >= (lastEvent._max.ledger ?? 0);
  if (!sameState) return notCounted;

  const now = new Date();
  const lines: string[] = [];
  const result = await db.$transaction(async (tx) => {
    const openGaps = await tx.ingestGap.findMany({ where: { contractId: vault, resolvedAt: null } });
    const openDrifts = await tx.positionCorrection.findMany({ where: { vault, resolvedAt: null } });

    let corrected = 0;
    const equal: string[] = [];
    for (const [i, position] of positions.entries()) {
      const onchain = balances[i];
      if (units(position.shares) === onchain.value) {
        equal.push(position.address);
        continue;
      }
      const after = new Prisma.Decimal(onchain.value.toString());
      await tx.positionCorrection.create({
        data: { vault, address: position.address, before: position.shares, after, ledger: onchain.ledger, detectedAt: now },
      });
      await tx.userPosition.update({
        where: { vault_address: { vault, address: position.address } },
        data: { shares: after, checkedAt: now },
      });
      corrected++;
      lines.push(
        `[reconcile] the position of ${position.address} was ${position.shares.toFixed(0)}. ` +
          `It is now ${onchain.value}, the onchain balance at ledger ${onchain.ledger}.`
      );
    }
    // Raw SQL, so that a check with no difference does not change `updated_at`.
    // The text cast gives the UTC time in each session time zone, as Prisma stores it.
    if (equal.length > 0) {
      await tx.$executeRaw`UPDATE "user_position" SET "checked_at" = ${now.toISOString()}::timestamp WHERE "vault" = ${vault} AND "address" IN (${Prisma.join(equal)})`;
    }

    // A row from before this run closes when each known address was checked
    // after it and the positions add up to the supply: no holder is missing then.
    const sum = units((await tx.userPosition.aggregate({ where: { vault }, _sum: { shares: true } }))._sum.shares);
    let resolved = 0;
    if (sum === supply.value) {
      const proof = `Each known address was checked after this row, and the sum of the positions is equal to total_supply at ledger ${supply.ledger}.`;
      const allCheckedSince = async (detectedAt: Date) =>
        (await tx.userPosition.count({
          where: { vault, OR: [{ checkedAt: null }, { checkedAt: { lt: detectedAt } }] },
        })) === 0;
      for (const gap of openGaps) {
        if (!(await allCheckedSince(gap.detectedAt))) continue;
        const resolution = `${proof} The events of the ledgers ${gap.fromLedger} to ${gap.toLedger} stay missing.`;
        await tx.ingestGap.update({ where: { id: gap.id }, data: { resolvedAt: now, resolution } });
        resolved++;
      }
      for (const drift of openDrifts) {
        if (!(await allCheckedSince(drift.detectedAt))) continue;
        await tx.positionCorrection.update({ where: { id: drift.id }, data: { resolvedAt: now, resolution: proof } });
        resolved++;
      }
    } else if (openGaps.length === 0 && openDrifts.length === 0 && corrected === 0) {
      await tx.positionCorrection.create({
        data: {
          vault,
          address: null,
          before: new Prisma.Decimal(sum.toString()),
          after: new Prisma.Decimal(supply.value.toString()),
          ledger: supply.ledger,
          detectedAt: now,
        },
      });
      lines.push(
        `[reconcile] the sum of the positions is ${sum}, and total_supply is ${supply.value} at ledger ${supply.ledger}.`
      );
    }
    return { counted: true, checked: positions.length, corrected, resolved };
  });

  for (const line of lines) log?.error(line);
  if (result.resolved > 0) log?.info(`[reconcile] rows of ingest_gap and position_correction that are resolved now: ${result.resolved}`);
  return result;
}

/// The alerts for the open rows of `ingest_gap` and `position_correction`.
export async function positionAlerts(db: PrismaClient, vault: string, reconcileOn: boolean): Promise<StepResult> {
  const gaps = await db.ingestGap.findMany({ where: { contractId: vault, resolvedAt: null } });
  const drifts = await db.positionCorrection.findMany({ where: { vault, resolvedAt: null } });
  const alerts: Alert[] = [];
  const reward = "New referral rewards get the status review";

  if (gaps.length > 0) {
    const ledgers = gaps.reduce((n, gap) => n + gap.toLedger - gap.fromLedger + 1, 0);
    const from = Math.min(...gaps.map((gap) => gap.fromLedger));
    const to = Math.max(...gaps.map((gap) => gap.toLedger));
    alerts.push({
      key: "ingest_gap",
      message:
        `the ingest did not read a part of the vault history, between the ledgers ${from} and ${to} ` +
        `(ledgers not read: ${ledgers}, open rows in ingest_gap: ${gaps.length}). ` +
        `The events of this part are missing, so the positions are not proven. ${reward}. ` +
        (reconcileOn
          ? "The position reconcile closes a row after a full check of the positions."
          : "The position reconcile is off, so the rows stay open."),
    });
  }

  if (drifts.length > 0) {
    const corrected = drifts.filter((drift) => drift.address !== null).length;
    const supply = drifts.find((drift) => drift.address === null);
    alerts.push({
      key: "position_drift",
      message:
        "the stored positions did not agree with the chain. " +
        (corrected > 0 ? `Positions that the reconcile corrected: ${corrected}. ` : "") +
        (supply
          ? `The sum of the positions was ${supply.before.toFixed(0)}, and total_supply was ${supply.after.toFixed(0)} at ledger ${supply.ledger}. `
          : "") +
        `Open rows in position_correction: ${drifts.length}. ${reward} until a full check of the positions passes.`,
    });
  }
  return { alerts, evaluated: ["ingest_gap", "position_drift"] };
}
