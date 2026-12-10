/**
 * Client for the Cushion indexer API: history, charts, allocation, keeper runs and referrals.
 * Position, limits and vault state come from the chain (vaultReads.ts).
 */
import { getNetworkConfig } from "@/config/networkConfig";

const base = () => getNetworkConfig().indexerUrl;

/*
 * Reachability of the indexer. A request that fails, or an answer with a 5xx status, means
 * "down". Any other answer, a 404 too, means that the indexer answers.
 */
let reachable: boolean | null = null;
const reachListeners = new Set<() => void>();

/** Null until the first request ends. */
export function indexerReachable(): boolean | null {
  return reachable;
}

export function subscribeIndexerReachable(listener: () => void): () => void {
  reachListeners.add(listener);
  return () => reachListeners.delete(listener);
}

function noteReachable(up: boolean): void {
  if (reachable === up) return;
  reachable = up;
  reachListeners.forEach((listener) => listener());
}

/** `fetch` that records whether the indexer answers. */
export async function indexerFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(url, init);
    noteReachable(res.status < 500);
    return res;
  } catch (e) {
    noteReachable(false);
    throw e;
  }
}

export interface VaultStats {
  vaultId: string;
  tvl: string; // base units (i128 as string)
  sharePrice: number;
  allocation: {
    base: string;
    risky: string;
    basePct: number;
    riskyPct: number;
    safeIsBase: boolean; // the safe leg is the base asset, or the other token
    safePct: number;
    strategyPct: number;
  };
  performance: {
    "30d": number | null;
    "60d": number | null;
    "90d": number | null;
    apy: number | null;
    inception: number | null; // return since first non-zero-price snapshot
  };
  ledger: number;
  ts: string;
}

export interface UserPosition {
  vault: string;
  address: string;
  shares: string; // base units (i128 as string)
  deposited: string; // net assets contributed (deposits - withdrawals), base units
  updatedAt: string;
}

export interface VaultHistoryPoint {
  ts: string;
  ledger: number;
  nav: string; // base units
  totalShares: string;
  sharePrice: number;
  allocBase: string;
  allocRisky: string;
}

export async function fetchVaultHistory(
  contractId: string,
  range: string
): Promise<VaultHistoryPoint[]> {
  try {
    const res = await indexerFetch(`${base()}/vaults/${contractId}/history?range=${range}`, {
      cache: "no-store",
    });
    if (!res.ok) return [];
    return (await res.json()) as VaultHistoryPoint[];
  } catch {
    return [];
  }
}

export interface PricePoint {
  ts: number; // unix seconds
  price: number; // USD
}

export interface PositionHistoryPoint {
  ts: string;
  value: number; // position value, base units (shares × share price)
}

export async function fetchUserPositionHistory(
  contractId: string,
  address: string,
  range: string
): Promise<PositionHistoryPoint[]> {
  try {
    const res = await indexerFetch(
      `${base()}/users/${address}/vaults/${contractId}/history?range=${range}`,
      { cache: "no-store" }
    );
    if (!res.ok) return [];
    return (await res.json()) as PositionHistoryPoint[];
  } catch {
    return [];
  }
}

export async function fetchPriceHistory(symbol: string, days: number): Promise<PricePoint[]> {
  try {
    const res = await indexerFetch(`${base()}/prices/${symbol}?days=${days}`, { cache: "no-store" });
    if (!res.ok) return [];
    return (await res.json()) as PricePoint[];
  } catch {
    return [];
  }
}

