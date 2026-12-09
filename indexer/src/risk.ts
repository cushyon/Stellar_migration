import { Prisma, type PrismaClient } from "@prisma/client";
import type { Alert } from "./alerts.js";
import { describeVaultError } from "./vaultErrors.js";
import {
  readVaultState,
  type EpochState,
  type OracleRead,
  type VaultConfig,
  type VaultInterface,
  type VaultReads,
  type VaultState,
} from "./vaultRead.js";

export type { EpochState, VaultConfig } from "./vaultRead.js";

const PRICE_SCALE = 1e14; // the vault returns prices and share values with 14 decimals

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

export interface RiskPicture {
  vaultInterface: VaultInterface;
  config: VaultConfig;
  nav: bigint;
  supply: bigint;
  sharePrice: number;
  baseBalance: bigint;
  basePct: number; // share of the NAV held in the base asset
  safeAsset: string;
  safeIsBase: boolean;
  epoch: EpochState;
  /// Share value in the safe asset, per share, unscaled (share_value_safe / 1e14).
  valueSafe: number;
  floorPct: number; // floor / epoch start value
  valuePct: number; // value / epoch start value
  cushionPct: number; // (value - floor) / epoch start value
  /// The stop is recorded onchain (vault v4 only).
  latched: boolean;
  /// The latch, or `strategy_stopped()` of the vault.
  stopped: boolean;
  oracleOk: boolean;
  oracle: OracleRead;
  paused: boolean;
  alerts: Alert[];
  /// The alert keys that this picture checked. Only a checked key can clear.
  evaluated: string[];
}

/// The risk picture and its alerts from one state read. No read, no write.
export function riskFromState(state: VaultState, baseAssetId: string, cushionAlertPct: number): RiskPicture {
  const { epoch, supply, nav, oracle } = state;
  const oracleOk = oracle.ok;
  const alerts: Alert[] = [];
  if (!oracleOk) {
    const cause = oracle.code !== null ? describeVaultError(oracle.code) : (oracle.reason ?? "no answer");
    alerts.push({ key: "oracle", message: `share value unavailable: ${cause}` });
  }

  const navNum = Number(nav);
  const basePct = navNum > 0 ? Number(state.baseBalance) / navNum : 1;
  const sharePrice = supply > 0n ? navNum / Number(supply) : 0;

  const valueSafe = Number(state.valueScaled) / PRICE_SCALE;
  const initial = Number(epoch.initial) / PRICE_SCALE;
  const floor = Number(epoch.floor) / PRICE_SCALE;
  const floorPct = initial > 0 ? floor / initial : 0;
  const valuePct = initial > 0 && oracleOk ? valueSafe / initial : 0;
  const cushionPct = initial > 0 && oracleOk ? (valueSafe - floor) / initial : 0;

  if (state.paused) alerts.push({ key: "paused", message: "the vault is paused" });
  if (supply === 0n) alerts.push({ key: "no_shares", message: "the vault has no shares" });
  if (!epoch.active && supply > 0n) {
    alerts.push({ key: "epoch_not_started", message: "no epoch is active, the strategy cannot trade" });
  }
  if (state.stopped && oracleOk) {
    alerts.push({
      key: "floor_reached",
      message:
        `share value ${(valuePct * 100).toFixed(1)}% of start is at or under the floor ${(floorPct * 100).toFixed(1)}%: ` +
        `the strategy has stopped${state.latched ? " (the stop is recorded onchain)" : ""}`,
    });
  } else if (state.stopped) {
    // With no price, only a recorded stop is known.
    alerts.push({
      key: "floor_reached",
      message: `the stop is recorded onchain: the share value went at or under the floor ${(floorPct * 100).toFixed(1)}% of start`,
    });
  } else if (epoch.active && oracleOk && supply > 0n && cushionPct < cushionAlertPct) {
    alerts.push({
      key: "cushion",
      message: `share value ${(valuePct * 100).toFixed(1)}% of start is close to the floor ${(floorPct * 100).toFixed(1)}%`,
    });
  }

  // Without the oracle the floor alerts are not checked, so they keep their state.
  // A recorded stop needs no price, so the stop alert is checked also then.
  const evaluated = ["oracle", "paused", "no_shares", "epoch_not_started"];
  if (oracleOk) evaluated.push("floor_reached", "cushion");
  else if (state.latched) evaluated.push("floor_reached");

  return {
    vaultInterface: state.vaultInterface,
    config: state.config,
    nav,
    supply,
    sharePrice,
    baseBalance: state.baseBalance,
    basePct,
    safeAsset: state.config.safe_asset,
    safeIsBase: state.config.safe_asset === baseAssetId,
    epoch,
    valueSafe,
    floorPct,
    valuePct,
    cushionPct,
    latched: state.latched,
    stopped: state.stopped,
    oracleOk,
    oracle,
    paused: state.paused,
    alerts,
    evaluated,
  };
}

export interface RiskContext {
  db: PrismaClient;
  reads: VaultReads;
  baseAssetId: string;
  /// Points of the epoch start value above the floor. PARAM: risk parameter, set per deployment.
  cushionAlertPct: number;
  notify(vault: string, alerts: Alert[], evaluated: ReadonlySet<string>, log?: Log): Promise<void>;
}

/// Read the risk picture of a vault: where the share value stands against the
/// floor that the contract enforces, whether the oracle answers, and whether the
/// vault is paused. It writes one row and sends the alerts of the vault.
/// The cycle runs it in each cycle, also when the keeper is off.
export async function takeRiskSnapshot(ctx: RiskContext, vault: string, log?: Log): Promise<RiskPicture> {
  const state = await readVaultState(ctx.reads, vault, ctx.baseAssetId);
  const risk = riskFromState(state, ctx.baseAssetId, ctx.cushionAlertPct);

  await ctx.db.riskSnapshot.create({
    data: {
      vault,
      nav: new Prisma.Decimal(risk.nav.toString()),
      sharePrice: risk.sharePrice,
      basePct: risk.basePct,
      floorPct: risk.floorPct,
      cushionPct: risk.cushionPct,
      valuePct: risk.valuePct,
      epochActive: risk.epoch.active,
      stopped: risk.stopped,
      oracleAgeSec: null,
      oracleOk: risk.oracleOk,
      paused: risk.paused,
      alerts: risk.alerts.map((a) => a.message),
    },
  });
  await ctx.notify(vault, risk.alerts, new Set(risk.evaluated), log);

  if (risk.alerts.length > 0) log?.warn(`[risk] ${vault}: ${risk.alerts.map((a) => a.message).join(" | ")}`);
  else {
    log?.info(
      `[risk] value ${(risk.valuePct * 100).toFixed(1)}% of start, floor ${(risk.floorPct * 100).toFixed(1)}%, ` +
        `base ${(risk.basePct * 100).toFixed(1)}% of NAV, oracle ok`
    );
  }
  return risk;
}
