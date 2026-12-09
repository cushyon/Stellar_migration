//! Onchain event emission via the `#[contractevent]` macro (soroban-sdk 28).
//!
//! Schema is a frozen interface contract - the offchain indexer is built
//! against the exact topics/data below. Any change here is an indexer change;
//! flag it loudly. See README "Event schema" / plan Appendix A.
//!
//! `data_format = "vec"` makes each event's non-topic fields an ordered
//! `Vec<Val>`, mirroring the locked tuple schema (e.g. `(assets, shares)`).
//! Single-field data uses `"single-value"` (SEP-41 transfer/burn amount).
//!
//! Events are emitted once per logical operation at the public-entrypoint
//! level. Internal helpers (`mint_shares`, `burn_shares`, `transfer_asset_*`)
//! never emit a share or token event, so a single deposit/withdraw/strategy
//! never double-counts. `burn_shares` emits `epoch` with kind `end` when it
//! burns the last share.

use soroban_sdk::{contractevent, Address, BytesN, Env, Symbol};

use crate::floor::EpochState;
use crate::storage::StrategyConfig;

/// `deposit` - topics `[deposit, from, receiver]`, data `[assets, shares]`.
/// Emitted by both `deposit` (assets-specified) and `mint` (shares-specified).
#[contractevent(data_format = "vec")]
pub struct Deposit {
    #[topic]
    pub from: Address,
    #[topic]
    pub receiver: Address,
    pub assets: i128,
    pub shares: i128,
}

/// `withdraw` - topics `[withdraw, owner, receiver]`, data `[assets, shares]`.
/// Emitted by `withdraw` (assets-specified), `redeem` (shares-specified), and
/// `redeem_in_kind`. For `redeem_in_kind`, `assets` is the value of the burned
/// shares in base units at the oracle price, so the indexer cost basis stays
/// correct.
#[contractevent(data_format = "vec")]
pub struct Withdraw {
    #[topic]
    pub owner: Address,
    #[topic]
    pub receiver: Address,
    pub assets: i128,
    pub shares: i128,
}

/// `transfer` - topics `[transfer, from, to]`, data `amount` (SEP-41).
#[contractevent(data_format = "single-value")]
pub struct Transfer {
    #[topic]
    pub from: Address,
    #[topic]
    pub to: Address,
    pub amount: i128,
}

/// `approve` - topics `[approve, from, spender]`, data `[amount, expiration_ledger]` (SEP-41).
#[contractevent(data_format = "vec")]
pub struct Approve {
    #[topic]
    pub from: Address,
    #[topic]
    pub spender: Address,
    pub amount: i128,
    pub expiration_ledger: u32,
}

