//! Reflector (SEP-40) oracle integration + onchain price-safety checks.
//!
//! doc-checked (2026-06-30, against the live testnet contract via
//! `stellar contract info interface`): Reflector's "External CEX & DEX" feed
//! (`CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` on testnet)
//! exposes `lastprice(Asset) -> Option<PriceData>` and
//! `prices(Asset, u32) -> Option<Vec<PriceData>>`. Its base is `USD`, prices
//! carry 14 decimals, and assets are keyed by ticker `Asset::Other(Symbol)`
//! (e.g. "XLM", "USDC"). There is NO `twap` / `x_last_price` - the deviation
//! reference is the mean of the older `prices` records, and cross-rates are
//! computed manually. Confirm the contract id at deployment; it lives in
//! `StrategyConfig.reflector_id`, never hardcoded.
//!
//! Design: Reflector is the *primary* price source. The vault NEVER accepts an
//! executor-supplied price.

use soroban_sdk::{contractclient, contracttype, Address, Env, Map, Vec};

use crate::errors::VaultError;
use crate::storage::{self, StrategyConfig};

/// Decimal scale of Reflector prices (14 dp) and of the cross-rate this module
/// returns. NAV values a risky leg as `risky_balance * get_safe_price / PRICE_SCALE`.
pub const PRICE_SCALE: i128 = 100_000_000_000_000; // 10^14

/// Reflector asset identifier.
#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(soroban_sdk::Symbol),
}

/// Reflector price quote (USD, 14 dp).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// Minimal Reflector (SEP-40) client surface used by the vault.
/// The trait only feeds the `#[contractclient]` macro (which generates
/// `ReflectorClient`); it is never implemented or called directly.
#[allow(dead_code)]
#[contractclient(name = "ReflectorClient")]
pub trait ReflectorOracle {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
    fn prices(e: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
}

/// Argument of `prices`. The Reflector feed answers with the last price and
/// this number of older records. The older ones make the reference.
/// PARAM: risk parameter, set per deployment.
const DEVIATION_RECORDS: u32 = 6;

/// Fewest usable older records that make a reference.
/// PARAM: risk parameter, set per deployment.
const MIN_REFERENCE_RECORDS: u32 = 3;

/// Oldest record that counts, in seconds before the last price.
/// PARAM: risk parameter, set per deployment.
const REFERENCE_MAX_AGE_SECS: u64 = 3_600;

const _: () = assert!(MIN_REFERENCE_RECORDS >= 1 && MIN_REFERENCE_RECORDS <= DEVIATION_RECORDS);

/// How a last price compares with the mean of its older records. The order is
/// from best to worst: a cross-rate takes the worse status of its two legs.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reference {
    Checked,
    /// Too few usable older records.
    Missing,
    Deviating,
}

/// What the caller does with a price. It decides which status is an error.
#[derive(Clone, Copy)]
pub enum Use {
    /// Deposits, fees, a new epoch, `record_stop`, trades that add risk, and
    /// their preview views.
    Strict,
    /// `withdraw`, `redeem` and `redeem_in_kind`.
    Exit,
    /// A trade into the safe asset.
    DeRisk,
}

impl Reference {
    fn require(self, policy: Use) -> Result<(), VaultError> {
        match (policy, self) {
            (Use::Strict, Reference::Missing) => Err(VaultError::NoPriceHistory),
            (Use::Strict | Use::Exit, Reference::Deviating) => Err(VaultError::OracleDeviation),
            _ => Ok(()),
        }
    }
}

/// Last USD price of one asset, with its status.
#[derive(Clone, Copy)]
struct Leg {
    price: i128,
    reference: Reference,
}

/// The prices of one call. Each asset is read from the oracle one time, checked
/// for the use of the call, and kept. The vault never accepts an
/// executor-supplied price.
pub struct Prices {
    policy: Use,
    worst: Reference,
    base: Address,
    base_leg: Option<Leg>,
    cross: Map<Address, i128>,
}

impl Prices {
    pub fn new(e: &Env, policy: Use) -> Self {
        Prices {
            policy,
            worst: Reference::Checked,
            base: storage::get_asset(e),
            base_leg: None,
            cross: Map::new(e),
        }
    }

    /// True when each price that this call has read is inside the limit of its
    /// reference.
    pub fn all_checked(&self) -> bool {
        self.worst == Reference::Checked
    }

