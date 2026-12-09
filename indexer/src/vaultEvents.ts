// The kinds of the vault events and their named fields. No read, no write, no environment.

/// The event types that move shares, assets or trades. Each other type is a
/// governance event, so a new admin event is listed on the day it is emitted.
export const NON_GOVERNANCE_TYPES: readonly string[] = ["deposit", "withdraw", "transfer", "approve", "burn", "fees", "strategy"];

export function isGovernanceType(type: string): boolean {
  return !NON_GOVERNANCE_TYPES.includes(type);
}

/// A 32-byte value as 64 hex characters. The ingest stores bytes as hex. A row of
/// an older ingest holds the bytes as an object with the keys "0" to "31".
export function bytesHex(value: unknown): string | null {
  if (typeof value === "string") return /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0 ? value.toLowerCase() : null;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return null;
    const bytes: number[] = [];
    for (let i = 0; i < entries.length; i++) {
      const byte = (value as Record<string, unknown>)[String(i)];
      if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) return null;
      bytes.push(byte);
    }
    return Buffer.from(bytes).toString("hex");
  }
  return null;
}

const list = (data: unknown): unknown[] => (Array.isArray(data) ? data : []);
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/// The named fields of a governance event, from the stored topics and data (vault v4
/// events.rs, and the pausable module). An unknown type gives no field: the raw
/// topics and data stay in the answer.
export function governanceFields(type: string, topics: unknown[], data: unknown): Record<string, unknown> {
  const d = list(data);
  switch (type) {
    case "config":
      return { admin: text(topics[1]), config: data ?? null };
    case "role_set":
      return { role: text(topics[1]), previous: text(d[0]), new: text(d[1]) };
    case "admin_proposed":
      return { admin: text(topics[1]), pending: text(d[0]) };
    case "epoch":
      return { kind: text(topics[1]), value: text(d[0]), initial: text(d[1]), hwm: text(d[2]), floor: text(d[3]), stoppedAt: text(d[4]) };
    case "deposit_cap":
      return { admin: text(topics[1]), previous: text(d[0]), new: text(d[1]) };
    case "upgraded":
      return { admin: text(topics[1]), newWasmHash: bytesHex(data) };
    case "code_locked":
      return { admin: text(topics[1]) };
    case "paused":
    case "unpaused":
      return {};
    default:
      return {};
  }
}

export interface StoredEvent {
  id: string;
  ts: Date;
  ledger: number;
  txHash: string | null;
  type: string;
  topic: unknown;
  data: unknown;
}

export interface GovernanceEventView {
  id: string;
  ts: Date;
  ledger: number;
  txHash: string | null;
  type: string;
  topics: unknown[];
  data: unknown;
  fields: Record<string, unknown>;
}

export function governanceEventView(row: StoredEvent): GovernanceEventView {
  const topics = list(row.topic);
  return {
    id: row.id,
    ts: row.ts,
    ledger: row.ledger,
    txHash: row.txHash,
    type: row.type,
    topics,
    data: row.data ?? null,
    fields: governanceFields(row.type, topics, row.data),
  };
}

export interface StrategyEventView {
  id: string;
  ts: Date;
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
  /// The value that the trade lost, in bps of the value of the trade, both in base
  /// units at the oracle price. Negative: the trade gained. Null when no leg is the base.
  costBps: number | null;
  /// The keeper decision row with the same transaction hash, or null.
  keeperRunId: number | null;
}

const whole = (value: unknown): bigint | null => {
  if (typeof value === "bigint") return value;
  if ((typeof value === "string" && /^-?\d+$/.test(value)) || (typeof value === "number" && Number.isInteger(value))) {
    return BigInt(value);
  }
  return null;
};

/// The cost of one trade in bps, from the NAV of the vault before and after the swap.
/// The vault reads both NAVs in the same transaction, so the difference is the trade.
export function tradeCostBps(input: {
  baseAssetId: string;
  tokenIn: string | null;
  tokenOut: string | null;
  amountIn: bigint | null;
  amountOut: bigint | null;
  navBefore: bigint | null;
  navAfter: bigint | null;
}): number | null {
  const { amountIn, amountOut, navBefore, navAfter } = input;
  if (amountIn === null || amountOut === null || navBefore === null || navAfter === null) return null;
  const loss = navBefore - navAfter;
  let value: bigint;
  if (input.tokenIn === input.baseAssetId) value = amountIn;
  else if (input.tokenOut === input.baseAssetId) value = loss + amountOut;
  else return null;
  if (value <= 0n) return null;
  // Two decimals, rounded toward zero.
  return Number((loss * 1_000_000n) / value) / 100;
}

/// One strategy event. Topics [strategy, operator]; data [nonce, token_in, token_out,
/// amount_in, amount_out, nav_before, nav_after] (v3 and v4).
export function strategyEventView(row: StoredEvent, baseAssetId: string, keeperRunId: number | null): StrategyEventView {
  const topics = list(row.topic);
  const d = list(row.data);
  const tokenIn = text(d[1]);
  const tokenOut = text(d[2]);
  return {
    id: row.id,
    ts: row.ts,
    ledger: row.ledger,
    txHash: row.txHash,
    operator: text(topics[1]),
    nonce: text(d[0]),
    tokenIn,
    tokenOut,
    amountIn: text(d[3]),
    amountOut: text(d[4]),
    navBefore: text(d[5]),
    navAfter: text(d[6]),
    costBps: tradeCostBps({
      baseAssetId,
      tokenIn,
      tokenOut,
      amountIn: whole(d[3]),
      amountOut: whole(d[4]),
      navBefore: whole(d[5]),
      navAfter: whole(d[6]),
    }),
    keeperRunId,
  };
}
