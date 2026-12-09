// The rules of the keeper decision. No read, no write, no environment.
import { isPriceCheckCode } from "./vaultErrors.js";
import type { VaultInterface } from "./vaultRead.js";

/// The scale of the prices of the vault (14 decimals).
export const PRICE_SCALE = 100_000_000_000_000n;

export interface GateInput {
  paused: boolean;
  /// The oracle reads of the risk picture passed.
  oracleOk: boolean;
  /// Vault v4 gave the de-risk values (`de_risk_state`) after a refused price check.
  deRiskPath: boolean;
  supply: bigint;
  epochActive: boolean;
}

/// The reason to hold before any price or engine call, or null.
/// A pause comes first: the vault refuses each trade while it is paused, also a sell.
export function gateHold(input: GateInput): string | null {
  if (input.paused) return "vault is paused";
  if (!input.oracleOk && !input.deRiskPath) return "oracle unavailable";
  if (input.supply === 0n) return "vault has no shares";
  if (!input.epochActive) return "no epoch started: the admin must call start_epoch";
  return null;
}

/// True when the keeper reads `de_risk_state` and may only sell. Only vault v4 has
/// that view, and only a refused price check (41 or 51) leaves a sell possible.
/// A stale or missing quote (40, 42) stops each trade, also on v4.
export function usesDeRiskPrices(vaultInterface: VaultInterface, code: number | null): boolean {
  return vaultInterface === "v4" && isPriceCheckCode(code);
}

export interface TradeInput {
  /// The latch, or the stop that the vault reads now.
  stopped: boolean;
  /// The prices are de-risk prices: the vault accepts a sell only.
  onlySell: boolean;
  /// The risky share of the NAV that the engine asks for, in %. Not used when stopped.
  targetRiskyPct: number | null;
  risky: string;
  safe: string;
  riskyBalance: bigint;
  /// Base units for one unit of the token, scaled by 10^14.
  riskyPrice: bigint;
  safePrice: bigint;
  /// The NAV in safe units.
  navSafe: number;
  maxTradeSize: bigint;
  /// PARAM: risk parameter, set per deployment.
  driftBps: number;
}

export type Decision =
  | { kind: "hold"; reason: string; targetRiskyPct?: number; actualRiskyPct?: number }
  | {
      kind: "trade";
      action: "buy_risky" | "sell_risky";
      tokenIn: string;
      tokenOut: string;
      amountIn: bigint;
      targetRiskyPct: number;
      actualRiskyPct: number;
    };

/// The trade of this cycle, or a hold with its reason.
/// A stop means: the target is 0% risky, the engine answer does not count, the
/// keeper never buys, and the drift threshold does not apply. The rest is sold in
/// trades of at most `max_trade_size`.
export function decideTrade(input: TradeInput): Decision {
  const priceRiskyInSafe = Number(input.riskyPrice) / Number(input.safePrice);
  const actualRiskyValue = Number(input.riskyBalance) * priceRiskyInSafe;
  const actualRiskyPct = input.navSafe > 0 ? (actualRiskyValue / input.navSafe) * 100 : 0;

  if (input.stopped) {
    const pct = { targetRiskyPct: 0, actualRiskyPct };
    if (input.riskyBalance <= 0n) return { kind: "hold", reason: "the strategy has stopped and holds no risky asset", ...pct };
    const amountIn = input.riskyBalance > input.maxTradeSize ? input.maxTradeSize : input.riskyBalance;
    return { kind: "trade", action: "sell_risky", tokenIn: input.risky, tokenOut: input.safe, amountIn, ...pct };
  }

  if (input.targetRiskyPct === null) return { kind: "hold", reason: "no target from the engine", actualRiskyPct };
  const targetRiskyPct = input.targetRiskyPct;
  const pct = { targetRiskyPct, actualRiskyPct };
  const delta = (targetRiskyPct / 100) * input.navSafe - actualRiskyValue;
  const driftPct = input.navSafe > 0 ? Math.abs(delta) / input.navSafe : 0;
  const buy = delta > 0;

  if (buy && input.onlySell) {
    return { kind: "hold", reason: "a price is outside its limit or has no reference: the keeper may only sell", ...pct };
  }
  if (driftPct * 10_000 < input.driftBps) {
    return { kind: "hold", reason: `drift ${(driftPct * 100).toFixed(2)}% below the threshold`, ...pct };
  }

  // amount_in in units of token_in: a buy pays in the safe asset, a sell pays in the risky asset.
  let amountIn = BigInt(Math.floor(buy ? Math.abs(delta) : Math.abs(delta) / priceRiskyInSafe));
  if (!buy && amountIn > input.riskyBalance) amountIn = input.riskyBalance;
  if (amountIn > input.maxTradeSize) amountIn = input.maxTradeSize;
  if (amountIn <= 0n) return { kind: "hold", reason: "amount rounds to zero", ...pct };
  return {
    kind: "trade",
    action: buy ? "buy_risky" : "sell_risky",
    tokenIn: buy ? input.safe : input.risky,
    tokenOut: buy ? input.risky : input.safe,
    amountIn,
    ...pct,
  };
}

/// The smallest output that the vault accepts (error 43 under it), with the
/// formula and the integer division of the vault.
export function capMinOut(amountIn: bigint, priceIn: bigint, priceOut: bigint, maxSlippageBps: number): bigint {
  const expectedOut = (amountIn * priceIn) / priceOut;
  return (expectedOut * BigInt(10_000 - maxSlippageBps)) / 10_000n;
}

export interface MinOutInput {
  amountIn: bigint;
  /// The prices that the vault uses for this trade, base units scaled by 10^14.
  priceIn: bigint;
  priceOut: bigint;
  /// `max_slippage_bps` of the vault config.
  maxSlippageBps: number;
  /// PARAM: risk parameter, set per deployment.
  keeperSlippageBps: number;
  /// The output of a simulation of this trade. Required for a trade into the safe asset.
  quoteOut: bigint | null;
}

/// `min_amount_out` of a trade. A trade into the safe asset starts from the pool
/// quote. A buy starts from the oracle price. Never under the vault cap.
export function minOutFor(input: MinOutInput): bigint {
  const cap = capMinOut(input.amountIn, input.priceIn, input.priceOut, input.maxSlippageBps);
  const start = input.quoteOut ?? (input.amountIn * input.priceIn) / input.priceOut;
  const own = (start * BigInt(10_000 - input.keeperSlippageBps)) / 10_000n;
  return own > cap ? own : cap;
}

export interface RecordStopInput {
  vaultInterface: VaultInterface;
  epochActive: boolean;
  /// `get_epoch().stopped_at`. Null on vault v3.
  stoppedAt: bigint | null;
  stopped: boolean;
  /// `record_stop` needs checked prices. On other prices it gives 41 or 51.
  pricesChecked: boolean;
}

/// True when the keeper sends `record_stop`: vault v4, a live epoch, a real stop, and no recorded stop.
export function recordStopDue(input: RecordStopInput): boolean {
  return (
    input.vaultInterface === "v4" &&
    input.epochActive &&
    input.stoppedAt === 0n &&
    input.stopped &&
    input.pricesChecked
  );
}

/// The answers of `record_stop` that are no fault: a price that is not checked (41, 51),
/// a value back over the floor (47), or no epoch (45). The next cycle tries again.
export function recordStopQuietSkip(code: number | null): boolean {
  return code === 41 || code === 51 || code === 47 || code === 45;
}
