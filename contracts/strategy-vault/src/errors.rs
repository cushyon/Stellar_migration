use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    // Vault operations (10-16)
    InvalidDepositAmount = 10,
    InvalidWithdrawAmount = 11,
    InsufficientShares = 12,
    InvalidMintAmount = 13,
    InvalidRedeemAmount = 14,
    InsufficientAllowance = 15,
    InsufficientBalance = 16,

    // Strategy safety (20-29)
    UnauthorizedOperator = 20,
    TokenNotAllowed = 21,
    TradeSizeExceeded = 22,
    CooldownNotElapsed = 23,
    SlippageExceeded = 24,
    UnauthorizedGuardian = 25,
    NonceMismatch = 26,
    DeadlineExpired = 27,
    FloorBreached = 28,
    RouterNotAllowed = 29,

    // Math / system (30-31)
    MathOverflow = 30,
    AlreadyInitialized = 31,

    // Config (32-34)
    /// A config value is outside its limit, or the token list is not valid.
    InvalidConfig = 32,
    /// `decimals_offset` and `restart_delay` cannot change after construction.
    ImmutableConfig = 33,
    /// A token that the vault still holds cannot leave `allowed_tokens`.
    TokenStillHeld = 34,

    // Admin (35-36)
    /// `accept_admin` needs a proposal from the admin.
    NoPendingAdmin = 35,
    /// `lock_code` has run: the code of the vault cannot change again.
    CodeLocked = 36,

    // Oracle / circuit breaker (40-43)
    OracleStale = 40,
    OracleDeviation = 41,
    PriceUnavailable = 42,
    /// Realized output below the oracle-implied minimum (hard protocol cap,
    /// independent of the operator-supplied `min_amount_out`).
    SlippageCapExceeded = 43,
    /// The share value is at or under the floor: the strategy has stopped, and
    /// no trade may add risk. Trades into the safe asset stay allowed. Deposits
    /// are closed.
    StrategyStopped = 44,
    /// No epoch has been started, so there is no floor to check against.
    EpochNotStarted = 45,
    /// An epoch is live and above its floor; it cannot be restarted.
    EpochActive = 46,
    /// `redeem_in_kind` opens only after the stop rule. Before it, use `redeem`.
    StrategyNotStopped = 47,
    /// The oracle has too few recent records to check a price against.
    NoPriceHistory = 51,
}
