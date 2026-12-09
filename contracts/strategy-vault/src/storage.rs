use soroban_sdk::{contracttype, Address, Env, Map, String, Symbol, Vec};

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    // Instance storage (shared TTL)
    Admin,
    Asset,
    Operator,
    Guardian,
    Config,
    TotalShares,
    LastTradeTime,
    Nonce,
    FeeRecipient,
    LastFeeTime,
    HighWaterMark,
    Name,
    Symbol,
    Decimals,
    EpochInitial,
    EpochHwm,
    EpochFloor,
    EpochActive,
    EpochStoppedAt,
    PendingAdmin,
    CodeLocked,
    DepositCap,

    // Persistent storage (per-address TTL)
    Balance(Address),
    Allowance(Address, Address), // (owner, spender)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct StrategyConfig {
    /// Max `amount_in` per strategy trade, in base units.
    pub max_trade_size: i128,
    /// Minimum seconds between strategy trades.
    pub cooldown_period: u64,
    /// Swap allowlist - both `token_in` and `token_out` must be present.
    pub allowed_tokens: Vec<Address>,
    /// Venue allowlist - the strategy `router` (DEX adapter) must be present.
    /// Blocks a compromised operator from routing trades through an arbitrary
    /// contract of their own.
    pub allowed_routers: Vec<Address>,
    /// Hard onchain cap on realized slippage vs the oracle price, in bps:
    /// `amount_out` must be >= oracle-expected output * (1 - max_slippage_bps).
    /// Backstops the operator-supplied `min_amount_out`, which can only ever be
    /// tighter, never looser. PARAM: risk parameter, set per deployment.
    pub max_slippage_bps: u32,

    // --- Value floor -------------------------------------------------------
    /// The safe leg of the strategy (for the product: USDC, while the base
    /// asset XLM is the risky leg). Share value and the floor are measured in
    /// this asset. It must be in `allowed_tokens`. It may equal the base asset
    /// for a vault whose base is the safe asset.
    pub safe_asset: Address,
    /// Protected share of the epoch-start share value, in bps (6000 = 60%).
    /// A trade that adds risk must keep the share value at or above the floor;
    /// once the value is at or under it, the strategy stops.
    /// PARAM: risk parameter, set per deployment.
    pub floor_bps: u32,
    /// Profit lock-in step, in bps of the epoch-start value. Each new high
    /// that clears one more step raises the floor by that step. 0 disables it.
    /// PARAM: risk parameter, set per deployment.
    pub lockin_bps: u32,
    /// Seconds between a recorded stop and the next `start_epoch`. It cannot
    /// change after construction.
    /// PARAM: risk parameter, set per deployment.
    pub restart_delay: u64,

    // --- Oracle / circuit breaker ------------------------------------------
    /// Reflector (SEP-40) oracle contract id, used for the NAV, the oracle
    /// slippage cap and the floor checks. The vault never accepts an
    /// executor-supplied price.
    pub reflector_id: Address,
    /// Maps each token address (base + risky) to its Reflector ticker symbol.
    /// Reflector's CEX/DEX feed is keyed by symbol (e.g. "XLM", "USDC"), so the
    /// vault needs this to price the tokens it holds by address.
    pub asset_symbols: Map<Address, Symbol>,
    /// Max |lastprice - mean of its older records| / mean, in bps, on each leg
    /// of a price. Above it, only a trade into the safe asset takes the price.
    /// PARAM: risk parameter, set per deployment.
    pub deviation_bps: u32,
    /// Max price age (seconds) before a quote is rejected as stale.
    /// PARAM: risk parameter, set per deployment.
    pub staleness: u64,

    // --- Inflation protection ----------------------------------------------
    /// Virtual-share offset exponent: the share-supply term in the conversion
    /// math is `total_supply + 10^decimals_offset` (the asset term is `+1`),
    /// per OZ ERC-4626. Hardening over the weakest setting (0). It cannot
    /// change after construction, and the share decimals include it.
    /// PARAM: risk parameter, set per deployment.
    pub decimals_offset: u32,

    // --- Fees --------------------------------------------------------------
    // Accrued by `fees.rs`. A zero-fee vault sets both to 0, as an explicit
    // onchain choice rather than a silent omission.
    /// Management fee, bps of the NAV per year. PARAM: risk parameter, set per deployment.
    pub mgmt_fee_bps: u32,
    /// Performance fee, bps of the profit. PARAM: risk parameter, set per deployment.
    pub perf_fee_bps: u32,
    /// Entry fee, bps of each deposit, rounded up. It stays in the vault, so
    /// the holders get it. PARAM: risk parameter, set per deployment.
    pub entry_fee_bps: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct AllowanceData {
    pub amount: i128,
    pub expiration_ledger: u32,
}

