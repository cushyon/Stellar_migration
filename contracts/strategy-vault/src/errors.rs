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

    // Oracle, value floor and epoch (40-51)
    OracleStale = 40,
    OracleDeviation = 41,
    PriceUnavailable = 42,
    /// Realized output below the oracle-implied minimum (hard protocol cap,
    /// independent of the operator-supplied `min_amount_out`).
    SlippageCapExceeded = 43,
    /// The stop is recorded, or the share value is at or under the floor. No
    /// trade may add risk and deposits are closed. Trades into the safe asset
    /// stay allowed.
    StrategyStopped = 44,
    /// No epoch is live: the admin has not started one, or the last share was
    /// burned.
    EpochNotStarted = 45,
    /// An epoch is active. It cannot restart before its stop is recorded, and
    /// its safe asset cannot change.
    EpochActive = 46,
    /// The share value is over the floor, so `record_stop` records no stop.
    StrategyNotStopped = 47,
    /// `start_epoch` after a stop waits until `restart_delay` has passed.
    RestartTooEarly = 48,
    /// The deposit puts the total assets over the deposit cap.
    DepositCapExceeded = 49,
    /// `start_epoch` needs shares: an epoch measures the value of a share.
    NoShares = 50,
    /// The oracle has too few recent records to check a price against.
    NoPriceHistory = 51,
}