export async function fetchVaultStats(contractId: string): Promise<VaultStats | null> {
  try {
    const res = await indexerFetch(`${base()}/vaults/${contractId}/stats`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as VaultStats;
  } catch {
    return null;
  }
}

export async function fetchUserPositions(address: string): Promise<UserPosition[]> {
  try {
    const res = await indexerFetch(`${base()}/users/${address}/positions`, { cache: "no-store" });
    if (!res.ok) return [];
    return (await res.json()) as UserPosition[];
  } catch {
    return [];
  }
}

export interface StrategyRun {
  id: number;
  vault: string;
  ts: string;
  /** record_stop: the keeper asked the vault to record a stop (v4). */
  action: "hold" | "buy_risky" | "sell_risky" | "record_stop";
  /**
   * dry_run: simulated, nothing sent. not_sent: the network asked to try later. expired: the
   * transaction never reached a ledger before its end of validity. `trades=1` gives only
   * submitted, rejected and unknown.
   */
  status: "skipped" | "submitted" | "rejected" | "unknown" | "dry_run" | "not_sent" | "expired";
  targetRiskyPct: number | null;
  actualRiskyPct: number | null;
  amountIn: string | null;
  minOut: string | null;
  nonce: number | null;
  txHash: string | null;
  errorCode: number | null;
  detail: string | null;
}

/** Recent strategy decisions, newest first. `tradesOnly` leaves out the hold rows. */
export async function fetchStrategyRuns(
  contractId: string,
  limit = 8,
  tradesOnly = false
): Promise<StrategyRun[]> {
  try {
    const query = `limit=${limit}${tradesOnly ? "&trades=1" : ""}`;
    const res = await indexerFetch(`${base()}/vaults/${contractId}/strategy-runs?${query}`, {
      cache: "no-store",
    });
    if (!res.ok) return [];
    return (await res.json()) as StrategyRun[];
  } catch {
    return [];
  }
}

/* ── Referral ──────────────────────────────────────────────────────────────
   The vault contract does not know about referrals. A referred wallet signs a
   plain message that names the code, and the indexer keeps the binding with
   its signature, so anyone can repeat the check. */

export interface ReferralSummary {
  address: string;
  code: string | null;
  referrerShareBps: number;
  referred: { vault: string; referee: string; depositTx: string | null; claimedAt: string; ts: string | null }[];
  rewards: {
    pendingShares: string;
    paidShares: string;
    rows: {
      id: number;
      vault: string;
      referee: string;
      shares: string;
      status: string;
      payoutTx: string | null;
      ts: string;
    }[];
  };
  referredBy: { vault: string; referrer: string; code: string; depositTx: string | null } | null;
}

/** The answer of a referral route: the data, or the HTTP status and the code of the error body. */
export type IndexerAnswer<T> = { ok: true; data: T } | { ok: false; status: number | null; code: string | null };

async function indexerJson<T>(url: string, init?: RequestInit): Promise<IndexerAnswer<T>> {
  let res: Response;
  try {
    res = await indexerFetch(url, { cache: "no-store", ...init });
  } catch {
    return { ok: false, status: null, code: null };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok) return { ok: true, data: body as T };
  const code = (body as { code?: unknown } | null)?.code;
  return { ok: false, status: res.status, code: typeof code === "string" ? code : null };
}

const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * The referral code of a wallet. On testnet the indexer creates it on the first call. On mainnet
 * it answers 404 until the wallet signs the text of a new invite link.
 */
export function fetchReferralCode(address: string): Promise<IndexerAnswer<{ code: string }>> {
  return indexerJson(`${base()}/referrals/code/${address}`);
}

export function fetchReferralSummary(address: string): Promise<IndexerAnswer<ReferralSummary>> {
  return indexerJson(`${base()}/users/${address}/referrals`);
}

/**
 * The part of a performance fee that goes to the inviter, in basis points, for a visitor with no
 * wallet. The public referral log of the vault states it. Null when the service gives no rate.
 */
export async function fetchReferrerShareBps(contractId: string): Promise<number | null> {
  const log = await indexerJson<{ referrerShareBps?: unknown }>(`${base()}/vaults/${contractId}/referral-log?limit=1`);
  const bps = log.ok ? log.data?.referrerShareBps : null;
  return typeof bps === "number" && Number.isInteger(bps) && bps > 0 && bps <= 10_000 ? bps : null;
}

/** The text that the wallet signs to confirm an invitation. */
export function fetchReferralMessage(
  vault: string,
  address: string,
  code: string
): Promise<IndexerAnswer<{ issuedAt: number; message: string }>> {
  return indexerJson(`${base()}/referrals/message?vault=${vault}&address=${address}&code=${code}`);
}

/** Send the signed confirmation of an invitation. */
export function postReferralClaim(input: {
  vault: string;
  address: string;
  code: string;
  issuedAt: number;
  signature: string;
}): Promise<IndexerAnswer<unknown>> {
  return indexerJson(`${base()}/referrals/claim`, postJson(input));
}

/** The text that the wallet signs to create its invite link. 404 while the service has no app domain. */
export function fetchLinkMessage(address: string): Promise<IndexerAnswer<{ issuedAt: number; message: string }>> {
  return indexerJson(`${base()}/referrals/code-message?address=${address}`);
}

/** Send the signed request for a new invite link. */
export function postReferralLink(input: {
  address: string;
  issuedAt: number;
  signature: string;
}): Promise<IndexerAnswer<{ address: string; code: string; created: boolean }>> {
  return indexerJson(`${base()}/referrals/code`, postJson(input));
}

/** One trade of the strategy, from the `strategy` event of the vault. Amounts are whole units of the token. */
export interface StrategyEvent {
  /** The event id. The ids sort in the order of the chain. */
  id: string;
  ts: string;
  ledger: number;
  txHash: string | null;
  operator: string | null;
  nonce: string | null;
  tokenIn: string | null;
  tokenOut: string | null;
  amountIn: string | null;
  amountOut: string | null;
  navBefore: string | null;
  navAfter: string | null;
  /** The value that the trade lost, in bps of the trade value at the oracle price. Negative: it gained. */
  costBps: number | null;
  /** The keeper row of the same transaction, or null for a trade that the keeper did not send. */
  keeperRunId: number | null;
}

/**
 * One change of the code, the settings, the roles or the state of the vault. `fields` holds the
 * named values of the known types. Numbers of the chain are strings, an empty option is null.
 */
export interface GovernanceEvent {
  id: string;
  ts: string;
  ledger: number;
  txHash: string | null;
  type: string;
  fields: Record<string, unknown>;
}

/** One page of events, newest first. `before`: only the events older than this id. */
export type EventPageFetch<T> = (contractId: string, limit: number, before?: string) => Promise<IndexerAnswer<T[]>>;

const pageQuery = (limit: number, before?: string) => `limit=${limit}${before ? `&before=${before}` : ""}`;

export const fetchStrategyEvents: EventPageFetch<StrategyEvent> = (contractId, limit, before) =>
  indexerJson(`${base()}/vaults/${contractId}/strategy-events?${pageQuery(limit, before)}`);

export const fetchGovernanceEvents: EventPageFetch<GovernanceEvent> = (contractId, limit, before) =>
  indexerJson(`${base()}/vaults/${contractId}/governance-events?${pageQuery(limit, before)}`);
