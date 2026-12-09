use soroban_sdk::{token, Address, Env, Vec};

use crate::errors::VaultError;
use crate::oracle::{Prices, PRICE_SCALE};
use crate::{floor, storage};

/// Virtual offset for the SHARE-SUPPLY term: `10^decimals_offset` (from
/// config). The ASSET term uses a constant `+1`. Together (per OZ ERC-4626)
/// this resists first-depositor inflation/donation attacks; a larger
/// `decimals_offset` gives the victim more share precision so their deposit
/// cannot round to zero after a donation. `decimals_offset` is a deliberate
/// security parameter - see `StrategyConfig`. PARAM: risk parameter, set per deployment.
fn supply_offset(e: &Env) -> Result<i128, VaultError> {
    let offset = storage::get_config(e).decimals_offset;
    10_i128.checked_pow(offset).ok_or(VaultError::MathOverflow)
}

/// The share supply and the assets, each with its virtual offset.
fn adjusted(e: &Env, total_assets: i128, total_supply: i128) -> Result<(i128, i128), VaultError> {
    let supply = total_supply
        .checked_add(supply_offset(e)?)
        .ok_or(VaultError::MathOverflow)?;
    let assets = total_assets
        .checked_add(1)
        .ok_or(VaultError::MathOverflow)?;
    Ok((supply, assets))
}

/// `(numerator + denominator - 1) / denominator`: the division rounds up.
pub fn div_round_up(numerator: i128, denominator: i128) -> Result<i128, VaultError> {
    let rounded = numerator
        .checked_add(denominator - 1)
        .ok_or(VaultError::MathOverflow)?;
    Ok(rounded / denominator)
}

// ---------------------------------------------------------------------------
// Share math - all functions funnel through the virtual offset.
// `total_assets` is the multi-asset NAV (base + oracle-valued risky legs),
// so share price reflects the whole portfolio.
// ---------------------------------------------------------------------------

/// Convert assets → shares, rounding DOWN (used for deposit).
pub fn assets_to_shares(
    e: &Env,
    total_assets: i128,
    total_supply: i128,
    assets: i128,
) -> Result<i128, VaultError> {
    let (adjusted_supply, adjusted_assets) = adjusted(e, total_assets, total_supply)?;
    // shares = assets * adjusted_supply / adjusted_assets  (round down)
    let numerator = assets
        .checked_mul(adjusted_supply)
        .ok_or(VaultError::MathOverflow)?;
    Ok(numerator / adjusted_assets)
}

/// Convert shares → assets, rounding DOWN (used for redeem).
pub fn shares_to_assets(
    e: &Env,
    total_assets: i128,
    total_supply: i128,
    shares: i128,
) -> Result<i128, VaultError> {
    let (adjusted_supply, adjusted_assets) = adjusted(e, total_assets, total_supply)?;
    // assets = shares * adjusted_assets / adjusted_supply  (round down)
    let numerator = shares
        .checked_mul(adjusted_assets)
        .ok_or(VaultError::MathOverflow)?;
    Ok(numerator / adjusted_supply)
}

/// Convert assets → shares, rounding UP (used for withdraw - user burns more shares).
pub fn assets_to_shares_round_up(
    e: &Env,
    total_assets: i128,
    total_supply: i128,
    assets: i128,
) -> Result<i128, VaultError> {
    let (adjusted_supply, adjusted_assets) = adjusted(e, total_assets, total_supply)?;
    // ceil(assets * adjusted_supply / adjusted_assets)
    let numerator = assets
        .checked_mul(adjusted_supply)
        .ok_or(VaultError::MathOverflow)?;
    div_round_up(numerator, adjusted_assets)
}

/// Convert shares → assets, rounding UP (used for mint - user pays more assets).
pub fn shares_to_assets_round_up(
    e: &Env,
    total_assets: i128,
    total_supply: i128,
    shares: i128,
) -> Result<i128, VaultError> {
    let (adjusted_supply, adjusted_assets) = adjusted(e, total_assets, total_supply)?;
    // ceil(shares * adjusted_assets / adjusted_supply)
    let numerator = shares
        .checked_mul(adjusted_assets)
        .ok_or(VaultError::MathOverflow)?;
    div_round_up(numerator, adjusted_supply)
}

// ---------------------------------------------------------------------------
// Real total assets - reads actual token balance (User Exit Guarantee)
// ---------------------------------------------------------------------------

