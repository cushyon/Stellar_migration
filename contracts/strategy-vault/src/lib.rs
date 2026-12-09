#![no_std]

mod errors;
mod events;
mod fees;
mod floor;
mod oracle;
mod storage;
mod strategy;
mod vault;

#[cfg(test)]
mod test;

use errors::VaultError;
use floor::EpochState;
use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, String, Vec};
use stellar_contract_utils::pausable;
use storage::StrategyConfig;

// Re-export for tests
pub use errors::VaultError as VaultErr;

#[contract]
pub struct StrategyVaultContract;

/// Authorize an emergency pause/unpause caller: the dedicated guardian or the
/// admin. Caller `require_auth` is asserted by the entrypoint before this check.
/// The safe asset must be a token the vault may hold, or the floor cannot be
/// measured.
fn require_safe_asset_allowed(config: &StrategyConfig) -> Result<(), VaultError> {
    if config.allowed_tokens.contains(&config.safe_asset) {
        Ok(())
    } else {
        Err(VaultError::TokenNotAllowed)
    }
}

fn require_guardian_or_admin(e: &Env, caller: &Address) -> Result<(), VaultError> {
    if *caller == storage::get_guardian(e) || *caller == storage::get_admin(e) {
        Ok(())
    } else {
        Err(VaultError::UnauthorizedGuardian)
    }
}

/// A view returns a plain value, so its error leaves as a contract error.
fn value_or_panic<T>(e: &Env, result: Result<T, VaultError>) -> T {
    match result {
        Ok(value) => value,
        Err(err) => panic_with_error!(e, err),
    }
}

/// Collect the pending fees, then refuse a deposit during the stop. The fee step
/// runs first: a later `collect_fees` in the same transaction then has nothing
/// to charge, so it cannot move the share value under the floor and open
/// `redeem_in_kind` to the depositor.
fn prepare_deposit(e: &Env, nav: i128) -> Result<(), VaultError> {
    fees::collect_at(e, nav)?;
    if floor::is_stopped_at(e, nav)? {
        return Err(VaultError::StrategyStopped);
    }
    Ok(())
}

// ===========================================================================
// Public interface
// ===========================================================================

#[contractimpl]
impl StrategyVaultContract {
    // -----------------------------------------------------------------------
    // Initialization
    // -----------------------------------------------------------------------

