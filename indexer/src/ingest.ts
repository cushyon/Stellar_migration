import { Prisma, type PrismaClient } from "@prisma/client";
import { decodeEvent, jsonSafe, ledgerOfCursor, shareDeltas, type DecodedEvent } from "./decode.js";
import { attributeDeposit, rewardFeeEvent } from "./referralRewards.js";

const LEDGERS_PER_DAY = 17280; // ~5s ledgers
// Cold-start lookback. RPC getEvents retains ~7 days, but the queryable window
// is bounded, so we start ~1 day back (captures recent activity safely within
// retention). Older history would need the archive `getLedgers` path - a
// documented follow-up, not needed now.
const COLD_START_LOOKBACK = LEDGERS_PER_DAY;
const PAGE_SIZE = 100;
const PAGE_BUDGET = 500;

type Log = { info: (m: string) => void; error: (m: string) => void };

export interface EventPage {
  events: unknown[];
  cursor?: string;
  latestLedger?: number;
}

/// The RPC reads of the ingest, for the events of one contract.
export interface EventSource {
  latestLedger(): Promise<number>;
  /// The oldest ledger that the RPC server still has. Null when it does not say.
  oldestLedger(): Promise<number | null>;
  getEvents(request: { startLedger: number; limit: number } | { cursor: string; limit: number }): Promise<EventPage>;
}

export interface IngestContext {
  db: PrismaClient;
  source: EventSource;
  vaultId: string;
  startLedger: number | undefined;
  /// On mainnet a first start under the RPC window stops the ingest.
  mainnet: boolean;
  referrerShareBps: number;
  pageBudget?: number;
}

export interface IngestResult {
  inserted: number;
  /// The last ledger that is fully ingested. The next scan starts after it.
  scannedTo: number;
  /// False when the page budget ended before the scan reached the latest ledger.
  caughtUp: boolean;
}

/// The RPC server names its ledger range when a start ledger is outside it.
function rangeStartOf(e: unknown): number | null {
  const match = /ledger range:\s*(\d+)\s*-\s*(\d+)/.exec((e as { message?: string })?.message ?? "");
  return match ? Number(match[1]) : null;
}

/// The ledgers `from` to `to` cannot be read. A range that continues an open
/// row makes that row longer. The cursor moves in the same transaction, so the
/// same range is not recorded twice.
async function recordGap(db: PrismaClient, contractId: string, from: number, to: number): Promise<void> {
  await db.$transaction(async (tx) => {
    const open = await tx.ingestGap.findFirst({ where: { contractId, resolvedAt: null, toLedger: from - 1 } });
    if (open) await tx.ingestGap.update({ where: { id: open.id }, data: { toLedger: to } });
    else await tx.ingestGap.create({ data: { contractId, fromLedger: from, toLedger: to, detectedAt: new Date() } });
    await tx.ingestState.upsert({
      where: { contractId },
      create: { contractId, lastLedger: to },
      update: { lastLedger: to },
    });
  });
}

