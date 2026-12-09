//! Value floor: the protection the product promises, enforced onchain.
//!
//! The vault measures the value of one share in the **safe asset** (for the
//! product: XLM base, USDC safe). An epoch starts at a share value `initial`.
//! The floor is `floor_bps` of that value, and it ratchets: each time the share
//! value makes a new high that clears one more `lockin_bps` step above
//! `initial`, the floor rises by that step. The floor never comes down.
//!
//! A strategy trade must respect two rules after the swap:
//! - a trade that **adds risk** (its `token_out` is not the safe asset) needs the
//!   share value above the floor before the trade, and at or above it after;
//! - a trade that **removes risk** (`token_out` is the safe asset) passes the
//!   floor rule also under the floor and after the stop, so the vault can
//!   protect itself after a gap. It still needs a live epoch, a fresh price and
//!   the slippage checks.
//!
//! Once the share value is at or under the floor, the strategy has stopped: no
//! trade may add risk again. Deposits close, and `redeem_in_kind` pays pro rata. A call
//! that sees the stop on checked prices records it (the latch). The latch stays
//! when the value recovers. A new epoch clears it, after `restart_delay`. The
//! burn of the last share ends the epoch and clears it too. `withdraw` and
//! `redeem` are never touched by this module.
//!
//! Values are scaled by `PRICE_SCALE`. The config refuses a token whose decimals
//! differ from those of the base asset (config_bounds.rs). PARAM: `floor_bps`
//! and `lockin_bps` are risk parameters, set per deployment.

use soroban_sdk::{contracttype, Env};

use crate::errors::VaultError;
use crate::oracle::{Prices, Use, PRICE_SCALE};
use crate::{events, fees, storage, vault};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochState {
    /// Share value in safe units at the start of the epoch, scaled.
    pub initial: i128,
    /// Highest share value seen in this epoch, scaled.
    pub hwm: i128,
    /// Protected share value, scaled. It never decreases inside an epoch.
    pub floor: i128,
    /// False before the admin starts the first epoch, and after the last
    /// share is burned.
    pub active: bool,
    /// Ledger time of the recorded stop, or 0 when the epoch is not stopped.
    pub stopped_at: u64,
}

/// The values that the keeper needs to size a trade into the safe asset. The
/// prices follow the rule of such a trade: a price with no reference, or
/// outside its limit, still gives an answer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeRiskState {
    /// NAV in base units.
    pub nav: i128,
    /// Share value in the safe asset, scaled.
    pub share_value: i128,
    /// Floor of the epoch, scaled. 0 with no epoch.
    pub floor: i128,
    /// True when the stop is recorded, or when the share value is at or under
    /// the floor of a live epoch.
    pub stopped: bool,
    /// Ledger time of the recorded stop, or 0.
    pub stopped_at: u64,
    /// Price of one safe-asset unit in base units, scaled.
    pub safe_price: i128,
    /// True when each price of this answer is inside the limit of its
    /// reference. Only then can a call write the epoch.
    pub checked: bool,
}

/// Share value in safe-asset units, scaled by `PRICE_SCALE`, from a NAV in base
/// units. With no shares, the value is the baseline that a first deposit gives.
pub fn share_value_from_nav(
    e: &Env,
    prices: &mut Prices,
    nav_base: i128,
) -> Result<i128, VaultError> {
    let cfg = storage::get_config(e);
    let price_safe = prices.price(e, &cfg.safe_asset)?;
    if price_safe <= 0 {
        return Err(VaultError::PriceUnavailable);
    }
    let supply = storage::get_total_shares(e);
    let value_base_scaled = if supply <= 0 {
        fees::baseline_share_price(cfg.decimals_offset)?
    } else {
        nav_base.checked_mul(PRICE_SCALE).ok_or(VaultError::MathOverflow)? / supply
    };
    // base -> safe: one base unit is worth PRICE_SCALE / price_safe safe units.
    value_base_scaled
        .checked_mul(PRICE_SCALE)
        .ok_or(VaultError::MathOverflow)
        .map(|v| v / price_safe)
}

/// Live share value in safe units (reads balances and oracle prices).
pub fn share_value_in_safe(e: &Env, prices: &mut Prices) -> Result<i128, VaultError> {
    let supply = storage::get_total_shares(e);
    let nav = if supply > 0 {
        vault::total_assets(e, prices)?
    } else {
        0
    };
    share_value_from_nav(e, prices, nav)
}

