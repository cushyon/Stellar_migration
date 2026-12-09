import type { PrismaClient } from "@prisma/client";
import {
  NON_GOVERNANCE_TYPES,
  governanceEventView,
  strategyEventView,
  type GovernanceEventView,
  type StrategyEventView,
} from "./vaultEvents.js";

/// The largest page of an event route.
export const EVENT_PAGE_MAX = 200;

/// An event id: the TOID of the ledger position (19 digits), a dash, the index (10 digits).
/// The ids of one contract sort in the order of the chain.
export const EVENT_ID_PATTERN = "^\\d{19}-\\d{10}$";

export interface EventPage {
  limit: number;
  /// Only the events older than this id. No value: the newest events.
  before?: string;
}

const pageWhere = (page: EventPage) => (page.before === undefined ? {} : { id: { lt: page.before } });
const take = (page: EventPage) => Math.min(Math.max(page.limit, 1), EVENT_PAGE_MAX);

/// The governance events of the vault, newest first: each type that does not
/// move shares, assets or trades (config, roles, admin, epoch, cap, upgrade, lock, pause).
export async function governanceEvents(db: PrismaClient, vault: string, page: EventPage): Promise<GovernanceEventView[]> {
  const rows = await db.stellarEvent.findMany({
    where: { contractId: vault, type: { notIn: [...NON_GOVERNANCE_TYPES] }, ...pageWhere(page) },
    orderBy: { id: "desc" },
    take: take(page),
  });
  return rows.map(governanceEventView);
}

/// The strategy events of the vault, newest first, with the keeper decision row of
/// the same transaction when the keeper of this service sent it.
export async function strategyEvents(
  db: PrismaClient,
  vault: string,
  baseAssetId: string,
  page: EventPage
): Promise<StrategyEventView[]> {
  const rows = await db.stellarEvent.findMany({
    where: { contractId: vault, type: "strategy", ...pageWhere(page) },
    orderBy: { id: "desc" },
    take: take(page),
  });
  const hashes = [...new Set(rows.map((row) => row.txHash).filter((hash): hash is string => !!hash))];
  const runs =
    hashes.length === 0
      ? []
      : await db.strategyRun.findMany({
          where: { vault, txHash: { in: hashes }, action: { in: ["buy_risky", "sell_risky"] } },
          orderBy: { id: "asc" },
        });
  // The submitted row of a hash comes first. A hash has one row in practice.
  const runOf = new Map<string, number>();
  for (const run of runs) {
    if (!run.txHash) continue;
    if (!runOf.has(run.txHash) || run.status === "submitted") runOf.set(run.txHash, run.id);
  }
  return rows.map((row) => strategyEventView(row, baseAssetId, (row.txHash && runOf.get(row.txHash)) || null));
}