// ---------------------------------------------------------------------------
// TTL, in ledgers (about 5 s each on mainnet). An entry extends only when its
// TTL is at or under the threshold, and then to the target. The host cuts the
// target at the network maximum.
// ---------------------------------------------------------------------------

// PARAM: risk parameter, set per deployment
pub const INSTANCE_TTL_THRESHOLD: u32 = 518_400;
// PARAM: risk parameter, set per deployment
pub const INSTANCE_TTL_TARGET: u32 = 3_110_400;
// PARAM: risk parameter, set per deployment
pub const USER_TTL_THRESHOLD: u32 = 518_400;
// PARAM: risk parameter, set per deployment
pub const USER_TTL_TARGET: u32 = 3_110_400;
const _: () = assert!(INSTANCE_TTL_THRESHOLD < INSTANCE_TTL_TARGET);
const _: () = assert!(USER_TTL_THRESHOLD < USER_TTL_TARGET);

/// Extend the instance and the code of the vault. Only the constructor,
/// `accept_admin` and a call that the operator, the admin or the guardian
/// signs call it, so a user never pays the rent of the code.
pub fn bump_instance(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_TARGET);
}

/// Extend a balance or an allowance entry, in a call that reads or writes it.
pub fn bump_persistent(e: &Env, key: &DataKey) {
    e.storage()
        .persistent()
        .extend_ttl(key, USER_TTL_THRESHOLD, USER_TTL_TARGET);
}

// ---------------------------------------------------------------------------
// Instance storage helpers
// ---------------------------------------------------------------------------

pub fn get_admin(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Admin).unwrap()
}

pub fn set_admin(e: &Env, admin: &Address) {
    e.storage().instance().set(&DataKey::Admin, admin);
}

/// The address that the admin proposed and that has not accepted the role yet.
pub fn get_pending_admin(e: &Env) -> Option<Address> {
    e.storage().instance().get(&DataKey::PendingAdmin)
}

pub fn set_pending_admin(e: &Env, pending: Option<&Address>) {
    match pending {
        Some(pending) => e.storage().instance().set(&DataKey::PendingAdmin, pending),
        None => e.storage().instance().remove(&DataKey::PendingAdmin),
    }
}

/// True after `lock_code`. No function removes the key.
pub fn code_locked(e: &Env) -> bool {
    e.storage().instance().has(&DataKey::CodeLocked)
}

pub fn lock_code(e: &Env) {
    e.storage().instance().set(&DataKey::CodeLocked, &true);
}

/// The highest total assets, in base units, that a deposit may leave.
pub fn get_deposit_cap(e: &Env) -> i128 {
    e.storage()
        .instance()
        .get(&DataKey::DepositCap)
        .unwrap_or(0)
}

pub fn set_deposit_cap(e: &Env, cap: i128) {
    e.storage().instance().set(&DataKey::DepositCap, &cap);
}

pub fn get_asset(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Asset).unwrap()
}

pub fn set_asset(e: &Env, asset: &Address) {
    e.storage().instance().set(&DataKey::Asset, asset);
}

pub fn get_operator(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Operator).unwrap()
}

pub fn set_operator(e: &Env, operator: &Address) {
    e.storage().instance().set(&DataKey::Operator, operator);
}

pub fn get_guardian(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Guardian).unwrap()
}

pub fn set_guardian(e: &Env, guardian: &Address) {
    e.storage().instance().set(&DataKey::Guardian, guardian);
}

pub fn get_config(e: &Env) -> StrategyConfig {
    e.storage().instance().get(&DataKey::Config).unwrap()
}

pub fn set_config(e: &Env, config: &StrategyConfig) {
    e.storage().instance().set(&DataKey::Config, config);
}

pub fn get_total_shares(e: &Env) -> i128 {
    e.storage()
        .instance()
        .get(&DataKey::TotalShares)
        .unwrap_or(0)
}

pub fn set_total_shares(e: &Env, total: i128) {
    e.storage().instance().set(&DataKey::TotalShares, &total);
}

pub fn get_last_trade_time(e: &Env) -> u64 {
    e.storage()
        .instance()
        .get(&DataKey::LastTradeTime)
        .unwrap_or(0)
}

pub fn set_last_trade_time(e: &Env, time: u64) {
    e.storage()
        .instance()
        .set(&DataKey::LastTradeTime, &time);
}

/// Strict, monotonic nonce for `execute_strategy` replay protection.
pub fn get_nonce(e: &Env) -> u64 {
    e.storage().instance().get(&DataKey::Nonce).unwrap_or(0)
}

pub fn set_nonce(e: &Env, nonce: u64) {
    e.storage().instance().set(&DataKey::Nonce, &nonce);
}

// --- Fee accounting (mgmt + perf) ------------------------------------------

pub fn get_fee_recipient(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::FeeRecipient).unwrap()
}

