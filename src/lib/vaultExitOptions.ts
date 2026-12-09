import type { OwnerPositionRead, VaultStateRead } from "@/services/vaultReads";

const ZERO = BigInt(0);

export interface ExitOptions {
  /** The shares of the wallet. Null when the read did not answer. */
  shares: bigint | null;
  /** `preview_redeem` of all the shares, in the base asset. */
  value: bigint | null;
  /** The base asset that the vault holds. */
  vaultHeld: bigint | null;
  /** The base asset that the wallet can withdraw now: the smaller of `max_withdraw` and the vault balance. */
  available: bigint | null;
  /** True when the vault holds enough of the base asset to pay all the shares with `redeem`. */
  redeemAll: boolean;
  /** True when the value of the position is above the base asset that the vault holds. */
  shortOfBase: boolean;
  /** True when the stop is recorded, or when `strategy_stopped()` answers true. */
  stopped: boolean;
  /** True when the app asks the vault what an exit in kind pays (a simulation decides if it works). */
  inKindWanted: boolean;
}

/** True when the stop is recorded (v4 `stopped_at`), or when `strategy_stopped()` answers true. */
export function isStopped(state: Pick<VaultStateRead, "strategyStopped" | "epoch">): boolean {
  const recorded = state.epoch.ok && state.epoch.value.stoppedAt != null && state.epoch.value.stoppedAt > ZERO;
  const live = state.strategyStopped.ok && state.strategyStopped.value;
  return recorded || live;
}

/**
 * The ways out for one wallet, from the onchain reads. On v3 `max_redeem` is all the shares, so the
 * value is also compared with the vault balance. On v4 `max_redeem` already has this limit.
 */
export function exitOptions(position: OwnerPositionRead | null, state: VaultStateRead | null): ExitOptions {
  const shares = position?.shares.ok ? position.shares.value : null;
  const value = position?.value.ok ? position.value.value : null;
  const vaultHeld = state?.assetHeld.ok ? state.assetHeld.value : null;
  const maxWithdraw = position?.maxWithdraw.ok ? position.maxWithdraw.value : null;
  const maxRedeem = position?.maxRedeem.ok ? position.maxRedeem.value : null;
  const available =
    maxWithdraw != null && vaultHeld != null ? (maxWithdraw < vaultHeld ? maxWithdraw : vaultHeld) : null;
  const stopped = state ? isStopped(state) : false;

  const holds = shares != null && shares > ZERO;
  let redeemAll = false;
  let shortOfBase = false;
  if (shares != null && holds && value != null && vaultHeld != null) {
    redeemAll = value > ZERO && value <= vaultHeld && maxRedeem != null && maxRedeem >= shares;
    shortOfBase = value > vaultHeld;
  }
  return {
    shares,
    value,
    vaultHeld,
    available,
    redeemAll,
    shortOfBase,
    stopped,
    inKindWanted: holds && (shortOfBase || stopped),
  };
}