pub fn get_epoch(e: &Env) -> EpochState {
    EpochState {
        initial: storage::get_epoch_initial(e),
        hwm: storage::get_epoch_hwm(e),
        floor: storage::get_epoch_floor(e),
        active: storage::get_epoch_active(e),
        stopped_at: storage::get_epoch_stopped_at(e),
    }
}

/// Start an epoch at the current share value. Allowed before the first epoch,
/// and `restart_delay` after a recorded stop. Refused while an epoch is live,
/// also under its floor, so an admin cannot lower a live floor before anyone
/// can see the stop. The pending fees are collected first.
pub fn start(e: &Env) -> Result<EpochState, VaultError> {
    let cfg = storage::get_config(e);
    let current = get_epoch(e);
    if current.active && current.stopped_at == 0 {
        return Err(VaultError::EpochActive);
    }
    if current.stopped_at > 0 {
        let open_at = current
            .stopped_at
            .checked_add(cfg.restart_delay)
            .ok_or(VaultError::MathOverflow)?;
        if e.ledger().timestamp() < open_at {
            return Err(VaultError::RestartTooEarly);
        }
    }
    if storage::get_total_shares(e) <= 0 {
        return Err(VaultError::NoShares);
    }
    let mut prices = Prices::new(e, Use::Strict);
    let nav = vault::total_assets(e, &mut prices)?;
    fees::collect_at(e, nav)?;
    let value = share_value_from_nav(e, &mut prices, nav)?;
    if value <= 0 {
        return Err(VaultError::PriceUnavailable);
    }
    let floor = value
        .checked_mul(cfg.floor_bps as i128)
        .ok_or(VaultError::MathOverflow)?
        / 10_000;
    storage::set_epoch(e, value, value, floor, true, 0);
    let state = get_epoch(e);
    events::epoch(e, "start", value, &state, 0);
    Ok(state)
}

/// End the epoch when the last share is burned. With no share there is no
/// share value to protect. The `end` event carries the last epoch values and
/// a value of 0.
pub fn end(e: &Env) {
    let st = get_epoch(e);
    if !st.active {
        return;
    }
    events::epoch(e, "end", 0, &st, st.stopped_at);
    storage::set_epoch(e, 0, 0, 0, false, 0);
}

/// Raise the high-water mark and the floor when `value` is a new high. The floor
/// moves in whole `lockin_bps` steps and never goes down. Returns the floor.
/// `check_trade` does not call it after the stop is recorded.
pub fn ratchet(e: &Env, value: i128) -> Result<i128, VaultError> {
    let mut st = get_epoch(e);
    if !st.active || value <= st.hwm {
        return Ok(st.floor);
    }
    st.hwm = value;
    let cfg = storage::get_config(e);
    if cfg.lockin_bps > 0 && st.initial > 0 {
        let step = st
            .initial
            .checked_mul(cfg.lockin_bps as i128)
            .ok_or(VaultError::MathOverflow)?
            / 10_000;
        if step > 0 {
            let steps = (st.hwm - st.initial) / step;
            let bps = (cfg.floor_bps as i128)
                .checked_add(steps.checked_mul(cfg.lockin_bps as i128).ok_or(VaultError::MathOverflow)?)
                .ok_or(VaultError::MathOverflow)?;
            let new_floor = st.initial.checked_mul(bps).ok_or(VaultError::MathOverflow)? / 10_000;
            if new_floor > st.floor {
                st.floor = new_floor;
            }
        }
    }
    storage::set_epoch(e, st.initial, st.hwm, st.floor, true, st.stopped_at);
    Ok(st.floor)
}

/// True when the stop is recorded.
pub fn is_latched(e: &Env) -> bool {
    storage::get_epoch_stopped_at(e) > 0
}

/// True when the share value `value` of a live epoch is at or under the floor.
/// A call that reads `value` on checked prices then records the stop and emits
/// `epoch` with kind `stop`. With other prices it writes nothing. The caller
/// checks for a recorded stop first.
pub fn observe(e: &Env, value: i128, checked: bool) -> Result<bool, VaultError> {
    let mut st = get_epoch(e);
    if !st.active || value > st.floor {
        return Ok(false);
    }
    if checked {
        st.stopped_at = e.ledger().timestamp();
        storage::set_epoch(e, st.initial, st.hwm, st.floor, true, st.stopped_at);
        events::epoch(e, "stop", value, &st, st.stopped_at);
    }
    Ok(true)
}

