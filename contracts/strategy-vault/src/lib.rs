#![no_std]

mod config_bounds;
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
use floor::{DeRiskState, EpochState};
use oracle::{Prices, Use};
use soroban_sdk::{
    contract, contractimpl, contractmeta, panic_with_error, token, Address, BytesN,
    ContractExecutable, Env, String, Vec,
};
use stellar_contract_utils::pausable;
use storage::StrategyConfig;

// Re-export for tests
pub use errors::VaultError as VaultErr;

// The crate version in the Wasm metadata, under the SEP-49 key `binver`.
contractmeta!(key = "binver", val = env!("CARGO_PKG_VERSION"));

#[contract]
pub struct StrategyVaultContract;

/// Authorize an emergency pause/unpause caller: the dedicated guardian or the
/// admin. Caller `require_auth` is asserted by the entrypoint before this check.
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

/// NAV for a call that reads its prices under one use.
fn nav(e: &Env, policy: Use) -> Result<i128, VaultError> {
    vault::total_assets(e, &mut Prices::new(e, policy))
}

/// Collect the pending fees, then refuse a deposit during the stop. The fee step
/// runs first: a later `collect_fees` in the same transaction then has nothing
/// to charge, so it cannot move the share value under the floor and open the
/// pro rata `redeem_in_kind` to the depositor. The refusal reverts, so it stores
/// no stop.
fn prepare_deposit(e: &Env, prices: &mut Prices, nav: i128) -> Result<(), VaultError> {
    fees::collect_at(e, nav)?;
    if floor::observe_nav(e, prices, nav)? {
        return Err(VaultError::StrategyStopped);
    }
    Ok(())
}

/// Refuse a deposit of `assets` that puts the total assets over the cap.
/// Returns the total assets after the deposit.
fn require_room(e: &Env, nav: i128, assets: i128) -> Result<i128, VaultError> {
    let after = nav.checked_add(assets).ok_or(VaultError::MathOverflow)?;
    if after > storage::get_deposit_cap(e) {
        return Err(VaultError::DepositCapExceeded);
    }
    Ok(after)
}

/// Shares for a deposit of `assets`, after the entry fee (round down).
fn shares_for_deposit(e: &Env, nav: i128, supply: i128, assets: i128) -> Result<i128, VaultError> {
    let net = assets
        .checked_sub(fees::entry_fee(e, assets)?)
        .ok_or(VaultError::MathOverflow)?;
    vault::assets_to_shares(e, nav, supply, net)
}

/// Assets that a mint of `shares` needs, with the entry fee (round up).
fn assets_for_mint(e: &Env, nav: i128, supply: i128, shares: i128) -> Result<i128, VaultError> {
    let net = vault::shares_to_assets_round_up(e, nav, supply, shares)?;
    fees::gross_for_net(e, net)
}

/// The base units that a deposit can bring now, and the NAV. The room is 0
/// during a pause, after the stop, at or under the floor, and when the cap is
/// full. It reads the prices as `deposit` does and writes nothing.
fn deposit_room(e: &Env) -> Result<(i128, i128), VaultError> {
    if pausable::paused(e) {
        return Ok((0, 0));
    }
    let mut prices = Prices::new(e, Use::Strict);
    let nav = vault::total_assets(e, &mut prices)?;
    if floor::is_stopped_at_nav(e, &mut prices, nav)? {
        return Ok((0, nav));
    }
    let room = storage::get_deposit_cap(e)
        .checked_sub(nav)
        .ok_or(VaultError::MathOverflow)?;
    Ok((room.max(0), nav))
}