/// `burn` - topics `[burn, from]`, data `amount` (SEP-41).
#[contractevent(data_format = "single-value")]
pub struct Burn {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

/// `fees` - topics `[fees, recipient]`, data `[mgmt_fee, perf_fee, shares_minted]`.
/// mgmt/perf are in base-asset units; shares are minted to the recipient.
#[contractevent(data_format = "vec")]
pub struct Fees {
    #[topic]
    pub recipient: Address,
    pub mgmt_fee: i128,
    pub perf_fee: i128,
    pub shares_minted: i128,
}

/// `strategy` - topics `[strategy, operator]`,
/// data `[nonce, token_in, token_out, amount_in, amount_out, nav_before, nav_after]`.
#[contractevent(topics = ["strategy"], data_format = "vec")]
pub struct StrategyExecuted {
    #[topic]
    pub operator: Address,
    pub nonce: u64,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: i128,
    pub amount_out: i128,
    pub nav_before: i128,
    pub nav_after: i128,
}

/// `config` - topics `[config, admin]`, data the full config. The constructor
/// and `set_config` emit it.
#[contractevent(topics = ["config"], data_format = "single-value")]
pub struct ConfigSet {
    #[topic]
    pub admin: Address,
    pub config: StrategyConfig,
}

/// `role_set` - topics `[role_set, role]`, data `[previous, new]`. `role` is
/// `admin`, `operator`, `guardian` or `fee_recipient`. `previous` is void when
/// the constructor sets the role.
#[contractevent(data_format = "vec")]
pub struct RoleSet {
    #[topic]
    pub role: Symbol,
    pub previous: Option<Address>,
    pub new: Address,
}

/// `admin_proposed` - topics `[admin_proposed, admin]`, data `[pending]`: the
/// address that can accept the admin role, or void when the admin clears the
/// proposal.
#[contractevent(data_format = "vec")]
pub struct AdminProposed {
    #[topic]
    pub admin: Address,
    pub pending: Option<Address>,
}

/// `epoch` - topics `[epoch, kind]`, data `[value, initial, hwm, floor, stopped_at]`.
/// `kind` is `start`, `stop` or `end`. The first four are share values in the
/// safe asset, scaled by 10^14. `stopped_at` is the ledger time of the stop,
/// or 0 when the epoch is not stopped. `value` is the share value that the call
/// sees: the start value, or the value at the stop. At the end no share is
/// left, so `value` is 0 and the other fields are those of the epoch that ends.
#[contractevent(topics = ["epoch"], data_format = "vec")]
pub struct EpochChanged {
    #[topic]
    pub kind: Symbol,
    pub value: i128,
    pub initial: i128,
    pub hwm: i128,
    pub floor: i128,
    pub stopped_at: u64,
}

/// `deposit_cap` - topics `[deposit_cap, admin]`, data `[previous, new]`: the
/// cap on the total assets in base units. `previous` is void when the
/// constructor sets the cap.
#[contractevent(topics = ["deposit_cap"], data_format = "vec")]
pub struct DepositCapSet {
    #[topic]
    pub admin: Address,
    pub previous: Option<i128>,
    pub new: i128,
}

/// `upgraded` - topics `[upgraded, admin]`, data `new_wasm_hash`: the hash of
/// the code that runs from the next call.
#[contractevent(data_format = "single-value")]
pub struct Upgraded {
    #[topic]
    pub admin: Address,
    pub new_wasm_hash: BytesN<32>,
}

/// `code_locked` - topics `[code_locked, admin]`, data `[]`. After it, the code
/// of the vault cannot change.
#[contractevent(data_format = "vec")]
pub struct CodeLocked {
    #[topic]
    pub admin: Address,
}

// NOTE: there is intentionally no `circuit_broken` event. The oracle
// deviation/staleness halt is a revert (see oracle::get_safe_price), and
// Soroban rolls back events on revert - so such an event could never be
// durably indexed. The durable signal is the OracleDeviation/OracleStale
// error code on the failed transaction.

// ---------------------------------------------------------------------------
// Thin emit helpers - keep call sites in lib.rs/strategy.rs clean and centralize
// the schema here.
// ---------------------------------------------------------------------------

pub fn deposit(e: &Env, from: &Address, receiver: &Address, assets: i128, shares: i128) {
    Deposit {
        from: from.clone(),
        receiver: receiver.clone(),
        assets,
        shares,
    }
    .publish(e);
}

pub fn withdraw(e: &Env, owner: &Address, receiver: &Address, assets: i128, shares: i128) {
    Withdraw {
        owner: owner.clone(),
        receiver: receiver.clone(),
        assets,
        shares,
    }
    .publish(e);
}

pub fn transfer(e: &Env, from: &Address, to: &Address, amount: i128) {
    Transfer {
        from: from.clone(),
        to: to.clone(),
        amount,
    }
    .publish(e);
}

pub fn approve(e: &Env, from: &Address, spender: &Address, amount: i128, expiration_ledger: u32) {
    Approve {
        from: from.clone(),
        spender: spender.clone(),
        amount,
        expiration_ledger,
    }
    .publish(e);
}

pub fn burn(e: &Env, from: &Address, amount: i128) {
    Burn {
        from: from.clone(),
        amount,
    }
    .publish(e);
}

pub fn fees(e: &Env, recipient: &Address, mgmt_fee: i128, perf_fee: i128, shares_minted: i128) {
    Fees {
        recipient: recipient.clone(),
        mgmt_fee,
        perf_fee,
        shares_minted,
    }
    .publish(e);
}

#[allow(clippy::too_many_arguments)]
pub fn strategy(
    e: &Env,
    operator: &Address,
    nonce: u64,
    token_in: &Address,
    token_out: &Address,
    amount_in: i128,
    amount_out: i128,
    nav_before: i128,
    nav_after: i128,
) {
    StrategyExecuted {
        operator: operator.clone(),
        nonce,
        token_in: token_in.clone(),
        token_out: token_out.clone(),
        amount_in,
        amount_out,
        nav_before,
        nav_after,
    }
    .publish(e);
}

pub fn config(e: &Env, admin: &Address, config: &StrategyConfig) {
    ConfigSet {
        admin: admin.clone(),
        config: config.clone(),
    }
    .publish(e);
}

pub fn role_set(e: &Env, role: &str, previous: Option<Address>, new: &Address) {
    RoleSet {
        role: Symbol::new(e, role),
        previous,
        new: new.clone(),
    }
    .publish(e);
}

pub fn admin_proposed(e: &Env, admin: &Address, pending: Option<Address>) {
    AdminProposed {
        admin: admin.clone(),
        pending,
    }
    .publish(e);
}

pub fn epoch(e: &Env, kind: &str, value: i128, state: &EpochState, stopped_at: u64) {
    EpochChanged {
        kind: Symbol::new(e, kind),
        value,
        initial: state.initial,
        hwm: state.hwm,
        floor: state.floor,
        stopped_at,
    }
    .publish(e);
}

pub fn deposit_cap(e: &Env, admin: &Address, previous: Option<i128>, new: i128) {
    DepositCapSet {
        admin: admin.clone(),
        previous,
        new,
    }
    .publish(e);
}

pub fn upgraded(e: &Env, admin: &Address, new_wasm_hash: &BytesN<32>) {
    Upgraded {
        admin: admin.clone(),
        new_wasm_hash: new_wasm_hash.clone(),
    }
    .publish(e);
}

pub fn code_locked(e: &Env, admin: &Address) {
    CodeLocked {
        admin: admin.clone(),
    }
    .publish(e);
}