/// `observe` for the share value of a NAV that the caller has already read.
pub fn observe_nav(e: &Env, prices: &mut Prices, nav_base: i128) -> Result<bool, VaultError> {
    if is_latched(e) {
        return Ok(true);
    }
    if !get_epoch(e).active {
        return Ok(false);
    }
    let value = share_value_from_nav(e, prices, nav_base)?;
    observe(e, value, prices.all_checked())
}

/// True when the strategy has stopped. A view: it writes nothing.
pub fn is_stopped(e: &Env, prices: &mut Prices) -> Result<bool, VaultError> {
    let st = get_epoch(e);
    if st.stopped_at > 0 {
        return Ok(true);
    }
    if !st.active {
        return Ok(false);
    }
    Ok(share_value_in_safe(e, prices)? <= st.floor)
}

/// `is_stopped` for a NAV that the caller has already read.
pub fn is_stopped_at_nav(e: &Env, prices: &mut Prices, nav_base: i128) -> Result<bool, VaultError> {
    let st = get_epoch(e);
    if st.stopped_at > 0 {
        return Ok(true);
    }
    if !st.active {
        return Ok(false);
    }
    Ok(share_value_from_nav(e, prices, nav_base)? <= st.floor)
}

/// Record the stop for anyone, on checked prices. Returns the stored time when
/// the stop is already recorded.
pub fn record_stop(e: &Env) -> Result<u64, VaultError> {
    let st = get_epoch(e);
    if st.stopped_at > 0 {
        return Ok(st.stopped_at);
    }
    if !st.active {
        return Err(VaultError::EpochNotStarted);
    }
    let value = share_value_in_safe(e, &mut Prices::new(e, Use::Strict))?;
    if !observe(e, value, true)? {
        return Err(VaultError::StrategyNotStopped);
    }
    Ok(storage::get_epoch_stopped_at(e))
}

/// The answer of the `de_risk_state` view.
pub fn de_risk_state(e: &Env) -> Result<DeRiskState, VaultError> {
    let mut prices = Prices::new(e, Use::DeRisk);
    let cfg = storage::get_config(e);
    let nav = vault::total_assets(e, &mut prices)?;
    let share_value = share_value_from_nav(e, &mut prices, nav)?;
    let safe_price = prices.price(e, &cfg.safe_asset)?;
    let st = get_epoch(e);
    let stopped = st.stopped_at > 0 || (st.active && share_value <= st.floor);
    Ok(DeRiskState {
        nav,
        share_value,
        floor: st.floor,
        stopped,
        stopped_at: st.stopped_at,
        safe_price,
        checked: prices.all_checked(),
    })
}

/// Gate for one strategy trade, evaluated after the swap. `checked` is false
/// when a price of the trade has no reference or is outside its limit. After
/// the stop is recorded, a trade that adds risk gives `StrategyStopped`, also
/// when the caller has not refused it before.
pub fn check_trade(
    e: &Env,
    adds_risk: bool,
    checked: bool,
    value_before: i128,
    value_after: i128,
) -> Result<(), VaultError> {
    let st = get_epoch(e);
    if !st.active {
        return Err(VaultError::EpochNotStarted);
    }
    if st.stopped_at > 0 && adds_risk {
        return Err(VaultError::StrategyStopped);
    }
    // Only a trade into the safe asset can pass with such a price, or after
    // the stop. It then leaves the epoch as it is.
    if st.stopped_at > 0 || (!adds_risk && !checked) {
        return Ok(());
    }
    // A new high reached before this trade lifts the floor first.
    let floor = ratchet(e, value_before)?;
    if adds_risk {
        if value_before <= floor {
            return Err(VaultError::StrategyStopped);
        }
        if value_after < floor {
            return Err(VaultError::FloorBreached);
        }
    } else if observe(e, value_before.min(value_after), true)? {
        return Ok(());
    }
    ratchet(e, value_after)?;
    Ok(())
}