/// One ingest cycle: scan from the last-ingested ledger, dedup on event id
/// (TOID) via a unique insert, and maintain user_position. Idempotent:
/// re-running ingests zero duplicates.
export async function ingestOnce(ctx: IngestContext, log?: Log): Promise<IngestResult> {
  const { db, source, vaultId } = ctx;
  const latest = await source.latestLedger();
  const state = await db.ingestState.findUnique({ where: { contractId: vaultId } });
  let start = state ? state.lastLedger + 1 : (ctx.startLedger ?? Math.max(1, latest - COLD_START_LOOKBACK));
  if (start > latest) return { inserted: 0, scannedTo: start - 1, caughtUp: true };

  // The RPC keeps only a few days of ledgers. After a long stop, the stored
  // cursor falls out of that window, so the scan restarts at the oldest ledger
  // the RPC still has. The events in between are lost: a row in `ingest_gap` says so.
  const skipTo = async (oldest: number) => {
    if (!state && ctx.mainnet) {
      throw new Error(
        `the first ledger to read (${start}) is older than the oldest ledger of the RPC server (${oldest}). ` +
          "The ingest does not begin, because it cannot read the first events of the vault."
      );
    }
    log?.error(`[ingest] cursor ${start} is older than the RPC window; restarting at ${oldest}`);
    await recordGap(db, vaultId, start, oldest - 1);
    start = oldest;
  };
  const oldest = await source.oldestLedger().catch(() => null);
  if (oldest !== null && oldest > start) await skipTo(Math.min(oldest, latest));

  let cursor: string | undefined;
  const readPage = (): Promise<EventPage> =>
    cursor === undefined
      ? source.getEvents({ startLedger: start, limit: PAGE_SIZE })
      : source.getEvents({ cursor, limit: PAGE_SIZE });

  let first: EventPage;
  try {
    first = await readPage();
  } catch (e) {
    // The server gave no oldest ledger, or its window moved after that read.
    const rangeStart = rangeStartOf(e);
    if (rangeStart === null || rangeStart <= start) throw e;
    await skipTo(Math.min(rangeStart, latest));
    first = await readPage();
  }

  let inserted = 0;
  let caughtUp = false;
  let lastLatest = latest;

  // getEvents returns a `cursor` on EVERY page - including empty ones - that
  // advances through the ledger range a window at a time. Paginate on the
  // cursor until it stops advancing (caught up to latest); do NOT stop just
  // because a page has < limit events (early pages are often empty).
  const budget = ctx.pageBudget ?? PAGE_BUDGET;
  for (let page = 0; page < budget; page++) {
    const res = page === 0 ? first : await readPage();
    for (const raw of res.events) {
      if (await persist(ctx, decodeEvent(raw), log)) inserted++;
    }
    if (res.latestLedger) lastLatest = res.latestLedger;

    const next = res.cursor;
    if (!next) break;
    if (next === cursor) {
      caughtUp = true;
      break;
    }
    cursor = next;
  }

  // A complete scan read every ledger up to its last cursor. A scan that the
  // page budget stopped can have unread events in the ledger of its cursor.
  const cursorLedger = cursor === undefined ? null : ledgerOfCursor(cursor);
  if (cursorLedger === null) {
    throw new Error(
      `the RPC server gave no event cursor, or a cursor in a form that is not known. The ingest cursor stays at ${start - 1}.`
    );
  }
  const scannedTo = Math.max(start - 1, caughtUp ? Math.min(lastLatest, cursorLedger) : cursorLedger - 1);

  await db.ingestState.upsert({
    where: { contractId: vaultId },
    create: { contractId: vaultId, lastLedger: scannedTo },
    update: { lastLedger: scannedTo },
  });
  if (inserted) log?.info(`[ingest] +${inserted} events, ledger → ${scannedTo}`);
  if (!caughtUp) log?.info(`[ingest] the page budget ended at ledger ${scannedTo}. The next cycle continues the scan.`);
  return { inserted, scannedTo, caughtUp };
}

/// One event in one database transaction: the event row, the referral link,
/// the rewards and the share deltas. All or nothing, so an event row never
/// stays without its deltas. False for an event that is already stored.
export async function persist(ctx: IngestContext, ev: DecodedEvent, log?: Log): Promise<boolean> {
  const lines: string[] = [];
  const stored = await ctx.db.$transaction(async (tx) => {
    const { count } = await tx.stellarEvent.createMany({
      data: [
        {
          id: ev.id,
          ledger: ev.ledger,
          ts: ev.ts,
          contractId: ev.contractId,
          type: ev.type,
          topic: jsonSafe(ev.topics) as Prisma.InputJsonValue,
          data: jsonSafe(ev.data) as Prisma.InputJsonValue,
          txHash: ev.txHash || null,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 0) return false; // duplicate TOID - already ingested

    // Referral: a deposit may be the first one of a referred wallet, and a fee
    // event pays the referrers. Both read the positions as they stand before it.
    if (ev.type === "deposit") lines.push(...(await attributeDeposit(tx, ev)));
    if (ev.type === "fees") lines.push(...(await rewardFeeEvent(tx, ev, ctx.referrerShareBps)));

    for (const d of shareDeltas(ev)) {
      const amount = new Prisma.Decimal(d.delta.toString());
      await tx.userPosition.upsert({
        where: { vault_address: { vault: d.vault, address: d.address } },
        create: { vault: d.vault, address: d.address, shares: amount },
        update: { shares: { increment: amount } },
      });
    }
    return true;
  });
  if (stored) for (const line of lines) log?.info(line);
  return stored;
}