/// Multi-asset NAV in base units: `base_balance + Σ(risky_balanceᵢ × priceᵢ)`,
/// where each non-base allowlisted token the vault holds is valued via the
/// oracle. This is the single chokepoint every conversion/preview funnels
/// through, so share price reflects the whole portfolio (Decision 1).
///
/// It is a *live* read of real balances + oracle prices - never a stored
/// bookkeeping number - which keeps the exit guarantee honest: when the vault
/// holds only base (the keeper-maintained buffer / de-risked state), this needs
/// no oracle and `withdraw`/`redeem` always price correctly. When the vault
/// holds risky legs and the oracle is unavailable/stale/deviating, NAV cannot
/// be computed and the call reverts - a documented limitation (Decision 7 /
/// architecture caveat: no continuous guarantee under keeper downtime or
/// market gaps). `prices` carries the use of the call and keeps each price.
pub fn total_assets(e: &Env, prices: &mut Prices) -> Result<i128, VaultError> {
    let base = storage::get_asset(e);
    let contract = e.current_contract_address();
    let mut nav = token::Client::new(e, &base).balance(&contract);

    let cfg = storage::get_config(e);
    for token_addr in cfg.allowed_tokens.iter() {
        if token_addr == base {
            continue;
        }
        let bal = token::Client::new(e, &token_addr).balance(&contract);
        if bal > 0 {
            let price = prices.price(e, &token_addr)?;
            let value = bal.checked_mul(price).ok_or(VaultError::MathOverflow)? / PRICE_SCALE;
            nav = nav.checked_add(value).ok_or(VaultError::MathOverflow)?;
        }
    }
    Ok(nav)
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

pub fn mint_shares(e: &Env, to: &Address, amount: i128) -> Result<(), VaultError> {
    if amount <= 0 {
        return Err(VaultError::InvalidDepositAmount);
    }
    let balance = storage::get_balance(e, to);
    storage::set_balance(e, to, balance + amount);
    let total = storage::get_total_shares(e);
    storage::set_total_shares(e, total + amount);
    Ok(())
}

pub fn burn_shares(e: &Env, from: &Address, amount: i128) -> Result<(), VaultError> {
    if amount <= 0 {
        return Err(VaultError::InvalidWithdrawAmount);
    }
    let balance = storage::get_balance(e, from);
    if balance < amount {
        return Err(VaultError::InsufficientShares);
    }
    storage::set_balance(e, from, balance - amount);
    let total = storage::get_total_shares(e) - amount;
    storage::set_total_shares(e, total);
    if total == 0 {
        floor::end(e);
    }
    Ok(())
}

/// Burn `shares` and pay `receiver` their part of each token that the vault
/// holds. Each amount rounds down, so the remaining holders keep the dust. This
/// needs no swap and no base liquidity.
pub fn pay_in_kind(
    e: &Env,
    owner: &Address,
    shares: i128,
    receiver: &Address,
) -> Result<Vec<(Address, i128)>, VaultError> {
    let contract = e.current_contract_address();
    let supply = storage::get_total_shares(e)
        .checked_add(supply_offset(e)?)
        .ok_or(VaultError::MathOverflow)?;

    let mut tokens = Vec::from_array(e, [storage::get_asset(e)]);
    for token_addr in storage::get_config(e).allowed_tokens.iter() {
        if !tokens.contains(&token_addr) {
            tokens.push_back(token_addr);
        }
    }

    let mut payout: Vec<(Address, i128)> = Vec::new(e);
    for token_addr in tokens.iter() {
        let balance = token::Client::new(e, &token_addr).balance(&contract);
        let amount = balance.checked_mul(shares).ok_or(VaultError::MathOverflow)? / supply;
        if amount > 0 {
            payout.push_back((token_addr, amount));
        }
    }
    // Refuse a burn that pays nothing.
    if payout.is_empty() {
        return Err(VaultError::InvalidRedeemAmount);
    }

    burn_shares(e, owner, shares)?;
    for (token_addr, amount) in payout.iter() {
        token::Client::new(e, &token_addr).transfer(&contract, receiver, &amount);
    }
    Ok(payout)
}

/// Burn `shares` worth `value` base units, and pay `receiver` in the base asset
/// first. The part of `value` over the base balance comes as one fraction of
/// each other allowed token. A fresh deposit adds its own base, so a deposit
/// and this exit in one transaction return only base: no swap at the oracle
/// price.
///
/// The fraction divides by the value of the other tokens rounded up, and each
/// amount rounds down. So the payout is never worth more than `value` at the
/// prices of the call, and the remaining holders keep the dust.
pub fn pay_base_first(
    e: &Env,
    prices: &mut Prices,
    owner: &Address,
    shares: i128,
    receiver: &Address,
    value: i128,
) -> Result<Vec<(Address, i128)>, VaultError> {
    let contract = e.current_contract_address();
    let base = storage::get_asset(e);
    let base_out = value.min(base_balance(e));
    let rest = value - base_out;

    let mut payout: Vec<(Address, i128)> = Vec::new(e);
    if base_out > 0 {
        payout.push_back((base.clone(), base_out));
    }
    if rest > 0 {
        let mut held: Vec<(Address, i128)> = Vec::new(e);
        let mut others: i128 = 0;
        for token_addr in storage::get_config(e).allowed_tokens.iter() {
            if token_addr == base {
                continue;
            }
            let balance = token::Client::new(e, &token_addr).balance(&contract);
            if balance > 0 {
                let scaled = balance
                    .checked_mul(prices.price(e, &token_addr)?)
                    .ok_or(VaultError::MathOverflow)?;
                others = others
                    .checked_add(div_round_up(scaled, PRICE_SCALE)?)
                    .ok_or(VaultError::MathOverflow)?;
                held.push_back((token_addr, balance));
            }
        }
        for (token_addr, balance) in held.iter() {
            let amount = balance.checked_mul(rest).ok_or(VaultError::MathOverflow)? / others;
            if amount > 0 {
                payout.push_back((token_addr, amount));
            }
        }
    }
    // Refuse a burn that pays nothing.
    if payout.is_empty() {
        return Err(VaultError::InvalidRedeemAmount);
    }

    burn_shares(e, owner, shares)?;
    for (token_addr, amount) in payout.iter() {
        token::Client::new(e, &token_addr).transfer(&contract, receiver, &amount);
    }
    Ok(payout)
}

/// Base asset balance of the vault.
pub fn base_balance(e: &Env) -> i128 {
    let contract = e.current_contract_address();
    token::Client::new(e, &storage::get_asset(e)).balance(&contract)
}

pub fn transfer_asset_in(e: &Env, from: &Address, amount: i128) {
    let asset = storage::get_asset(e);
    let contract = e.current_contract_address();
    token::Client::new(e, &asset).transfer(from, &contract, &amount);
}

pub fn transfer_asset_out(e: &Env, to: &Address, amount: i128) {
    let asset = storage::get_asset(e);
    let contract = e.current_contract_address();
    token::Client::new(e, &asset).transfer(&contract, to, &amount);
}