    /// Price of one `asset` unit in the base asset, scaled by [`PRICE_SCALE`].
    /// The base itself is `PRICE_SCALE` (1.0), with no oracle call.
    ///
    /// Reflector quotes in USD, so the price is the cross-rate
    /// `price_asset_usd / price_base_usd` (USD cancels). The config makes sure
    /// that each allowed token has the decimals of the base asset.
    ///
    /// A missing, future, stale or non-positive quote is an error for each
    /// caller: [`VaultError::PriceUnavailable`] or [`VaultError::OracleStale`].
    /// The use of the call decides the rest: [`VaultError::NoPriceHistory`] and
    /// [`VaultError::OracleDeviation`]. The halt is a revert, so it emits no
    /// event.
    pub fn price(&mut self, e: &Env, asset: &Address) -> Result<i128, VaultError> {
        if *asset == self.base {
            return Ok(PRICE_SCALE);
        }
        if let Some(price) = self.cross.get(asset.clone()) {
            return Ok(price);
        }

        let cfg = storage::get_config(e);
        let client = ReflectorClient::new(e, &cfg.reflector_id);
        let asset_leg = read_leg(e, &client, &cfg, asset)?;
        let base_leg = match self.base_leg {
            Some(leg) => leg,
            None => {
                let leg = read_leg(e, &client, &cfg, &self.base)?;
                self.base_leg = Some(leg);
                leg
            }
        };

        let status = asset_leg.reference.max(base_leg.reference);
        status.require(self.policy)?;
        self.worst = self.worst.max(status);

        // Cross-rate: asset-in-base, scaled. USD cancels.
        let cross = asset_leg
            .price
            .checked_mul(PRICE_SCALE)
            .ok_or(VaultError::MathOverflow)?
            / base_leg.price;
        if cross <= 0 {
            return Err(VaultError::PriceUnavailable);
        }
        self.cross.set(asset.clone(), cross);
        Ok(cross)
    }
}

/// Price of `asset` for the `safe_price` view, under the strict use.
pub fn get_safe_price(e: &Env, asset: &Address) -> Result<i128, VaultError> {
    Prices::new(e, Use::Strict).price(e, asset)
}

fn read_leg(
    e: &Env,
    client: &ReflectorClient,
    cfg: &StrategyConfig,
    asset: &Address,
) -> Result<Leg, VaultError> {
    let symbol = cfg
        .asset_symbols
        .get(asset.clone())
        .ok_or(VaultError::PriceUnavailable)?;
    let feed = Asset::Other(symbol);
    // A call that fails or an answer that the vault cannot read is no price.
    let Ok(Ok(Some(last))) = client.try_lastprice(&feed) else {
        return Err(VaultError::PriceUnavailable);
    };
    if age(e.ledger().timestamp(), last.timestamp)? > cfg.staleness {
        return Err(VaultError::OracleStale);
    }
    if last.price <= 0 {
        return Err(VaultError::PriceUnavailable);
    }
    let reference = reference(client, &feed, &last, cfg.deviation_bps)?;
    Ok(Leg {
        price: last.price,
        reference,
    })
}

/// Seconds since `timestamp`. A quote dated after the ledger time has no age.
fn age(now: u64, timestamp: u64) -> Result<u64, VaultError> {
    now.checked_sub(timestamp)
        .ok_or(VaultError::PriceUnavailable)
}

/// Compare `last` with the mean of its usable older records: a positive price,
/// a time before `last`, and not more than `REFERENCE_MAX_AGE_SECS` before it.
fn reference(
    client: &ReflectorClient,
    feed: &Asset,
    last: &PriceData,
    deviation_bps: u32,
) -> Result<Reference, VaultError> {
    // A call that fails or an answer that the vault cannot read is no history.
    let Ok(Ok(Some(records))) = client.try_prices(feed, &DEVIATION_RECORDS) else {
        return Ok(Reference::Missing);
    };
    let mut sum: i128 = 0;
    let mut count: u32 = 0;
    for record in records.try_iter() {
        let Ok(record) = record else {
            return Ok(Reference::Missing);
        };
        if record.price > 0
            && record.timestamp < last.timestamp
            && last.timestamp - record.timestamp <= REFERENCE_MAX_AGE_SECS
        {
            sum = sum
                .checked_add(record.price)
                .ok_or(VaultError::MathOverflow)?;
            count += 1;
        }
    }
    if count < MIN_REFERENCE_RECORDS {
        return Ok(Reference::Missing);
    }
    let mean = sum / count as i128;
    let diff = (last.price - mean).abs();
    let lhs = diff.checked_mul(10_000).ok_or(VaultError::MathOverflow)?;
    let rhs = mean
        .checked_mul(deviation_bps as i128)
        .ok_or(VaultError::MathOverflow)?;
    if lhs > rhs {
        Ok(Reference::Deviating)
    } else {
        Ok(Reference::Checked)
    }
}