pub fn set_fee_recipient(e: &Env, recipient: &Address) {
    e.storage().instance().set(&DataKey::FeeRecipient, recipient);
}

/// Timestamp of the last fee accrual (management fee prorates from here).
pub fn get_last_fee_time(e: &Env) -> u64 {
    e.storage().instance().get(&DataKey::LastFeeTime).unwrap_or(0)
}

pub fn set_last_fee_time(e: &Env, t: u64) {
    e.storage().instance().set(&DataKey::LastFeeTime, &t);
}

/// High-water mark: the highest (scaled) share price at which a performance
/// fee has been taken. Perf fees are only charged on gains above it.
pub fn get_high_water_mark(e: &Env) -> i128 {
    e.storage()
        .instance()
        .get(&DataKey::HighWaterMark)
        .unwrap_or(0)
}

pub fn set_high_water_mark(e: &Env, hwm: i128) {
    e.storage().instance().set(&DataKey::HighWaterMark, &hwm);
}

// --- Value floor epoch ------------------------------------------------------

pub fn get_epoch_initial(e: &Env) -> i128 {
    e.storage().instance().get(&DataKey::EpochInitial).unwrap_or(0)
}

pub fn get_epoch_hwm(e: &Env) -> i128 {
    e.storage().instance().get(&DataKey::EpochHwm).unwrap_or(0)
}

pub fn get_epoch_floor(e: &Env) -> i128 {
    e.storage().instance().get(&DataKey::EpochFloor).unwrap_or(0)
}

pub fn get_epoch_active(e: &Env) -> bool {
    e.storage().instance().get(&DataKey::EpochActive).unwrap_or(false)
}

/// Ledger time of the recorded stop, or 0 when the epoch is not stopped.
pub fn get_epoch_stopped_at(e: &Env) -> u64 {
    e.storage()
        .instance()
        .get(&DataKey::EpochStoppedAt)
        .unwrap_or(0)
}

pub fn set_epoch(e: &Env, initial: i128, hwm: i128, floor: i128, active: bool, stopped_at: u64) {
    e.storage().instance().set(&DataKey::EpochInitial, &initial);
    e.storage().instance().set(&DataKey::EpochHwm, &hwm);
    e.storage().instance().set(&DataKey::EpochFloor, &floor);
    e.storage().instance().set(&DataKey::EpochActive, &active);
    e.storage()
        .instance()
        .set(&DataKey::EpochStoppedAt, &stopped_at);
}

pub fn get_name(e: &Env) -> String {
    e.storage().instance().get(&DataKey::Name).unwrap()
}

pub fn set_name(e: &Env, name: &String) {
    e.storage().instance().set(&DataKey::Name, name);
}

pub fn get_symbol(e: &Env) -> String {
    e.storage().instance().get(&DataKey::Symbol).unwrap()
}

pub fn set_symbol(e: &Env, symbol: &String) {
    e.storage().instance().set(&DataKey::Symbol, symbol);
}

pub fn get_decimals(e: &Env) -> u32 {
    e.storage().instance().get(&DataKey::Decimals).unwrap()
}

pub fn set_decimals(e: &Env, decimals: u32) {
    e.storage().instance().set(&DataKey::Decimals, &decimals);
}

// ---------------------------------------------------------------------------
// Persistent storage helpers (balances & allowances)
// ---------------------------------------------------------------------------

pub fn get_balance(e: &Env, addr: &Address) -> i128 {
    let key = DataKey::Balance(addr.clone());
    let balance = e.storage().persistent().get(&key).unwrap_or(0);
    if balance > 0 {
        bump_persistent(e, &key);
    }
    balance
}

pub fn set_balance(e: &Env, addr: &Address, amount: i128) {
    let key = DataKey::Balance(addr.clone());
    e.storage().persistent().set(&key, &amount);
    bump_persistent(e, &key);
}

pub fn get_allowance(e: &Env, owner: &Address, spender: &Address) -> AllowanceData {
    let key = DataKey::Allowance(owner.clone(), spender.clone());
    if let Some(allowance) = e
        .storage()
        .persistent()
        .get::<DataKey, AllowanceData>(&key)
    {
        if allowance.expiration_ledger < e.ledger().sequence() {
            AllowanceData {
                amount: 0,
                expiration_ledger: allowance.expiration_ledger,
            }
        } else {
            bump_persistent(e, &key);
            allowance
        }
    } else {
        AllowanceData {
            amount: 0,
            expiration_ledger: 0,
        }
    }
}

pub fn set_allowance(
    e: &Env,
    owner: &Address,
    spender: &Address,
    amount: i128,
    expiration_ledger: u32,
) {
    let key = DataKey::Allowance(owner.clone(), spender.clone());
    let allowance = AllowanceData {
        amount,
        expiration_ledger,
    };
    e.storage().persistent().set(&key, &allowance);
    bump_persistent(e, &key);
}
