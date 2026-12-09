use soroban_sdk::{token, Address, Env};

use crate::errors::VaultError;
use crate::floor;
use crate::storage::{self, StrategyConfig};

pub const MAX_COOLDOWN_SECS: u64 = 86_400; // PARAM: risk parameter, set per deployment
pub const MAX_ALLOWED_TOKENS: u32 = 4; // PARAM: risk parameter, set per deployment
pub const MAX_ALLOWED_ROUTERS: u32 = 4; // PARAM: risk parameter, set per deployment
pub const MAX_SLIPPAGE_CAP_BPS: u32 = 500; // PARAM: risk parameter, set per deployment
pub const MAX_FLOOR_BPS: u32 = 9_500; // PARAM: risk parameter, set per deployment
pub const MIN_DEVIATION_BPS: u32 = 100; // PARAM: risk parameter, set per deployment
pub const MAX_DEVIATION_BPS: u32 = 2_000; // PARAM: risk parameter, set per deployment
pub const MIN_STALENESS_SECS: u64 = 400; // PARAM: risk parameter, set per deployment
pub const MAX_STALENESS_SECS: u64 = 3_600; // PARAM: risk parameter, set per deployment
pub const MAX_DECIMALS_OFFSET: u32 = 6; // PARAM: risk parameter, set per deployment
pub const MAX_MGMT_FEE_BPS: u32 = 500; // PARAM: risk parameter, set per deployment
pub const MAX_PERF_FEE_BPS: u32 = 3_000; // PARAM: risk parameter, set per deployment
pub const MAX_ENTRY_FEE_BPS: u32 = 100; // PARAM: risk parameter, set per deployment
pub const MAX_RESTART_DELAY_SECS: u64 = 2_592_000; // PARAM: risk parameter, set per deployment

/// Refuse a config that the vault must not hold. `old` is the stored config, or
/// `None` at construction. The base asset must be in storage before this call.
pub fn validate(
    e: &Env,
    new: &StrategyConfig,
    old: Option<&StrategyConfig>,
) -> Result<(), VaultError> {
    let in_limits = new.max_trade_size > 0
        && new.cooldown_period <= MAX_COOLDOWN_SECS
        && (1..=MAX_ALLOWED_TOKENS).contains(&new.allowed_tokens.len())
        && new.allowed_routers.len() <= MAX_ALLOWED_ROUTERS
        && new.max_slippage_bps <= MAX_SLIPPAGE_CAP_BPS
        && (1..=MAX_FLOOR_BPS).contains(&new.floor_bps)
        && (MIN_DEVIATION_BPS..=MAX_DEVIATION_BPS).contains(&new.deviation_bps)
        && (MIN_STALENESS_SECS..=MAX_STALENESS_SECS).contains(&new.staleness)
        && new.decimals_offset <= MAX_DECIMALS_OFFSET
        && new.mgmt_fee_bps <= MAX_MGMT_FEE_BPS
        && new.perf_fee_bps <= MAX_PERF_FEE_BPS
        && new.entry_fee_bps <= MAX_ENTRY_FEE_BPS
        && new.restart_delay <= MAX_RESTART_DELAY_SECS;
    if !in_limits {
        return Err(VaultError::InvalidConfig);
    }
    require_tokens(e, new, old)?;
    // The safe asset must be a token the vault may hold, or the floor cannot be
    // measured.
    if !new.allowed_tokens.contains(&new.safe_asset) {
        return Err(VaultError::TokenNotAllowed);
    }
    match old {
        Some(old) => require_change(e, new, old),
        None => Ok(()),
    }
}

/// The base is in the list: each trade needs its two tokens there. Each allowed
/// token is in the list one time and has a price symbol. A token that enters
/// the list has the decimals of the base: the NAV adds the token amounts with
/// no unit change.
fn require_tokens(
    e: &Env,
    new: &StrategyConfig,
    old: Option<&StrategyConfig>,
) -> Result<(), VaultError> {
    let base = storage::get_asset(e);
    if !new.allowed_tokens.contains(&base) {
        return Err(VaultError::InvalidConfig);
    }
    let mut base_decimals = None;
    for (i, token_addr) in new.allowed_tokens.iter().enumerate() {
        let first = new.allowed_tokens.first_index_of(&token_addr) == Some(i as u32);
        let priced = new.asset_symbols.contains_key(token_addr.clone());
        if !first || !priced {
            return Err(VaultError::InvalidConfig);
        }
        // A token that stays is not read again. Its contract can start to
        // fail, and that must not block each later config.
        if old.is_some_and(|old| old.allowed_tokens.contains(&token_addr)) {
            continue;
        }
        let reference = match base_decimals {
            Some(reference) => reference,
            None => decimals(e, &base)?,
        };
        base_decimals = Some(reference);
        if decimals(e, &token_addr)? != reference {
            return Err(VaultError::InvalidConfig);
        }
    }
    Ok(())
}

fn decimals(e: &Env, token_addr: &Address) -> Result<u32, VaultError> {
    match token::Client::new(e, token_addr).try_decimals() {
        Ok(Ok(decimals)) => Ok(decimals),
        _ => Err(VaultError::InvalidConfig),
    }
}

/// Rules for a change of the stored config.
fn require_change(e: &Env, new: &StrategyConfig, old: &StrategyConfig) -> Result<(), VaultError> {
    // The offset sets the unit of each stored share value. The restart delay
    // binds the admin after a stop. Both are fixed at construction.
    if new.decimals_offset != old.decimals_offset || new.restart_delay != old.restart_delay {
        return Err(VaultError::ImmutableConfig);
    }
    // The epoch floor is a share value in the safe asset. Changing that
    // asset while an epoch is live would compare values in two different
    // units, so it needs a new epoch first.
    if floor::get_epoch(e).active && new.safe_asset != old.safe_asset {
        return Err(VaultError::EpochActive);
    }
    // A token that leaves the list also leaves the NAV, so the vault must hold
    // none of it. A token whose balance call fails can leave: that call also
    // stops the NAV, and the removal is the repair.
    let vault = e.current_contract_address();
    for token_addr in old.allowed_tokens.iter() {
        if new.allowed_tokens.contains(&token_addr) {
            continue;
        }
        let balance = token::Client::new(e, &token_addr).try_balance(&vault);
        if matches!(balance, Ok(Ok(amount)) if amount > 0) {
            return Err(VaultError::TokenStillHeld);
        }
    }
    Ok(())
}