    /// Set the roles and the config in the deployment transaction, so that no
    /// other address can configure the vault first. The host runs this once.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        e: Env,
        admin: Address,
        asset: Address,
        operator: Address,
        name: String,
        symbol: String,
        decimals: u32,
        config: StrategyConfig,
    ) -> Result<(), VaultError> {
        require_safe_asset_allowed(&config)?;

        storage::set_admin(&e, &admin);
        storage::set_asset(&e, &asset);
        storage::set_operator(&e, &operator);
        // Guardian (emergency pause authority) defaults to admin; admin can
        // delegate it to a dedicated guardian via `set_guardian`.
        storage::set_guardian(&e, &admin);
        // Fees: recipient defaults to admin; accrual starts now; the HWM is
        // seeded to the baseline share price so deposits aren't treated as profit.
        storage::set_fee_recipient(&e, &admin);
        storage::set_last_fee_time(&e, e.ledger().timestamp());
        storage::set_high_water_mark(&e, fees::baseline_share_price(config.decimals_offset)?);
        storage::set_name(&e, &name);
        storage::set_symbol(&e, &symbol);
        storage::set_decimals(&e, decimals);
        storage::set_config(&e, &config);
        storage::set_total_shares(&e, 0);

        storage::bump_instance(&e);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // SEP-41 Token Interface (vault shares)
    // -----------------------------------------------------------------------

    pub fn balance(e: Env, id: Address) -> i128 {
        storage::bump_instance(&e);
        storage::get_balance(&e, &id)
    }

    pub fn total_supply(e: Env) -> i128 {
        storage::bump_instance(&e);
        storage::get_total_shares(&e)
    }

    pub fn name(e: Env) -> String {
        storage::bump_instance(&e);
        storage::get_name(&e)
    }

    pub fn symbol(e: Env) -> String {
        storage::bump_instance(&e);
        storage::get_symbol(&e)
    }

    pub fn decimals(e: Env) -> u32 {
        storage::bump_instance(&e);
        storage::get_decimals(&e)
    }

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        from.require_auth();

        if amount < 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        let from_balance = storage::get_balance(&e, &from);
        if from_balance < amount {
            return Err(VaultError::InsufficientBalance);
        }

        storage::set_balance(&e, &from, from_balance - amount);
        let to_balance = storage::get_balance(&e, &to);
        storage::set_balance(&e, &to, to_balance + amount);

        events::transfer(&e, &from, &to, amount);
        Ok(())
    }

    pub fn approve(
        e: Env,
        from: Address,
        spender: Address,
        amount: i128,
        expiration_ledger: u32,
    ) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        from.require_auth();

        if amount < 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        storage::set_allowance(&e, &from, &spender, amount, expiration_ledger);
        events::approve(&e, &from, &spender, amount, expiration_ledger);
        Ok(())
    }

    pub fn allowance(e: Env, from: Address, spender: Address) -> i128 {
        storage::bump_instance(&e);
        storage::get_allowance(&e, &from, &spender).amount
    }

    pub fn transfer_from(
        e: Env,
        spender: Address,
        from: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        spender.require_auth();

        // A negative amount would reverse the transfer and debit `to`.
        if amount < 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        let allowance_data = storage::get_allowance(&e, &from, &spender);
        if allowance_data.amount < amount {
            return Err(VaultError::InsufficientAllowance);
        }

        let from_balance = storage::get_balance(&e, &from);
        if from_balance < amount {
            return Err(VaultError::InsufficientBalance);
        }

        storage::set_balance(&e, &from, from_balance - amount);
        let to_balance = storage::get_balance(&e, &to);
        storage::set_balance(&e, &to, to_balance + amount);

        storage::set_allowance(
            &e,
            &from,
            &spender,
            allowance_data.amount - amount,
            allowance_data.expiration_ledger,
        );

        events::transfer(&e, &from, &to, amount);
        Ok(())
    }

    pub fn burn(e: Env, from: Address, amount: i128) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        from.require_auth();
        vault::burn_shares(&e, &from, amount)?;
        events::burn(&e, &from, amount);
        Ok(())
    }

    pub fn burn_from(
        e: Env,
        spender: Address,
        from: Address,
        amount: i128,
    ) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        spender.require_auth();

        if amount < 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        let allowance_data = storage::get_allowance(&e, &from, &spender);
        if allowance_data.amount < amount {
            return Err(VaultError::InsufficientAllowance);
        }

        vault::burn_shares(&e, &from, amount)?;

        storage::set_allowance(
            &e,
            &from,
            &spender,
            allowance_data.amount - amount,
            allowance_data.expiration_ledger,
        );

        events::burn(&e, &from, amount);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // SEP-56 Vault Interface
    // -----------------------------------------------------------------------

    /// Returns the underlying asset address.
    pub fn asset(e: Env) -> Address {
        storage::bump_instance(&e);
        storage::get_asset(&e)
    }

    /// Returns total assets held by the vault (real token balance).
    pub fn total_assets(e: Env) -> i128 {
        storage::bump_instance(&e);
        value_or_panic(&e, vault::total_assets(&e))
    }

    /// Convert assets to shares (round down).
    pub fn convert_to_shares(e: Env, assets: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::assets_to_shares(&e, ta, ts, assets))
    }

    /// Convert shares to assets (round down).
    pub fn convert_to_assets(e: Env, shares: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares))
    }

    pub fn max_deposit(_e: Env, _receiver: Address) -> i128 {
        i128::MAX
    }

    pub fn max_mint(_e: Env, _receiver: Address) -> i128 {
        i128::MAX
    }

    pub fn max_withdraw(e: Env, owner: Address) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        let shares = storage::get_balance(&e, &owner);
        value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares))
    }

    pub fn max_redeem(e: Env, owner: Address) -> i128 {
        storage::bump_instance(&e);
        storage::get_balance(&e, &owner)
    }

    /// Preview how many shares a deposit of `assets` would yield (round down).
    pub fn preview_deposit(e: Env, assets: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::assets_to_shares(&e, ta, ts, assets))
    }

    /// Preview how many shares are needed to withdraw `assets` (round up).
    pub fn preview_withdraw(e: Env, assets: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::assets_to_shares_round_up(&e, ta, ts, assets))
    }

    /// Preview how many assets redeeming `shares` would yield (round down).
    pub fn preview_redeem(e: Env, shares: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares))
    }

    /// Preview how many assets are needed to mint `shares` (round up).
    pub fn preview_mint(e: Env, shares: i128) -> i128 {
        storage::bump_instance(&e);
        let ta = value_or_panic(&e, vault::total_assets(&e));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::shares_to_assets_round_up(&e, ta, ts, shares))
    }

    /// Deposit `assets` of the underlying token, mint shares to `receiver`.
    pub fn deposit(
        e: Env,
        from: Address,
        assets: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        pausable::when_not_paused(&e);
        from.require_auth();

        if assets <= 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        let ta = vault::total_assets(&e)?;
        prepare_deposit(&e, ta)?;
        let ts = storage::get_total_shares(&e);
        let shares = vault::assets_to_shares(&e, ta, ts, assets)?;

        if shares <= 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        vault::transfer_asset_in(&e, &from, assets);
        vault::mint_shares(&e, &receiver, shares)?;

        events::deposit(&e, &from, &receiver, assets, shares);
        Ok(shares)
    }

    /// Withdraw exactly `assets` of underlying token, burning shares from `owner`.
    /// Anyone can call this - User Exit Guarantee.
    pub fn withdraw(
        e: Env,
        owner: Address,
        assets: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        owner.require_auth();

        if assets <= 0 {
            return Err(VaultError::InvalidWithdrawAmount);
        }

        let ta = vault::total_assets(&e)?;
        let ts = storage::get_total_shares(&e);
        let shares_needed = vault::assets_to_shares_round_up(&e, ta, ts, assets)?;

        vault::burn_shares(&e, &owner, shares_needed)?;
        vault::transfer_asset_out(&e, &receiver, assets);

        events::withdraw(&e, &owner, &receiver, assets, shares_needed);
        Ok(shares_needed)
    }

    /// Redeem exactly `shares`, sending the corresponding assets to `receiver`.
    pub fn redeem(
        e: Env,
        owner: Address,
        shares: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        owner.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidRedeemAmount);
        }

        let ta = vault::total_assets(&e)?;
        let ts = storage::get_total_shares(&e);
        let assets = vault::shares_to_assets(&e, ta, ts, shares)?;

        if assets <= 0 {
            return Err(VaultError::InvalidRedeemAmount);
        }

        vault::burn_shares(&e, &owner, shares)?;
        vault::transfer_asset_out(&e, &receiver, assets);

        events::withdraw(&e, &owner, &receiver, assets, shares);
        Ok(assets)
    }

    /// Exit after the stop rule. The vault then holds mostly the safe asset, so
    /// `withdraw` and `redeem` cannot pay in the base asset. This pays `receiver`
    /// the part of each token that `shares` own, and returns the amounts. It
    /// stays open during a pause. Deposits are closed during the stop, so nobody
    /// can deposit and exit at once at a stale oracle price.
    pub fn redeem_in_kind(
        e: Env,
        owner: Address,
        shares: i128,
        receiver: Address,
    ) -> Result<Vec<(Address, i128)>, VaultError> {
        storage::bump_instance(&e);
        owner.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidRedeemAmount);
        }

        let ta = vault::total_assets(&e)?;
        if !floor::is_stopped_at(&e, ta)? {
            return Err(VaultError::StrategyNotStopped);
        }

        let ts = storage::get_total_shares(&e);
        let value = vault::shares_to_assets(&e, ta, ts, shares)?;
        let payout = vault::pay_in_kind(&e, &owner, shares, &receiver)?;

        events::withdraw(&e, &owner, &receiver, value, shares);
        Ok(payout)
    }

    /// Mint exactly `shares` to `receiver`, pulling the required assets from `from`.
    pub fn mint(
        e: Env,
        from: Address,
        shares: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        pausable::when_not_paused(&e);
        from.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidMintAmount);
        }

        let ta = vault::total_assets(&e)?;
        prepare_deposit(&e, ta)?;
        let ts = storage::get_total_shares(&e);
        let assets_needed = vault::shares_to_assets_round_up(&e, ta, ts, shares)?;

        if assets_needed <= 0 {
            return Err(VaultError::InvalidMintAmount);
        }

        vault::transfer_asset_in(&e, &from, assets_needed);
        vault::mint_shares(&e, &receiver, shares)?;

        events::deposit(&e, &from, &receiver, assets_needed, shares);
        Ok(assets_needed)
    }

    // -----------------------------------------------------------------------
    // Strategy execution
    // -----------------------------------------------------------------------

    /// Execute a strategy trade. `nonce` must equal the vault's current nonce
    /// (replay protection); `deadline` is a ledger timestamp past which the
    /// trade is rejected. Frozen signature - the offchain orchestrator builds
    /// transactions against it.
    #[allow(clippy::too_many_arguments)]
    pub fn execute_strategy(
        e: Env,
        operator: Address,
        router: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_amount_out: i128,
        nonce: u64,
        deadline: u64,
        path: Vec<Address>,
    ) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        pausable::when_not_paused(&e);
        strategy::execute(
            &e,
            operator,
            router,
            token_in,
            token_out,
            amount_in,
            min_amount_out,
            nonce,
            deadline,
            path,
        )
    }

    /// Current strategy nonce (next expected value for `execute_strategy`).
    pub fn get_nonce(e: Env) -> u64 {
        storage::bump_instance(&e);
        storage::get_nonce(&e)
    }

    // -----------------------------------------------------------------------
    // Emergency pause (OZ Pausable) + guardian role
    // -----------------------------------------------------------------------

    /// Guardian (or admin) halts deposits/mints/strategy. Withdraw, redeem, and
    /// redeem_in_kind stay callable - the User Exit Guarantee survives a pause.
    pub fn pause(e: Env, caller: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        caller.require_auth();
        require_guardian_or_admin(&e, &caller)?;
        pausable::pause(&e); // emits `paused`; reverts (#1000) if already paused
        Ok(())
    }

    /// Guardian (or admin) resumes normal operation.
    pub fn unpause(e: Env, caller: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        caller.require_auth();
        require_guardian_or_admin(&e, &caller)?;
        pausable::unpause(&e); // emits `unpaused`; reverts (#1001) if not paused
        Ok(())
    }

    pub fn paused(e: Env) -> bool {
        storage::bump_instance(&e);
        pausable::paused(&e)
    }

    /// Admin delegates the pause authority to a dedicated guardian address.
    pub fn set_guardian(e: Env, new_guardian: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        storage::set_guardian(&e, &new_guardian);
        Ok(())
    }

    pub fn get_guardian(e: Env) -> Address {
        storage::bump_instance(&e);
        storage::get_guardian(&e)
    }

    // -----------------------------------------------------------------------
    // Admin
    // -----------------------------------------------------------------------

    pub fn set_operator(e: Env, new_operator: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        storage::set_operator(&e, &new_operator);
        Ok(())
    }

    pub fn set_config(e: Env, config: StrategyConfig) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        require_safe_asset_allowed(&config)?;
        // The epoch floor is a share value in the safe asset. Changing that
        // asset while an epoch is live would compare values in two different
        // units, so it needs a new epoch first.
        if floor::get_epoch(&e).active && config.safe_asset != storage::get_config(&e).safe_asset {
            return Err(VaultError::EpochActive);
        }
        storage::set_config(&e, &config);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Value floor
    // -----------------------------------------------------------------------

    /// Start an epoch at the current share value: the floor becomes `floor_bps`
    /// of it. Admin only. Allowed before the first epoch and after the
    /// strategy has stopped, never while an epoch is live above its floor.
    pub fn start_epoch(e: Env) -> Result<EpochState, VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        floor::start(&e)
    }

    /// Epoch start value, high-water mark, floor (all share values in the safe
    /// asset, scaled by 10^14), and whether an epoch is active.
    pub fn get_epoch(e: Env) -> EpochState {
        storage::bump_instance(&e);
        floor::get_epoch(&e)
    }

    /// Live share value in the safe asset, scaled by 10^14.
    pub fn share_value_safe(e: Env) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        floor::share_value_in_safe(&e)
    }

    /// True once the share value is at or under the floor. From then on the
    /// strategy may only move into the safe asset, deposits are closed, and
    /// `redeem_in_kind` is open.
    pub fn strategy_stopped(e: Env) -> Result<bool, VaultError> {
        storage::bump_instance(&e);
        floor::is_stopped(&e)
    }

    pub fn set_admin(e: Env, new_admin: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        storage::set_admin(&e, &new_admin);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Query
    // -----------------------------------------------------------------------

    pub fn get_config(e: Env) -> StrategyConfig {
        storage::bump_instance(&e);
        storage::get_config(&e)
    }

    pub fn get_operator(e: Env) -> Address {
        storage::bump_instance(&e);
        storage::get_operator(&e)
    }

    pub fn get_admin(e: Env) -> Address {
        storage::bump_instance(&e);
        storage::get_admin(&e)
    }

    /// Oracle-validated price of `asset` (in base units) via Reflector.
    /// Reverts on a stale / deviating / unavailable price. Read-only view used
    /// by NAV, the frontend, and the indexer.
    pub fn safe_price(e: Env, asset: Address) -> Result<i128, VaultError> {
        storage::bump_instance(&e);
        oracle::get_safe_price(&e, &asset)
    }

    // -----------------------------------------------------------------------
    // Fees (management + performance)
    // -----------------------------------------------------------------------

    /// Accrue management + performance fees and mint the corresponding shares
    /// to the fee recipient. Permissionless. Returns `(mgmt_fee, perf_fee)` in
    /// base-asset units.
    pub fn collect_fees(e: Env) -> Result<(i128, i128), VaultError> {
        storage::bump_instance(&e);
        fees::collect(&e)
    }

    /// Admin sets the address that receives fee shares.
    pub fn set_fee_recipient(e: Env, new_recipient: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        storage::set_fee_recipient(&e, &new_recipient);
        Ok(())
    }

    pub fn get_fee_recipient(e: Env) -> Address {
        storage::bump_instance(&e);
        storage::get_fee_recipient(&e)
    }

    /// Current performance-fee high-water mark (scaled share price).
    pub fn get_high_water_mark(e: Env) -> i128 {
        storage::bump_instance(&e);
        storage::get_high_water_mark(&e)
    }
}