// ===========================================================================
// Public interface. Only the constructor, `accept_admin` and a call that the
// operator, the admin or the guardian signs extend the instance and the code
// (storage::bump_instance).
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
        guardian: Address,
        fee_recipient: Address,
        name: String,
        symbol: String,
        config: StrategyConfig,
        deposit_cap: i128,
    ) -> Result<(), VaultError> {
        storage::set_asset(&e, &asset);
        config_bounds::validate(&e, &config, None)?;
        if deposit_cap < 0 {
            return Err(VaultError::InvalidConfig);
        }

        storage::set_admin(&e, &admin);
        storage::set_operator(&e, &operator);
        storage::set_guardian(&e, &guardian);
        // Fees: accrual starts now; the HWM is seeded to the baseline share
        // price so deposits aren't treated as profit.
        storage::set_fee_recipient(&e, &fee_recipient);
        storage::set_last_fee_time(&e, e.ledger().timestamp());
        storage::set_high_water_mark(&e, fees::baseline_share_price(config.decimals_offset)?);
        storage::set_name(&e, &name);
        storage::set_symbol(&e, &symbol);
        // One share has the decimals of the asset plus the virtual offset.
        let decimals = token::Client::new(&e, &asset)
            .decimals()
            .checked_add(config.decimals_offset)
            .ok_or(VaultError::MathOverflow)?;
        storage::set_decimals(&e, decimals);
        storage::set_config(&e, &config);
        storage::set_total_shares(&e, 0);
        storage::set_deposit_cap(&e, deposit_cap);

        events::role_set(&e, "admin", None, &admin);
        events::role_set(&e, "operator", None, &operator);
        events::role_set(&e, "guardian", None, &guardian);
        events::role_set(&e, "fee_recipient", None, &fee_recipient);
        events::config(&e, &admin, &config);
        events::deposit_cap(&e, &admin, None, deposit_cap);

        storage::bump_instance(&e);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // SEP-41 Token Interface (vault shares)
    // -----------------------------------------------------------------------

    pub fn balance(e: Env, id: Address) -> i128 {
        storage::get_balance(&e, &id)
    }

    pub fn total_supply(e: Env) -> i128 {
        storage::get_total_shares(&e)
    }

    pub fn name(e: Env) -> String {
        storage::get_name(&e)
    }

    pub fn symbol(e: Env) -> String {
        storage::get_symbol(&e)
    }

    pub fn decimals(e: Env) -> u32 {
        storage::get_decimals(&e)
    }

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) -> Result<(), VaultError> {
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
        from.require_auth();

        if amount < 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        storage::set_allowance(&e, &from, &spender, amount, expiration_ledger);
        events::approve(&e, &from, &spender, amount, expiration_ledger);
        Ok(())
    }

    pub fn allowance(e: Env, from: Address, spender: Address) -> i128 {
        storage::get_allowance(&e, &from, &spender).amount
    }

    pub fn transfer_from(
        e: Env,
        spender: Address,
        from: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), VaultError> {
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
        storage::get_asset(&e)
    }

    /// The NAV in base units: the base balance plus each other held token at
    /// the oracle price. Fails when a price check of the exit use fails.
    pub fn total_assets(e: Env) -> i128 {
        value_or_panic(&e, nav(&e, Use::Exit))
    }

    /// Convert assets to shares (round down).
    pub fn convert_to_shares(e: Env, assets: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::assets_to_shares(&e, ta, ts, assets))
    }

    /// Convert shares to assets (round down).
    pub fn convert_to_assets(e: Env, shares: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares))
    }

    /// The most base units that `deposit` takes now, the entry fee included:
    /// the room under the deposit cap. 0 during a pause, after the stop, at or
    /// under the floor, on a price error, or when the cap is full.
    pub fn max_deposit(e: Env, _receiver: Address) -> i128 {
        deposit_room(&e).map_or(0, |(room, _)| room)
    }

    /// The shares that `max_deposit` gives after the entry fee. `i128::MAX`
    /// when the room is worth more shares than an i128 holds.
    pub fn max_mint(e: Env, _receiver: Address) -> i128 {
        let Ok((room, nav)) = deposit_room(&e) else {
            return 0;
        };
        let supply = storage::get_total_shares(&e);
        shares_for_deposit(&e, nav, supply, room).unwrap_or(i128::MAX)
    }

    /// The value of the shares of `owner`, up to the base balance of the vault:
    /// `withdraw` pays only in the base asset.
    pub fn max_withdraw(e: Env, owner: Address) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        let shares = storage::get_balance(&e, &owner);
        let value = value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares));
        value.min(vault::base_balance(&e))
    }

    /// The shares of `owner` that `redeem` can pay from the base balance.
    pub fn max_redeem(e: Env, owner: Address) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        let base = vault::base_balance(&e);
        let payable = value_or_panic(&e, vault::assets_to_shares(&e, ta, ts, base));
        storage::get_balance(&e, &owner).min(payable)
    }

    /// Preview how many shares a deposit of `assets` would yield, after the
    /// entry fee (round down).
    pub fn preview_deposit(e: Env, assets: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Strict));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, shares_for_deposit(&e, ta, ts, assets))
    }

    /// Preview how many shares are needed to withdraw `assets` (round up).
    pub fn preview_withdraw(e: Env, assets: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::assets_to_shares_round_up(&e, ta, ts, assets))
    }

    /// Preview how many assets redeeming `shares` would yield (round down).
    pub fn preview_redeem(e: Env, shares: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Exit));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, vault::shares_to_assets(&e, ta, ts, shares))
    }

    /// Preview how many assets are needed to mint `shares`, with the entry
    /// fee (round up).
    pub fn preview_mint(e: Env, shares: i128) -> i128 {
        let ta = value_or_panic(&e, nav(&e, Use::Strict));
        let ts = storage::get_total_shares(&e);
        value_or_panic(&e, assets_for_mint(&e, ta, ts, shares))
    }

    /// Deposit `assets` of the underlying token, mint shares to `receiver`.
    /// The shares come from `assets` minus the entry fee. The fee stays in the
    /// vault. The total assets after the deposit must stay within the cap.
    pub fn deposit(
        e: Env,
        from: Address,
        assets: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        pausable::when_not_paused(&e);
        from.require_auth();

        if assets <= 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        let mut prices = Prices::new(&e, Use::Strict);
        let ta = vault::total_assets(&e, &mut prices)?;
        prepare_deposit(&e, &mut prices, ta)?;
        let nav_after = require_room(&e, ta, assets)?;
        let ts = storage::get_total_shares(&e);
        let shares = shares_for_deposit(&e, ta, ts, assets)?;

        if shares <= 0 {
            return Err(VaultError::InvalidDepositAmount);
        }

        vault::transfer_asset_in(&e, &from, assets);
        vault::mint_shares(&e, &receiver, shares)?;
        fees::align_high_water_mark(&e, nav_after)?;

        events::deposit(&e, &from, &receiver, assets, shares);
        Ok(shares)
    }

    /// Pay exactly `assets` of the base asset to `receiver` and burn the shares
    /// of `owner` (round up). `owner` signs. A pause does not block it.
    pub fn withdraw(
        e: Env,
        owner: Address,
        assets: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        owner.require_auth();

        if assets <= 0 {
            return Err(VaultError::InvalidWithdrawAmount);
        }

        let ta = nav(&e, Use::Exit)?;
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
        owner.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidRedeemAmount);
        }

        let ta = nav(&e, Use::Exit)?;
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

    /// Exit in kind, open in every state and during a pause. Returns the
    /// amounts that `receiver` gets. Before the stop, it pays the oracle value
    /// of `shares` in the base asset first, and the rest as one fraction of
    /// each other allowed token. After the stop, or when it sees the value at
    /// or under the floor, it pays the part of each token that `shares` own.
    /// On checked prices it records a stop that it sees.
    pub fn redeem_in_kind(
        e: Env,
        owner: Address,
        shares: i128,
        receiver: Address,
    ) -> Result<Vec<(Address, i128)>, VaultError> {
        owner.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidRedeemAmount);
        }

        let mut prices = Prices::new(&e, Use::Exit);
        let ta = vault::total_assets(&e, &mut prices)?;
        let ts = storage::get_total_shares(&e);
        let value = vault::shares_to_assets(&e, ta, ts, shares)?;
        let payout = if floor::observe_nav(&e, &mut prices, ta)? {
            vault::pay_in_kind(&e, &owner, shares, &receiver)?
        } else {
            vault::pay_base_first(&e, &mut prices, &owner, shares, &receiver, value)?
        };

        events::withdraw(&e, &owner, &receiver, value, shares);
        Ok(payout)
    }

    /// Mint exactly `shares` to `receiver`, pulling the required assets from
    /// `from`, the entry fee included. The cap applies as in `deposit`.
    pub fn mint(
        e: Env,
        from: Address,
        shares: i128,
        receiver: Address,
    ) -> Result<i128, VaultError> {
        pausable::when_not_paused(&e);
        from.require_auth();

        if shares <= 0 {
            return Err(VaultError::InvalidMintAmount);
        }

        let mut prices = Prices::new(&e, Use::Strict);
        let ta = vault::total_assets(&e, &mut prices)?;
        prepare_deposit(&e, &mut prices, ta)?;
        let ts = storage::get_total_shares(&e);
        let assets_needed = assets_for_mint(&e, ta, ts, shares)?;

        if assets_needed <= 0 {
            return Err(VaultError::InvalidMintAmount);
        }
        let nav_after = require_room(&e, ta, assets_needed)?;

        vault::transfer_asset_in(&e, &from, assets_needed);
        vault::mint_shares(&e, &receiver, shares)?;
        fees::align_high_water_mark(&e, nav_after)?;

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
        storage::get_nonce(&e)
    }

    // -----------------------------------------------------------------------
    // Emergency pause (OZ Pausable) + guardian role
    // -----------------------------------------------------------------------

    /// The guardian or the admin pauses `deposit`, `mint` and `execute_strategy`.
    /// The exits, `record_stop`, `collect_fees` and the share token calls stay open.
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
        pausable::paused(&e)
    }

    /// Admin delegates the pause authority to a dedicated guardian address.
    pub fn set_guardian(e: Env, new_guardian: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        let previous = storage::get_guardian(&e);
        storage::set_guardian(&e, &new_guardian);
        events::role_set(&e, "guardian", Some(previous), &new_guardian);
        Ok(())
    }

    pub fn get_guardian(e: Env) -> Address {
        storage::get_guardian(&e)
    }

    // -----------------------------------------------------------------------
    // Admin
    // -----------------------------------------------------------------------

    pub fn set_operator(e: Env, new_operator: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        let previous = storage::get_operator(&e);
        storage::set_operator(&e, &new_operator);
        events::role_set(&e, "operator", Some(previous), &new_operator);
        Ok(())
    }

    pub fn set_config(e: Env, config: StrategyConfig) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        config_bounds::validate(&e, &config, Some(&storage::get_config(&e)))?;
        storage::set_config(&e, &config);
        events::config(&e, &admin, &config);
        Ok(())
    }

    /// First step of an admin change. The proposed address gets the role only
    /// when it calls `accept_admin`. A new proposal replaces the pending one.
    /// A proposal of the admin itself clears it.
    pub fn propose_admin(e: Env, new_admin: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        let pending = (new_admin != admin).then_some(new_admin);
        storage::set_pending_admin(&e, pending.as_ref());
        events::admin_proposed(&e, &admin, pending);
        Ok(())
    }

    /// Second step of an admin change: the proposed address takes the role.
    /// The call removes the proposal.
    pub fn accept_admin(e: Env) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let pending = storage::get_pending_admin(&e).ok_or(VaultError::NoPendingAdmin)?;
        pending.require_auth();
        let previous = storage::get_admin(&e);
        storage::set_admin(&e, &pending);
        storage::set_pending_admin(&e, None);
        events::role_set(&e, "admin", Some(previous), &pending);
        Ok(())
    }

    pub fn get_pending_admin(e: Env) -> Option<Address> {
        storage::get_pending_admin(&e)
    }

    // -----------------------------------------------------------------------
    // Code update
    // -----------------------------------------------------------------------

    /// Replace the code of the vault with the uploaded Wasm `new_wasm_hash`.
    /// The address, the storage and the balances stay. The new code runs from
    /// the next call. No pause check: a fix must be possible in every state.
    pub fn upgrade(e: Env, new_wasm_hash: BytesN<32>) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        if storage::code_locked(&e) {
            return Err(VaultError::CodeLocked);
        }
        let code = ContractExecutable::Wasm(new_wasm_hash.clone());
        e.deployer().update_current_contract(code);
        events::upgraded(&e, &admin, &new_wasm_hash);
        Ok(())
    }

    /// Remove the power to replace the code, for ever. No call can undo it.
    pub fn lock_code(e: Env) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        if storage::code_locked(&e) {
            return Err(VaultError::CodeLocked);
        }
        storage::lock_code(&e);
        events::code_locked(&e, &admin);
        Ok(())
    }

    pub fn code_locked(e: Env) -> bool {
        storage::code_locked(&e)
    }

    // -----------------------------------------------------------------------
    // Value floor
    // -----------------------------------------------------------------------

    /// Start an epoch at the current share value: the floor becomes `floor_bps`
    /// of it. Admin only. Allowed with shares before the first epoch, and
    /// `restart_delay` after a recorded stop. Never while an epoch is live,
    /// also under its floor. The pending fees are collected first.
    pub fn start_epoch(e: Env) -> Result<EpochState, VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        floor::start(&e)
    }

    /// Record the stop when the share value is at or under the floor, on
    /// checked prices. Anyone can call it, also during a pause. Returns the
    /// time of the stop, also when it is already recorded.
    pub fn record_stop(e: Env) -> Result<u64, VaultError> {
        floor::record_stop(&e)
    }

    /// Epoch start value, high-water mark, floor (all share values in the safe
    /// asset, scaled by 10^14), whether an epoch is active, and the time of the
    /// recorded stop (0 when not stopped).
    pub fn get_epoch(e: Env) -> EpochState {
        floor::get_epoch(&e)
    }

    /// Live share value in the safe asset, scaled by 10^14.
    pub fn share_value_safe(e: Env) -> Result<i128, VaultError> {
        floor::share_value_in_safe(&e, &mut Prices::new(&e, Use::Exit))
    }

    /// True when the stop is recorded, or when the share value of a live epoch
    /// is at or under the floor. From then on the strategy may only move into
    /// the safe asset, deposits are closed, and `redeem_in_kind` pays pro rata.
    pub fn strategy_stopped(e: Env) -> Result<bool, VaultError> {
        floor::is_stopped(&e, &mut Prices::new(&e, Use::Exit))
    }

    /// The values for a trade into the safe asset, read under the price rule
    /// of that trade: NAV, share value, floor, stop state, safe price, and
    /// whether each price is checked. A price with no reference or outside
    /// its limit still gives an answer. A stale, missing, future or
    /// non-positive quote is an error.
    pub fn de_risk_state(e: Env) -> Result<DeRiskState, VaultError> {
        floor::de_risk_state(&e)
    }

    // -----------------------------------------------------------------------
    // Query
    // -----------------------------------------------------------------------

    pub fn get_config(e: Env) -> StrategyConfig {
        storage::get_config(&e)
    }

    pub fn get_operator(e: Env) -> Address {
        storage::get_operator(&e)
    }

    pub fn get_admin(e: Env) -> Address {
        storage::get_admin(&e)
    }

    /// Oracle-validated price of `asset` (in base units) via Reflector, under
    /// the strict use. Reverts on a stale, unavailable or deviating price, and
    /// on a price with no history. Read-only view used by the indexer and the
    /// keeper.
    pub fn safe_price(e: Env, asset: Address) -> Result<i128, VaultError> {
        oracle::get_safe_price(&e, &asset)
    }

    // -----------------------------------------------------------------------
    // Fees (management + performance)
    // -----------------------------------------------------------------------

    /// Accrue management + performance fees and mint the corresponding shares
    /// to the fee recipient. Permissionless. Returns `(mgmt_fee, perf_fee)` in
    /// base-asset units.
    pub fn collect_fees(e: Env) -> Result<(i128, i128), VaultError> {
        fees::collect(&e)
    }

    /// Admin sets the cap on the total assets, in base units. A cap of 0 closes
    /// deposits. Trades and exits stay open.
    pub fn set_deposit_cap(e: Env, cap: i128) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        if cap < 0 {
            return Err(VaultError::InvalidConfig);
        }
        let previous = storage::get_deposit_cap(&e);
        storage::set_deposit_cap(&e, cap);
        events::deposit_cap(&e, &admin, Some(previous), cap);
        Ok(())
    }

    pub fn get_deposit_cap(e: Env) -> i128 {
        storage::get_deposit_cap(&e)
    }

    /// Admin sets the address that receives fee shares.
    pub fn set_fee_recipient(e: Env, new_recipient: Address) -> Result<(), VaultError> {
        storage::bump_instance(&e);
        let admin = storage::get_admin(&e);
        admin.require_auth();
        let previous = storage::get_fee_recipient(&e);
        storage::set_fee_recipient(&e, &new_recipient);
        events::role_set(&e, "fee_recipient", Some(previous), &new_recipient);
        Ok(())
    }

    pub fn get_fee_recipient(e: Env) -> Address {
        storage::get_fee_recipient(&e)
    }

    /// Current performance-fee high-water mark (scaled share price).
    pub fn get_high_water_mark(e: Env) -> i128 {
        storage::get_high_water_mark(&e)
    }
}
