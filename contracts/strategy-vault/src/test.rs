#![cfg(test)]
// Token amounts are written as `<whole>_<7-decimals>` (e.g. 1_000_0000000 =
// 1000.0 at 7 dp); this deliberate grouping trips clippy's digit-grouping lint.
#![allow(clippy::inconsistent_digit_grouping)]

extern crate std;

use crate::errors::VaultError;
use crate::floor::{DeRiskState, EpochState};
use crate::oracle::{Asset, PriceData};
use crate::storage::{
    DataKey, StrategyConfig, INSTANCE_TTL_TARGET, INSTANCE_TTL_THRESHOLD, USER_TTL_TARGET,
    USER_TTL_THRESHOLD,
};
use crate::{events, StrategyVaultContract, StrategyVaultContractArgs, StrategyVaultContractClient};
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{
        storage::Persistent as _, Address as _, AuthorizedFunction, AuthorizedInvocation,
        Deployer as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke,
    },
    token, vec,
    xdr::{ContractEvent, ContractEventBody, ContractEventType, Limits, ScVal, ScVec, WriteXdr},
    Address, BytesN, ContractExecutable, Env, Event, IntoVal, Map, String, Symbol, TryFromVal, Val,
    Vec,
};
use stellar_contract_utils::pausable;

// ---------------------------------------------------------------------------
// Mock Reflector oracle - matches the SEP-40 surface the vault calls
// (lastprice / prices). `prices` has the shape of the real feed: `records + 1`
// records, newest first, one round apart, and the newest equals `lastprice`.
// An unconfigured symbol returns None (→ PriceUnavailable).
// ---------------------------------------------------------------------------

/// Round time of the Reflector feed, in seconds.
const ROUND_SECS: u64 = 300;

#[contract]
pub struct MockReflector;

#[contractimpl]
impl MockReflector {
    /// Configure a symbol's lastprice + timestamp, and the price `hist` of each
    /// older record.
    pub fn set(e: Env, sym: Symbol, price: i128, hist: i128, ts: u64) {
        let mut lp: Map<Symbol, PriceData> =
            e.storage().instance().get(&symbol_short!("LP")).unwrap_or(Map::new(&e));
        let mut h: Map<Symbol, i128> =
            e.storage().instance().get(&symbol_short!("H")).unwrap_or(Map::new(&e));
        lp.set(sym.clone(), PriceData { price, timestamp: ts });
        h.set(sym.clone(), hist);
        e.storage().instance().set(&symbol_short!("LP"), &lp);
        e.storage().instance().set(&symbol_short!("H"), &h);
        let older: Option<Map<Symbol, Option<Vec<PriceData>>>> =
            e.storage().instance().get(&symbol_short!("OLD"));
        if let Some(mut older) = older {
            older.remove(sym);
            e.storage().instance().set(&symbol_short!("OLD"), &older);
        }
    }

    /// Replace the older records of a symbol until the next `set`. `None` means
    /// that the feed has no history for it.
    pub fn set_older(e: Env, sym: Symbol, records: Option<Vec<PriceData>>) {
        let mut older: Map<Symbol, Option<Vec<PriceData>>> = e
            .storage()
            .instance()
            .get(&symbol_short!("OLD"))
            .unwrap_or(Map::new(&e));
        older.set(sym, records);
        e.storage().instance().set(&symbol_short!("OLD"), &older);
    }

    /// Start to count the oracle reads. Until this call a read writes nothing.
    pub fn count_calls(e: Env) {
        e.storage()
            .instance()
            .set(&symbol_short!("CALLS"), &(0u32, 0u32));
    }

    /// The `lastprice` calls and the `prices` calls since `count_calls`.
    pub fn calls(e: Env) -> (u32, u32) {
        e.storage().instance().get(&symbol_short!("CALLS")).unwrap()
    }

    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        count_call(&e, false);
        let sym = match asset {
            Asset::Other(s) => s,
            _ => return None,
        };
        let lp: Map<Symbol, PriceData> = e.storage().instance().get(&symbol_short!("LP"))?;
        lp.get(sym)
    }

    pub fn prices(e: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        count_call(&e, true);
        let sym = match asset {
            Asset::Other(s) => s,
            _ => return None,
        };
        if records == 0 {
            return None;
        }
        let lp: Map<Symbol, PriceData> = e.storage().instance().get(&symbol_short!("LP"))?;
        let last = lp.get(sym.clone())?;
        let custom: Map<Symbol, Option<Vec<PriceData>>> = e
            .storage()
            .instance()
            .get(&symbol_short!("OLD"))
            .unwrap_or(Map::new(&e));
        let older = match custom.get(sym.clone()) {
            Some(replaced) => replaced?,
            None => {
                let h: Map<Symbol, i128> = e.storage().instance().get(&symbol_short!("H"))?;
                let hist = h.get(sym)?;
                let mut older = Vec::new(&e);
                for i in 1..=records {
                    older.push_back(PriceData {
                        price: hist,
                        timestamp: last.timestamp.saturating_sub(i as u64 * ROUND_SECS),
                    });
                }
                older
            }
        };
        let mut out = vec![&e, last];
        for record in older.iter().take(records as usize) {
            out.push_back(record);
        }
        Some(out)
    }
}

fn count_call(e: &Env, history: bool) {
    let key = symbol_short!("CALLS");
    let calls: Option<(u32, u32)> = e.storage().instance().get(&key);
    if let Some((last, older)) = calls {
        let next = if history {
            (last, older + 1)
        } else {
            (last + 1, older)
        };
        e.storage().instance().set(&key, &next);
    }
}

/// Point an already-initialised vault at a mock Reflector, allowlist `risky`,
/// map base→"XLM" / risky→"RSK", and pre-price the base (XLM) at 1.0 USD so a
/// risky USD price equals its base cross-rate directly.
fn point_vault_at_mock(e: &Env, vault_addr: &Address, base: &Address, risky: &Address, mock: &Address) {
    let vault = StrategyVaultContractClient::new(e, vault_addr);
    let mut allowed = Vec::new(e);
    allowed.push_back(base.clone());
    allowed.push_back(risky.clone());
    let mut syms: Map<Address, Symbol> = Map::new(e);
    syms.set(base.clone(), symbol_short!("XLM"));
    syms.set(risky.clone(), symbol_short!("RSK"));
    vault.set_config(&make_config(1_000_000_0000000, 60, allowed, mock.clone(), syms, risky.clone()));
    MockReflectorClient::new(e, mock).set(
        &symbol_short!("XLM"),
        &PRICE_SCALE,
        &PRICE_SCALE,
        &e.ledger().timestamp(),
    );
}

// ---------------------------------------------------------------------------
// Mock DEX router for strategy tests - delivers a configured amount of
// `token_out` on swap (pre-funded with `token_out`). `set_out` configures it.
// ---------------------------------------------------------------------------

#[contract]
pub struct MockRouter;

#[contractimpl]
impl MockRouter {
    pub fn set_out(e: Env, amount: i128) {
        e.storage().instance().set(&symbol_short!("out"), &amount);
    }

    pub fn swap(e: Env, _token_in: Address, token_out: Address, _amount_in: i128, to: Address) -> i128 {
        let out: i128 = e.storage().instance().get(&symbol_short!("out")).unwrap_or(0);
        let me = e.current_contract_address();
        token::Client::new(&e, &token_out).transfer(&me, &to, &out);
        out
    }
}

/// Full fixture for strategy execution: base + risky SAC tokens, a mock oracle,
/// a pre-funded mock router, and an initialised vault (allowlisting both
/// tokens). Ledger time is 100_000 so the first trade clears the cooldown. With
/// a live epoch, the user holds the shares of 1000 base: an epoch needs shares.
struct StratFix {
    base: Address,
    risky: Address,
    router: Address,
    oracle: Address,
    vault: Address,
    op: Address,
    user: Address,
}

fn setup_strategy_with(e: &Env, start_epoch: bool) -> StratFix {
    setup_strategy_with_delay(e, start_epoch, 0)
}

fn setup_strategy_with_delay(e: &Env, start_epoch: bool, restart_delay: u64) -> StratFix {
    e.mock_all_auths();
    e.ledger().set_timestamp(100_000);

    let admin = Address::generate(e);
    let op = Address::generate(e);
    let user = Address::generate(e);

    let base = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let base_sac = token::StellarAssetClient::new(e, &base);
    let risky = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let risky_sac = token::StellarAssetClient::new(e, &risky);

    let oracle = e.register(MockReflector, ());
    let router = e.register(MockRouter, ());

    let mut allowed = Vec::new(e);
    allowed.push_back(base.clone());
    allowed.push_back(risky.clone());
    let mut syms: Map<Address, Symbol> = Map::new(e);
    syms.set(base.clone(), symbol_short!("XLM"));
    syms.set(risky.clone(), symbol_short!("RSK"));
    // Product shape: the base (XLM) is the risky leg, the second token is the
    // safe leg. Tests keep calling it `risky` for its address; the floor is
    // measured in it.
    let mut config = make_config(1_000_000_0000000, 60, allowed, oracle.clone(), syms, risky.clone());
    config.allowed_routers.push_back(router.clone());
    config.restart_delay = restart_delay;
    let vault_addr = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin,
            &base,
            &op,
            &admin,
            &admin,
            &String::from_str(e, "Vault Share"),
            &String::from_str(e, "vSHARE"),
            &config,
            &TEST_DEPOSIT_CAP,
        ),
    );
    let vault = StrategyVaultContractClient::new(e, &vault_addr);

    // Fund the user, and pre-fund the router with both tokens so swaps can pay out.
    base_sac.mint(&user, &100_000_0000000);
    risky_sac.mint(&router, &100_000_0000000);
    base_sac.mint(&router, &100_000_0000000);

    // Base (XLM) priced at 1.0 USD so a token's USD price equals its base cross-rate.
    // The safe token starts at 2.0, so one share is worth 0.5 safe units.
    MockReflectorClient::new(e, &oracle).set(&symbol_short!("XLM"), &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    MockReflectorClient::new(e, &oracle).set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);

    if start_epoch {
        vault.deposit(&user, &1_000_0000000i128, &user);
        vault.start_epoch();
    }

    StratFix { base, risky, router, oracle, vault: vault_addr, op, user }
}

fn setup_strategy(e: &Env) -> StratFix {
    setup_strategy_with(e, true)
}

// ===========================================================================
// Test setup macro - avoids lifetime issues with clients
// ===========================================================================

macro_rules! setup {
    ($e:ident, $token_addr:ident, $sac:ident, $tc:ident,
     $vault_addr:ident, $vault:ident,
     $admin:ident, $op:ident, $user:ident) => {
        let $e = Env::default();
        $e.mock_all_auths();

        #[allow(unused_variables)]
        let $admin = Address::generate(&$e);
        #[allow(unused_variables)]
        let $op = Address::generate(&$e);
        #[allow(unused_variables)]
        let $user = Address::generate(&$e);

        #[allow(unused_variables)]
        let $token_addr = $e.register_stellar_asset_contract_v2($admin.clone()).address();
        #[allow(unused_variables)]
        let $sac = token::StellarAssetClient::new(&$e, &$token_addr);
        #[allow(unused_variables)]
        let $tc = token::Client::new(&$e, &$token_addr);

        let config = base_config(&$e, &$token_addr, 1_000_000_0000000, 60);

        #[allow(unused_variables)]
        let $vault_addr: Address = $e.register(
            StrategyVaultContract,
            StrategyVaultContractArgs::__constructor(
                &$admin,
                &$token_addr,
                &$op,
                &$admin,
                &$admin,
                &String::from_str(&$e, "Vault Share"),
                &String::from_str(&$e, "vSHARE"),
                &config,
                &TEST_DEPOSIT_CAP,
            ),
        );
        let $vault = StrategyVaultContractClient::new(&$e, &$vault_addr);

        // Fund user with 10,000 tokens (7 decimals)
        $sac.mint(&$user, &10_000_0000000);
    };
}

// Deliberate test values. Production values are PARAM: risk parameters, set per deployment.
const TEST_FLOOR_BPS: u32 = 6_000; // 60% of the epoch-start share value is protected
const TEST_LOCKIN_BPS: u32 = 1_900; // the floor rises one step for each 19% gained
const TEST_DEVIATION_BPS: u32 = 500; // 5% lastprice-vs-twap halt threshold
const TEST_STALENESS: u64 = 3_600; // 1h max price age
const TEST_DECIMALS_OFFSET: u32 = 3; // virtual-share offset (hardened over 0)
const TEST_MAX_SLIPPAGE_BPS: u32 = 100; // 1% hard onchain cap vs oracle price
const PRICE_SCALE: i128 = 100_000_000_000_000; // 10^14, oracle price decimals
const TEST_DEPOSIT_CAP: i128 = i128::MAX; // no cap unless a test sets one

/// Build a `StrategyConfig` for tests. Fee bps default to 0 (Tranche-1 inert).
/// Centralised so new config fields don't require touching every call site.
/// `safe_asset` is the token the floor is measured in; it must be in `allowed`.
fn make_config(
    max_trade_size: i128,
    cooldown: u64,
    allowed: Vec<Address>,
    reflector_id: Address,
    asset_symbols: Map<Address, Symbol>,
    safe_asset: Address,
) -> StrategyConfig {
    StrategyConfig {
        max_trade_size,
        cooldown_period: cooldown,
        allowed_routers: Vec::new(allowed.env()),
        allowed_tokens: allowed,
        max_slippage_bps: TEST_MAX_SLIPPAGE_BPS,
        safe_asset,
        floor_bps: TEST_FLOOR_BPS,
        lockin_bps: TEST_LOCKIN_BPS,
        reflector_id,
        asset_symbols,
        deviation_bps: TEST_DEVIATION_BPS,
        staleness: TEST_STALENESS,
        decimals_offset: TEST_DECIMALS_OFFSET,
        mgmt_fee_bps: 0,
        perf_fee_bps: 0,
        entry_fee_bps: 0,
        restart_delay: 0,
    }
}

/// Config of a vault that allows only its base, which is also its safe asset.
fn base_config(e: &Env, base: &Address, max_trade: i128, cooldown: u64) -> StrategyConfig {
    let allowed = vec![e, base.clone()];
    let mut syms = Map::new(e);
    syms.set(base.clone(), symbol_short!("XLM"));
    let reflector = Address::generate(e);
    make_config(max_trade, cooldown, allowed, reflector, syms, base.clone())
}

/// A new Stellar asset contract. It has 7 decimals, like the base of each fixture.
fn new_token(e: &Env) -> Address {
    let issuer = Address::generate(e);
    e.register_stellar_asset_contract_v2(issuer).address()
}

/// Config with fees enabled (base-only allowlist).
fn fee_config(e: &Env, base: &Address, mgmt: u32, perf: u32) -> StrategyConfig {
    let mut cfg = base_config(e, base, 1_000_000_0000000, 60);
    cfg.mgmt_fee_bps = mgmt;
    cfg.perf_fee_bps = perf;
    cfg
}

// ===========================================================================
// Initialization tests
// ===========================================================================

#[test]
fn test_initialization() {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let operator = Address::generate(&e);
    let token_addr = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let config = base_config(&e, &token_addr, 1_000_000_0000000, 60);

    let vault_addr: Address = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin,
            &token_addr,
            &operator,
            &admin,
            &admin,
            &String::from_str(&e, "Vault Share"),
            &String::from_str(&e, "vSHARE"),
            &config,
            &TEST_DEPOSIT_CAP,
        ),
    );
    let vault = StrategyVaultContractClient::new(&e, &vault_addr);

    assert_eq!(vault.name(), String::from_str(&e, "Vault Share"));
    assert_eq!(vault.symbol(), String::from_str(&e, "vSHARE"));
    // The 7 decimals of the asset plus the offset of 3.
    assert_eq!(vault.decimals(), 10);
    assert_eq!(vault.total_supply(), 0);
    assert_eq!(vault.asset(), token_addr);
    assert_eq!(vault.get_admin(), admin);
    assert_eq!(vault.get_operator(), operator);
}

#[test]
fn test_deployed_vault_cannot_be_initialized_again() {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let attacker = Address::generate(&e);
    let token_addr = e.register_stellar_asset_contract_v2(admin.clone()).address();

    let config = base_config(&e, &token_addr, 1_000_000_0000000, 60);
    let name = String::from_str(&e, "VS");

    let vault_addr: Address = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin,
            &token_addr,
            &admin,
            &admin,
            &admin,
            &name,
            &name,
            &config,
            &TEST_DEPOSIT_CAP,
        ),
    );
    let vault = StrategyVaultContractClient::new(&e, &vault_addr);

    for func in ["initialize", "__constructor"] {
        let args: Vec<soroban_sdk::Val> = (
            attacker.clone(),
            token_addr.clone(),
            attacker.clone(),
            attacker.clone(),
            attacker.clone(),
            name.clone(),
            name.clone(),
            config.clone(),
            TEST_DEPOSIT_CAP,
        )
            .into_val(&e);
        let result = e.try_invoke_contract::<(), soroban_sdk::Error>(
            &vault_addr,
            &Symbol::new(&e, func),
            args,
        );
        assert!(result.is_err(), "{func} must not be callable");
    }
    assert_eq!(vault.get_admin(), admin);
    assert_eq!(vault.get_operator(), admin);
}

// ===========================================================================
// Deposit tests
// ===========================================================================

#[test]
fn test_first_deposit() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let shares = vault.deposit(&user, &1_000_0000000i128, &user);
    assert!(shares > 0);
    assert_eq!(vault.balance(&user), shares);
    assert_eq!(vault.total_supply(), shares);
    assert_eq!(vault.total_assets(), 1_000_0000000);
}

#[test]
fn test_second_deposit_proportional() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let user2 = Address::generate(&e);
    sac.mint(&user2, &10_000_0000000);

    let shares1 = vault.deposit(&user, &1_000_0000000i128, &user);
    let shares2 = vault.deposit(&user2, &1_000_0000000i128, &user2);

    // Due to virtual offset, shares2 might be slightly different but very close
    let diff = (shares1 - shares2).abs();
    assert!(diff <= 1, "shares should be approximately equal");
    assert_eq!(vault.total_assets(), 2_000_0000000);
}

#[test]
fn test_deposit_different_receiver() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let receiver = Address::generate(&e);

    let shares = vault.deposit(&user, &500_0000000i128, &receiver);
    assert_eq!(vault.balance(&receiver), shares);
    assert_eq!(vault.balance(&user), 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #10)")]
fn test_deposit_zero_fails() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.deposit(&user, &0i128, &user);
}

#[test]
#[should_panic(expected = "Error(Contract, #10)")]
fn test_deposit_negative_fails() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.deposit(&user, &-100i128, &user);
}

// ===========================================================================
// Withdraw tests
// ===========================================================================

#[test]
fn test_withdraw_full() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let balance_before = tc.balance(&user);
    let max_w = vault.max_withdraw(&user);
    vault.withdraw(&user, &max_w, &user);

    let balance_after = tc.balance(&user);
    assert_eq!(balance_after - balance_before, max_w);
    assert_eq!(vault.balance(&user), 0);
}

#[test]
fn test_withdraw_partial() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let balance_before = tc.balance(&user);
    vault.withdraw(&user, &500_0000000i128, &user);
    let balance_after = tc.balance(&user);

    assert_eq!(balance_after - balance_before, 500_0000000);
    assert!(vault.balance(&user) > 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #12)")]
fn test_withdraw_exceeds_balance_fails() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &100_0000000i128, &user);
    vault.withdraw(&user, &200_0000000i128, &user);
}

// ===========================================================================
// Redeem tests
// ===========================================================================

#[test]
fn test_redeem_all_shares() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);
    let shares = vault.balance(&user);

    let balance_before = tc.balance(&user);
    let assets = vault.redeem(&user, &shares, &user);
    let balance_after = tc.balance(&user);

    assert_eq!(balance_after - balance_before, assets);
    assert_eq!(vault.balance(&user), 0);
    assert_eq!(vault.total_supply(), 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #14)")]
fn test_redeem_zero_fails() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.deposit(&user, &1_000_0000000i128, &user);
    vault.redeem(&user, &0i128, &user);
}

// ===========================================================================
// Preview & conversion tests
// ===========================================================================

#[test]
fn test_preview_deposit_matches_deposit() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let amount = 1_000_0000000i128;
    let preview = vault.preview_deposit(&amount);
    let actual = vault.deposit(&user, &amount, &user);
    assert_eq!(preview, actual);
}

#[test]
fn test_preview_withdraw_rounds_up() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let assets = 500_0000000i128;
    let preview_w = vault.preview_withdraw(&assets);
    let preview_d = vault.preview_deposit(&assets);

    // preview_withdraw rounds UP so it should be >= preview_deposit
    assert!(preview_w >= preview_d);
}

#[test]
fn test_convert_roundtrip() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let assets = 500_0000000i128;
    let shares = vault.convert_to_shares(&assets);
    let back = vault.convert_to_assets(&shares);

    // Rounding down both ways - back should be <= original
    assert!(back <= assets);
    // But very close (within 1 unit)
    assert!(assets - back <= 1);
}

// ===========================================================================
// SEP-41 share token tests
// ===========================================================================

#[test]
fn test_share_transfer() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let user2 = Address::generate(&e);

    vault.deposit(&user, &1_000_0000000i128, &user);
    let shares = vault.balance(&user);
    let half = shares / 2;

    vault.transfer(&user, &user2, &half);

    assert_eq!(vault.balance(&user), shares - half);
    assert_eq!(vault.balance(&user2), half);
}

#[test]
fn test_approve_and_transfer_from() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let spender = Address::generate(&e);
    let recipient = Address::generate(&e);

    vault.deposit(&user, &1_000_0000000i128, &user);
    let shares = vault.balance(&user);
    let amount = shares / 4;

    vault.approve(&user, &spender, &amount, &10000u32);
    assert_eq!(vault.allowance(&user, &spender), amount);

    vault.transfer_from(&spender, &user, &recipient, &amount);

    assert_eq!(vault.balance(&recipient), amount);
    assert_eq!(vault.balance(&user), shares - amount);
    assert_eq!(vault.allowance(&user, &spender), 0);
}

// ===========================================================================
// User Exit Guarantee tests
// ===========================================================================

#[test]
fn test_withdraw_always_available() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let max_w = vault.max_withdraw(&user);
    assert!(max_w > 0);

    vault.withdraw(&user, &max_w, &user);
    assert_eq!(vault.balance(&user), 0);
}

#[test]
fn test_multiple_users_withdraw_independently() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let user2 = Address::generate(&e);
    sac.mint(&user2, &10_000_0000000);

    vault.deposit(&user, &1_000_0000000i128, &user);
    vault.deposit(&user2, &2_000_0000000i128, &user2);

    // user withdraws
    let max_w1 = vault.max_withdraw(&user);
    vault.withdraw(&user, &max_w1, &user);
    assert_eq!(vault.balance(&user), 0);

    // user2 can still withdraw independently
    let max_w2 = vault.max_withdraw(&user2);
    assert!(max_w2 > 0);
    vault.withdraw(&user2, &max_w2, &user2);
    assert_eq!(vault.balance(&user2), 0);
}

// ===========================================================================
// Strategy negative tests
// ===========================================================================

#[test]
#[should_panic(expected = "Error(Contract, #20)")]
fn test_strategy_unauthorized_caller() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let router = Address::generate(&e);

    vault.deposit(&user, &1_000_0000000i128, &user);

    // user is not the operator - should fail
    vault.execute_strategy(
        &user, &router, &token_addr, &token_addr,
        &100_0000000i128, &90_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #21)")]
fn test_strategy_non_whitelisted_token() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let router = Address::generate(&e);
    let bad_token = Address::generate(&e);

    vault.deposit(&user, &1_000_0000000i128, &user);

    // bad_token is not in allowed_tokens
    vault.execute_strategy(
        &op, &router, &token_addr, &bad_token,
        &100_0000000i128, &90_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #22)")]
fn test_strategy_trade_size_exceeded() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let router = Address::generate(&e);

    // Allowlist the router so the trade-size cap is the check under test.
    let mut cfg = vault.get_config();
    cfg.allowed_routers.push_back(router.clone());
    vault.set_config(&cfg);

    vault.deposit(&user, &1_000_0000000i128, &user);

    // Exceed max trade size (default 1,000,000 tokens)
    vault.execute_strategy(
        &op, &router, &token_addr, &token_addr,
        &2_000_000_0000000i128, &1_000_000_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

/// A trade of zero or less is refused before any token moves.
#[test]
fn test_strategy_refuses_a_trade_of_zero_or_less() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let base = token::Client::new(&e, &f.base);
    let held = base.balance(&f.vault);
    let refused = Err(VaultError::TradeSizeExceeded);
    for amount in [0, -1, i128::MIN] {
        assert_eq!(de_risk(&e, &f, amount, 0), refused);
        assert_eq!(add_risk(&e, &f, amount, 0), refused);
    }
    assert_eq!(base.balance(&f.vault), held);
    assert_eq!(vault.get_nonce(), 0);
}

// ===========================================================================
// Inflation attack resistance
// ===========================================================================

#[test]
fn test_virtual_offset_prevents_inflation_attack() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    // Attacker deposits a tiny amount
    let attacker = Address::generate(&e);
    sac.mint(&attacker, &10_000_0000000);

    let attacker_shares = vault.deposit(&attacker, &1i128, &attacker);
    assert!(attacker_shares > 0);

    // Even if attacker could donate directly to the vault (inflating total_assets),
    // the virtual offset ensures the victim still gets meaningful shares.
    // We simulate by having attacker donate to vault address directly.
    tc.transfer(&attacker, &vault_addr, &1_000_0000000i128);

    // Victim deposits - should still get a non-trivial share amount
    let victim = Address::generate(&e);
    sac.mint(&victim, &10_000_0000000);
    let victim_shares = vault.deposit(&victim, &1_000_0000000i128, &victim);
    assert!(victim_shares > 0, "victim must receive shares despite donation attack");
}

// ===========================================================================
// Admin tests
// ===========================================================================

#[test]
fn test_set_operator() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_op = Address::generate(&e);

    vault.set_operator(&new_op);
    assert_eq!(vault.get_operator(), new_op);
}

#[test]
fn test_update_config() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);

    let new_config = base_config(&e, &token_addr, 500_0000000, 120);

    vault.set_config(&new_config);
    let stored = vault.get_config();
    assert_eq!(stored.max_trade_size, 500_0000000);
    assert_eq!(stored.cooldown_period, 120);
    assert_eq!(stored.mgmt_fee_bps, 0);
    assert_eq!(stored.perf_fee_bps, 0);
}

// ===========================================================================
// Mint tests
// ===========================================================================

#[test]
fn test_mint_shares() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let balance_before = tc.balance(&user);
    let target_shares = 500_0000000i128;
    let assets_paid = vault.mint(&user, &target_shares, &user);

    assert_eq!(vault.balance(&user), target_shares);
    assert!(assets_paid > 0);
    let balance_after = tc.balance(&user);
    assert_eq!(balance_before - balance_after, assets_paid);
}

// ===========================================================================
// Strategy execution tests (A3/A4/B4/B5) - full execute_strategy: nonce,
// deadline, cooldown, slippage, floor guardrail, NAV invariant, event.
// ===========================================================================

/// B5 - the decisive empirical invariant: a swap at the fair (oracle) price
/// leaves NAV - and therefore share price (supply unchanged) - unchanged.
/// Converting base→risky at fair value neither creates nor destroys value.
/// If NAV jumps, the risky leg is being double-counted or mis-priced.
#[test]
fn test_strategy_fair_swap_preserves_nav() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    let supply = vault.total_supply();
    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64); // 1 risky = 2 base

    let nav_before = vault.total_assets();

    // Swap 100 base → 50 risky (fair: 100 / 2).
    let amount_in = 100_0000000i128;
    let fair_out = amount_in / 2;
    router.set_out(&fair_out);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &amount_in, &fair_out, &0u64, &200_000u64, &Vec::new(&e),
    );

    assert_eq!(vault.total_supply(), supply, "supply must not change on a swap");
    assert_eq!(
        vault.total_assets(),
        nav_before,
        "fair-price swap must preserve NAV (and thus share price)"
    );
    assert_eq!(vault.get_nonce(), 1, "nonce must increment on success");
}

#[test]
fn test_strategy_emits_event() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    let amount_in = 100_0000000i128;
    let out = amount_in / 2;
    router.set_out(&out);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &amount_in, &out, &0u64, &200_000u64, &Vec::new(&e),
    );

    let vault_events = e.events().all().filter_by_contract(&f.vault);
    assert_eq!(
        vault_events,
        std::vec![events::StrategyExecuted {
            operator: f.op.clone(),
            nonce: 0,
            token_in: f.base.clone(),
            token_out: f.risky.clone(),
            amount_in,
            amount_out: out,
            nav_before: 1_000_0000000,
            nav_after: 1_000_0000000,
        }
        .to_xdr(&e, &f.vault)],
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #24)")] // SlippageExceeded
fn test_strategy_slippage_rejected() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    router.set_out(&40_0000000i128); // delivers 40 < min 50
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &50_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

/// A compromised operator must not be able to route through a contract of
/// their own: the venue (router) is allowlisted like the tokens are.
#[test]
#[should_panic(expected = "Error(Contract, #29)")] // RouterNotAllowed
fn test_strategy_unlisted_router_rejected() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);

    // Registered and funded, but never allowlisted in the config.
    let rogue_router = e.register(MockRouter, ());
    MockRouterClient::new(&e, &rogue_router).set_out(&50_0000000i128);
    vault.execute_strategy(
        &f.op, &rogue_router, &f.base, &f.risky, &100_0000000i128, &50_0000000i128, &0u64,
        &200_000u64, &Vec::new(&e),
    );
}

/// The oracle slippage cap is a protocol bound the operator cannot loosen: a
/// colluding `min_amount_out` of 1 must not let a bad fill through. Fair out
/// is 50 (oracle: 1 risky = 2 base); the router delivers 40 (-20%), far past
/// the 1% cap.
#[test]
#[should_panic(expected = "Error(Contract, #43)")] // SlippageCapExceeded
fn test_strategy_oracle_slippage_cap_rejected() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    router.set_out(&40_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &1i128, &0u64, &200_000u64,
        &Vec::new(&e),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #23)")] // CooldownNotElapsed
fn test_strategy_cooldown_rejected() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    let out = 50_0000000i128;
    router.set_out(&out);
    // First trade succeeds (sets last_trade_time = 100_000, nonce → 1).
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &out, &0u64, &200_000u64, &Vec::new(&e),
    );
    // Second trade at the same ledger time is inside the 60s cooldown.
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &out, &1u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #26)")] // NonceMismatch
fn test_strategy_nonce_replay_rejected() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    let out = 50_0000000i128;
    router.set_out(&out);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &out, &0u64, &200_000u64, &Vec::new(&e),
    );
    // Replaying nonce 0 (now expecting 1) is rejected before any other check.
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &out, &0u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #27)")] // DeadlineExpired
fn test_strategy_deadline_expired() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    router.set_out(&50_0000000i128);
    // Deadline 50_000 is before the current ledger time (100_000).
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &50_0000000i128, &0u64, &50_000u64, &Vec::new(&e),
    );
}

/// With `decimals_offset` 3 one share is 0.001 base. The safe token is 2.0 base
/// at the start, so one share is worth 0.0005 safe units, and the floor is 60%
/// of that. Values are scaled by PRICE_SCALE like the contract returns them.
const SHARE_START: i128 = PRICE_SCALE / 1_000 / 2;
const FLOOR_START: i128 = SHARE_START * 6 / 10;

#[test]
fn test_epoch_starts_at_the_baseline_share_value() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);

    let epoch = vault.get_epoch();
    assert!(epoch.active);
    assert_eq!(epoch.initial, SHARE_START);
    assert_eq!(epoch.hwm, SHARE_START);
    assert_eq!(epoch.floor, FLOOR_START);

    // A fair deposit does not move the share value.
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    assert_eq!(vault.share_value_safe(), SHARE_START);
    assert!(!vault.strategy_stopped());
}

#[test]
#[should_panic(expected = "Error(Contract, #45)")] // EpochNotStarted
fn test_strategy_refused_before_an_epoch_starts() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let router = MockRouterClient::new(&e, &f.router);

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    router.set_out(&50_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &50_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
fn test_strategy_de_risk_always_passes_the_floor() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let router = MockRouterClient::new(&e, &f.router);

    // Sell 900 of 1000 base for the safe token (fair: 450). The old allocation
    // floor would have refused this; the value floor welcomes it.
    router.set_out(&450_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &900_0000000i128, &450_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
    assert_eq!(vault.get_nonce(), 1);
    assert_eq!(vault.share_value_safe(), SHARE_START, "a fair swap keeps the share value");
}

#[test]
fn test_strategy_floor_breached() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // Hold 798.8 base and 100.6 safe after a fair swap.
    assert_eq!(de_risk(&e, &f, 201_2000000, 100_6000000), Ok(()));

    // The market falls: the safe token now costs 4.0 base. The value is
    // 798.8 / 4 + 100.6 = 300.3 safe for the 1000 base deposited, floor 300.
    let rsk = symbol_short!("RSK");
    oracle.set(&rsk, &(4 * PRICE_SCALE), &(4 * PRICE_SCALE), &100_000u64);
    e.ledger().set_timestamp(100_100);
    assert!(!vault.strategy_stopped());

    // Add risk with a fill 0.5% under the oracle price, inside the cap of 1%:
    // 100 safe buy 398 base, not 400. Value after = 1196.8 / 4 + 0.6 = 299.8.
    let breach = add_risk(&e, &f, 100_0000000, 398_0000000);
    assert_eq!(breach, Err(VaultError::FloorBreached));
    // The same trade at the oracle price keeps the value over the floor.
    assert_eq!(add_risk(&e, &f, 100_0000000, 400_0000000), Ok(()));
}

#[test]
#[should_panic(expected = "Error(Contract, #44)")] // StrategyStopped
fn test_strategy_stopped_refuses_more_risk() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    // 800 base and 100 safe after a fair swap.
    router.set_out(&100_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &200_0000000i128, &100_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
    // Crash: the safe token costs 5.0 base. Value = 800/5 + 100 = 260 safe <= floor 300.
    oracle.set(&symbol_short!("RSK"), &(5 * PRICE_SCALE), &(5 * PRICE_SCALE), &100_000u64);
    assert!(vault.strategy_stopped());
    // Buying base with the safe token adds risk: refused.
    e.ledger().set_timestamp(100_100);
    router.set_out(&50_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.risky, &f.base, &10_0000000i128, &1i128, &1u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
fn test_strategy_stopped_still_allows_de_risk() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    // Crash before any trade: the safe token costs 5.0 base, value 200 safe <= floor 300.
    oracle.set(&symbol_short!("RSK"), &(5 * PRICE_SCALE), &(5 * PRICE_SCALE), &100_000u64);
    assert!(vault.strategy_stopped());
    // Selling base for the safe token is still allowed: the vault protects what is left.
    router.set_out(&100_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &500_0000000i128, &100_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
    assert_eq!(vault.get_nonce(), 1);
}

#[test]
fn test_floor_ratchets_up_and_never_down() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    // The market rallies: the safe token costs 1.25 base, so one share (1 base) is worth 0.8 safe.
    // That is +60% over the start of 0.5: three lock-in steps of 19% (0.095 each).
    oracle.set(&symbol_short!("RSK"), &(PRICE_SCALE * 5 / 4), &(PRICE_SCALE * 5 / 4), &100_000u64);
    // Any trade runs the ratchet. Sell 100 base for 80 safe (fair).
    router.set_out(&80_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &80_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
    let epoch = vault.get_epoch();
    let expected_floor = SHARE_START * (6_000 + 3 * 1_900) / 10_000; // 0.5 x 1.17 = 0.585
    assert_eq!(epoch.floor, expected_floor);
    assert_eq!(epoch.hwm, SHARE_START * 8 / 5); // 0.0008 safe per share

    // The market falls back: the safe token costs 2.0 base again. The floor stays.
    oracle.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    e.ledger().set_timestamp(100_100);
    router.set_out(&50_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &100_0000000i128, &50_0000000i128, &1u64, &200_000u64, &Vec::new(&e),
    );
    assert_eq!(vault.get_epoch().floor, expected_floor, "the floor never comes down");
}

#[test]
#[should_panic(expected = "Error(Contract, #46)")] // EpochActive
fn test_start_epoch_refused_while_live() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.start_epoch();
}

#[test]
fn test_start_epoch_allowed_after_a_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    oracle.set(&symbol_short!("RSK"), &(5 * PRICE_SCALE), &(5 * PRICE_SCALE), &100_000u64);
    assert!(vault.strategy_stopped());
    vault.record_stop();

    // A new epoch starts from the current value, 0.0002, with a floor of 60% of it.
    let epoch = vault.start_epoch();
    assert_eq!(epoch.initial, SHARE_START * 2 / 5); // 0.0002 safe per share
    assert_eq!(epoch.floor, SHARE_START * 2 / 5 * 6 / 10);
    assert!(!vault.strategy_stopped());
}

// ---------------------------------------------------------------------------
// Exit after the stop rule: `redeem_in_kind`, closed deposits, fees first.
// ---------------------------------------------------------------------------

/// The holder deposits 1000 base, and the vault holds 800 base and 100 safe. A
/// crash to 5.0 base per safe token puts the value (260 safe) under the floor
/// (300), and anyone records the stop.
fn stopped_vault<'a>(e: &'a Env, f: &StratFix) -> StrategyVaultContractClient<'a> {
    let vault = under_the_floor(e, f);
    vault.record_stop();
    vault
}

/// `stopped_vault` with no recorded stop.
fn under_the_floor<'a>(e: &'a Env, f: &StratFix) -> StrategyVaultContractClient<'a> {
    let vault = StrategyVaultContractClient::new(e, &f.vault);
    MockRouterClient::new(e, &f.router).set_out(&100_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &200_0000000i128, &100_0000000i128, &0u64, &200_000u64, &Vec::new(e),
    );
    MockReflectorClient::new(e, &f.oracle).set(
        &symbol_short!("RSK"),
        &(5 * PRICE_SCALE),
        &(5 * PRICE_SCALE),
        &100_000u64,
    );
    assert!(vault.strategy_stopped());
    vault
}

/// Turn on a management fee of 1% a year, paid to a new recipient.
fn enable_management_fee(e: &Env, vault: &StrategyVaultContractClient) -> Address {
    let recipient = Address::generate(e);
    vault.set_fee_recipient(&recipient);
    let mut cfg = vault.get_config();
    cfg.mgmt_fee_bps = 100;
    vault.set_config(&cfg);
    recipient
}

/// Move the ledger to `at`, and publish fresh prices at that time.
fn advance_with_prices(e: &Env, f: &StratFix, at: u64, safe_price: i128) {
    e.ledger().set_timestamp(at);
    let oracle = MockReflectorClient::new(e, &f.oracle);
    oracle.set(&symbol_short!("XLM"), &PRICE_SCALE, &PRICE_SCALE, &at);
    oracle.set(&symbol_short!("RSK"), &safe_price, &safe_price, &at);
}

#[test]
fn test_redeem_in_kind_pays_each_token_after_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let receiver = Address::generate(&e);

    let shares = vault.balance(&f.user);
    let half = shares / 2;
    // The virtual offset stays in the divisor, so each amount rounds down.
    let supply = shares + 10_i128.pow(TEST_DECIMALS_OFFSET);
    let base_out = 800_0000000i128 * half / supply;
    let safe_out = 100_0000000i128 * half / supply;

    let payout = vault.redeem_in_kind(&f.user, &half, &receiver);

    assert_eq!(payout, vec![&e, (f.base.clone(), base_out), (f.risky.clone(), safe_out)]);
    assert_eq!(token::Client::new(&e, &f.base).balance(&receiver), base_out);
    assert_eq!(token::Client::new(&e, &f.risky).balance(&receiver), safe_out);
    assert_eq!(vault.balance(&f.user), shares - half);
    assert_eq!(vault.total_supply(), shares - half);
}

#[test]
fn test_redeem_in_kind_reports_the_share_value_in_the_withdraw_event() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);

    let shares = vault.balance(&f.user) / 2;
    let value = vault.preview_redeem(&shares);
    vault.redeem_in_kind(&f.user, &shares, &f.user);

    let vault_events = e.events().all().filter_by_contract(&f.vault);
    assert_eq!(
        vault_events,
        std::vec![events::Withdraw {
            owner: f.user.clone(),
            receiver: f.user.clone(),
            assets: value,
            shares,
        }
        .to_xdr(&e, &f.vault)],
    );
}

#[test]
fn test_redeem_in_kind_leaves_the_other_holder_whole() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let other = Address::generate(&e);
    token::StellarAssetClient::new(&e, &f.base).mint(&other, &1_000_0000000i128);
    StrategyVaultContractClient::new(&e, &f.vault).deposit(&other, &1_000_0000000i128, &other);
    let vault = stopped_vault(&e, &f);
    let base = token::Client::new(&e, &f.base);
    let safe = token::Client::new(&e, &f.risky);
    let receiver = Address::generate(&e);
    let value_before = vault.share_value_safe();

    vault.redeem_in_kind(&f.user, &vault.balance(&f.user), &receiver);
    assert!(vault.share_value_safe() >= value_before, "an exit never lowers the value of the others");

    let other_receiver = Address::generate(&e);
    vault.redeem_in_kind(&other, &vault.balance(&other), &other_receiver);
    assert!(base.balance(&other_receiver) >= base.balance(&receiver));
    assert!(safe.balance(&other_receiver) >= safe.balance(&receiver));
    assert_eq!(vault.total_supply(), 0);
}

#[test]
fn test_redeem_in_kind_stays_open_during_a_pause() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.pause(&vault.get_admin());

    vault.redeem_in_kind(&f.user, &vault.balance(&f.user), &f.user);
    assert_eq!(vault.balance(&f.user), 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #14)")] // InvalidRedeemAmount
fn test_redeem_in_kind_refuses_zero_shares() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.redeem_in_kind(&f.user, &0i128, &f.user);
}

#[test]
#[should_panic(expected = "Error(Contract, #14)")] // InvalidRedeemAmount
fn test_redeem_in_kind_refuses_shares_too_small_to_pay() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.redeem_in_kind(&f.user, &1i128, &f.user);
}

#[test]
#[should_panic(expected = "Error(Contract, #12)")] // InsufficientShares
fn test_redeem_in_kind_refuses_more_than_the_balance() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.redeem_in_kind(&f.user, &(vault.balance(&f.user) + 1), &f.user);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn test_redeem_in_kind_needs_the_owner_signature() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let shares = vault.balance(&f.user);
    let thief = Address::generate(&e);
    e.set_auths(&[]);
    vault.redeem_in_kind(&f.user, &shares, &thief);
}

#[test]
#[should_panic(expected = "Error(Contract, #44)")] // StrategyStopped
fn test_deposit_refused_during_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.deposit(&f.user, &1_0000000i128, &f.user);
}

#[test]
#[should_panic(expected = "Error(Contract, #44)")] // StrategyStopped
fn test_mint_refused_during_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.mint(&f.user, &1_0000000i128, &f.user);
}

#[test]
fn test_deposit_reopens_after_a_new_epoch() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    vault.start_epoch();
    assert!(!vault.strategy_stopped());
    assert!(vault.deposit(&f.user, &1_0000000i128, &f.user) > 0);
}

#[test]
fn test_deposit_collects_the_pending_fees_first() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let recipient = enable_management_fee(&e, &vault);

    advance_with_prices(&e, &f, 100_000 + 31_536_000, 2 * PRICE_SCALE);
    vault.deposit(&f.user, &1_0000000i128, &f.user);

    assert!(vault.balance(&recipient) > 0, "the deposit minted the fee shares");
    // The fee clock restarted, so this ledger has nothing more to charge.
    assert_eq!(vault.collect_fees(), (0, 0));
}

#[test]
#[should_panic(expected = "Error(Contract, #44)")] // StrategyStopped
fn test_deposit_refused_when_the_pending_fee_reaches_the_floor() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    enable_management_fee(&e, &vault);

    // 1000 base at 3.33 base per safe token: 300.3 safe, just over the floor of 300.
    advance_with_prices(&e, &f, 100_000 + 31_536_000, PRICE_SCALE * 333 / 100);
    assert!(!vault.strategy_stopped());

    // One year of fees (1%) takes the value to about 297.3, under the floor.
    vault.deposit(&f.user, &1_0000000i128, &f.user);
}

#[test]
#[should_panic(expected = "Error(Contract, #46)")] // EpochActive
fn test_config_refuses_a_new_safe_asset_while_the_epoch_is_live() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    // The base is allowlisted, so only the live epoch can refuse this.
    let mut cfg = vault.get_config();
    cfg.safe_asset = f.base.clone();
    vault.set_config(&cfg);
}

#[test]
fn test_config_accepts_a_new_safe_asset_before_any_epoch() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let mut cfg = vault.get_config();
    cfg.safe_asset = f.base.clone();
    vault.set_config(&cfg);
    assert_eq!(vault.get_config().safe_asset, f.base);
}

#[test]
#[should_panic(expected = "Error(Contract, #21)")] // TokenNotAllowed
fn test_config_refuses_a_safe_asset_outside_the_allowlist() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let mut cfg = vault.get_config();
    cfg.safe_asset = Address::generate(&e);
    vault.set_config(&cfg);
}

#[test]
fn test_preview_mint_rounds_up() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    vault.deposit(&user, &1_000_0000000i128, &user);

    let shares = 100_0000000i128;
    let preview = vault.preview_mint(&shares);
    let preview_redeem = vault.preview_redeem(&shares);

    // preview_mint rounds UP (user pays more), preview_redeem rounds DOWN
    assert!(preview >= preview_redeem);
}

// ===========================================================================
// Fee tests - management (1%/yr) + performance (20% over high-water mark).
// Fees are paid as shares minted to the fee recipient.
// ===========================================================================

#[test]
fn test_management_fee_accrues() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    // Enable 1% mgmt / 20% perf; route fees to a dedicated recipient.
    vault.set_config(&fee_config(&e, &token_addr, 100, 2000));
    let recipient = Address::generate(&e);
    vault.set_fee_recipient(&recipient);

    vault.deposit(&user, &1_000_0000000i128, &user); // NAV 1000; share price == HWM (no profit)
    let supply_before = vault.total_supply();

    // Advance exactly one year → management fee = 1% of NAV.
    e.ledger().set_timestamp(31_536_000);
    let (mgmt, perf) = vault.collect_fees();
    assert_eq!(perf, 0, "no profit → no perf fee");
    assert_eq!(mgmt, 10_0000000, "mgmt fee = 1% of 1000 = 10");

    // ~1% of the pre-fee supply is minted to the recipient.
    let recip = vault.balance(&recipient);
    let expected = supply_before / 100;
    assert!(recip > 0, "recipient must receive mgmt-fee shares");
    let diff = (recip - expected).abs();
    assert!(diff * 100 < expected, "mgmt fee ≈ 1% of supply (got {}, exp {})", recip, expected);
}

#[test]
fn test_performance_fee_and_high_water_mark() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.set_config(&fee_config(&e, &token_addr, 100, 2000));
    let recipient = Address::generate(&e);
    vault.set_fee_recipient(&recipient);

    vault.deposit(&user, &1_000_0000000i128, &user); // NAV 1000; share price == HWM
    let supply_before = vault.total_supply();

    // Simulate +200 XLM yield by donating base directly to the vault (NAV → 1200).
    // Time is not advanced, so the management fee is ~0 (isolates perf).
    tc.transfer(&user, &vault_addr, &200_0000000i128);

    let (mgmt, perf) = vault.collect_fees();
    assert_eq!(mgmt, 0, "no time elapsed → no mgmt fee");
    assert_eq!(perf, 40_0000000, "perf fee = 20% of 200 profit = 40");

    // ~40 XLM worth of shares minted (≈ perf_fee * supply / NAV).
    let recip1 = vault.balance(&recipient);
    let expected1 = 40_0000000i128 * supply_before / 1_200_0000000i128;
    assert!(recip1 > 0, "recipient must receive perf-fee shares");
    let diff1 = (recip1 - expected1).abs();
    assert!(diff1 * 50 < expected1, "perf fee ≈ 20% of profit (got {}, exp {})", recip1, expected1);

    // HWM ratcheted up → a second collect with no new profit charges no perf fee.
    let (_, perf2) = vault.collect_fees();
    assert_eq!(perf2, 0, "HWM prevents charging the same gain twice");
}

// ===========================================================================
// Event emission tests (A1) - schema locked in events.rs / README Appendix A.
// Each asserts the EXACT vault-emitted event sequence (filter_by_contract),
// which also proves internal helpers never double-emit.
// ===========================================================================

#[test]
fn test_event_deposit_emitted() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let assets = 1_000_0000000i128;
    let shares = vault.deposit(&user, &assets, &user);

    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![events::Deposit {
            from: user.clone(),
            receiver: user.clone(),
            assets,
            shares,
        }
        .to_xdr(&e, &vault_addr)],
    );
}

#[test]
fn test_event_withdraw_emitted() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let assets = 1_000_0000000i128;
    vault.deposit(&user, &assets, &user);
    let w_assets = 400_0000000i128;
    let burned = vault.withdraw(&user, &w_assets, &user);

    // `all()` returns events from the most recent invocation (the withdraw).
    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![events::Withdraw {
            owner: user.clone(),
            receiver: user.clone(),
            assets: w_assets,
            shares: burned,
        }
        .to_xdr(&e, &vault_addr)],
    );
}

#[test]
fn test_event_transfer_emitted() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let user2 = Address::generate(&e);

    let assets = 1_000_0000000i128;
    let shares = vault.deposit(&user, &assets, &user);
    let half = shares / 2;
    vault.transfer(&user, &user2, &half);

    // `all()` returns events from the most recent invocation (the transfer).
    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![events::Transfer {
            from: user.clone(),
            to: user2.clone(),
            amount: half,
        }
        .to_xdr(&e, &vault_addr)],
    );
}

#[test]
fn test_event_approve_emitted() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let spender = Address::generate(&e);

    vault.approve(&user, &spender, &500i128, &10_000u32);

    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![events::Approve {
            from: user.clone(),
            spender: spender.clone(),
            amount: 500,
            expiration_ledger: 10_000,
        }
        .to_xdr(&e, &vault_addr)],
    );
}

// ===========================================================================
// Oracle tests (B2) - Reflector via mock. Cross-rate (risky-in-base via USD),
// staleness guard, and lastprice-vs-recent-prices deviation breaker
// (revert-on-trip). point_vault_at_mock pre-prices the base (XLM) at 1.0 USD,
// so a risky USD price equals its base cross-rate directly.
// OracleStale = #40, OracleDeviation = #41, PriceUnavailable = #42.
// ===========================================================================

#[test]
fn test_oracle_base_is_unit() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    // The base asset priced in the base is exactly 1.0 (no oracle call).
    assert_eq!(vault.safe_price(&token_addr), PRICE_SCALE);
}

#[test]
fn test_oracle_returns_cross_rate() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    // risky at 2.0 USD, base (XLM) at 1.0 USD → cross-rate = 2.0 base/risky.
    mock.set(&symbol_short!("RSK"), &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);

    assert_eq!(vault.safe_price(&risky), 2 * PRICE_SCALE);
}

#[test]
fn test_oracle_within_deviation_ok() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    // lastprice 4% above the recent mean (< 5% threshold).
    mock.set(&symbol_short!("RSK"), &(104 * PRICE_SCALE / 100), &PRICE_SCALE, &100_000u64);

    assert!(vault.safe_price(&risky) > 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #40)")]
fn test_oracle_rejects_stale_price() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    // Risky quote older than the staleness window.
    mock.set(
        &symbol_short!("RSK"),
        &(2 * PRICE_SCALE),
        &(2 * PRICE_SCALE),
        &(100_000 - TEST_STALENESS - 1),
    );

    vault.safe_price(&risky);
}

#[test]
#[should_panic(expected = "Error(Contract, #41)")]
fn test_oracle_rejects_deviation() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    // lastprice 10% above the recent mean > 5% threshold.
    mock.set(&symbol_short!("RSK"), &(11 * PRICE_SCALE / 10), &PRICE_SCALE, &100_000u64);

    vault.safe_price(&risky);
}

#[test]
#[should_panic(expected = "Error(Contract, #42)")]
fn test_oracle_zero_price_unavailable() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    mock.set(&symbol_short!("RSK"), &0i128, &0i128, &100_000u64);

    vault.safe_price(&risky);
}

#[test]
#[should_panic(expected = "Error(Contract, #42)")]
fn test_oracle_price_unavailable() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ()); // RSK never configured → None
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);

    vault.safe_price(&risky);
}

#[test]
fn test_oracle_quote_after_the_ledger_time_is_unavailable() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    let rsk = symbol_short!("RSK");
    let xlm = symbol_short!("XLM");
    let price = 2 * PRICE_SCALE;
    let unavailable = Err(Ok(VaultError::PriceUnavailable));

    // The quote of the asset.
    mock.set(&rsk, &price, &price, &100_001u64);
    assert_eq!(vault.try_safe_price(&risky), unavailable);

    // The quote of the base.
    mock.set(&rsk, &price, &price, &100_000u64);
    mock.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_001u64);
    assert_eq!(vault.try_safe_price(&risky), unavailable);
}

#[test]
fn test_oracle_mock_has_the_shape_of_the_real_feed() {
    let e = Env::default();
    let mock = MockReflectorClient::new(&e, &e.register(MockReflector, ()));
    let sym = symbol_short!("RSK");
    let rsk = Asset::Other(sym.clone());
    mock.set(&sym, &(11 * PRICE_SCALE / 10), &PRICE_SCALE, &100_000u64);

    let records = mock.prices(&rsk, &6u32).unwrap();
    assert_eq!(records.len(), 7);
    assert_eq!(records.get_unchecked(0), mock.lastprice(&rsk).unwrap());
    for i in 1..7u32 {
        let record = records.get_unchecked(i);
        assert_eq!(record.price, PRICE_SCALE);
        assert_eq!(record.timestamp, 100_000 - i as u64 * 300);
    }
    assert_eq!(mock.prices(&rsk, &0u32), None);
    let unknown = Asset::Other(symbol_short!("NONE"));
    assert_eq!(mock.prices(&unknown, &6u32), None);
}

#[test]
fn test_oracle_mock_can_replace_the_older_records() {
    let e = Env::default();
    let mock = MockReflectorClient::new(&e, &e.register(MockReflector, ()));
    let sym = symbol_short!("RSK");
    let rsk = Asset::Other(sym.clone());
    mock.set(&sym, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    let last = mock.lastprice(&rsk).unwrap();

    let old = PriceData {
        price: 3 * PRICE_SCALE,
        timestamp: 90_000,
    };
    mock.set_older(&sym, &Some(vec![&e, old.clone()]));
    let records = mock.prices(&rsk, &6u32).unwrap();
    assert_eq!(records, vec![&e, last.clone(), old]);

    mock.set_older(&sym, &None);
    assert_eq!(mock.lastprice(&rsk).unwrap(), last);
    assert_eq!(mock.prices(&rsk, &6u32), None);

    // `set` brings the default records back.
    mock.set(&sym, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    assert_eq!(mock.prices(&rsk, &6u32).unwrap().len(), 7);
}

// ===========================================================================
// Multi-asset NAV tests (B3) - total_assets = base + Σ(risky × oracle price).
// total_assets is the single chokepoint share price funnels through.
// ===========================================================================

#[test]
fn test_nav_zero_risky_equals_base() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    e.ledger().set_timestamp(100_000);
    vault.deposit(&user, &1_000_0000000i128, &user);

    // Allowlist a real risky token but hold none of it → NAV stays base-only,
    // and no oracle call is made (loop skips zero balances).
    let risky_addr = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let mock_addr = e.register(MockReflector, ());
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky_addr, &mock_addr);

    assert_eq!(vault.total_assets(), 1_000_0000000);
}

#[test]
fn test_nav_includes_risky_leg() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    e.ledger().set_timestamp(100_000);
    vault.deposit(&user, &1_000_0000000i128, &user); // 1000.0 base

    // Simulate a post-swap holding: give the vault 10.0 of a risky token.
    let risky_addr = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let risky_sac = token::StellarAssetClient::new(&e, &risky_addr);
    risky_sac.mint(&vault_addr, &10_0000000i128);

    // Oracle: 1 risky = 3 base (14-dec price), price == twap, fresh.
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky_addr, &mock_addr);
    mock.set(&symbol_short!("RSK"), &(3 * PRICE_SCALE), &(3 * PRICE_SCALE), &100_000u64);

    // NAV = 1000.0 base + 10.0 risky × 3 = 1030.0 (base, 7-dec)
    assert_eq!(vault.total_assets(), 1_000_0000000 + 30_0000000);
}

#[test]
#[should_panic(expected = "Error(Contract, #40)")]
fn test_nav_reverts_on_stale_oracle_with_risky() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    e.ledger().set_timestamp(100_000);
    vault.deposit(&user, &1_000_0000000i128, &user);

    let risky_addr = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let risky_sac = token::StellarAssetClient::new(&e, &risky_addr);
    risky_sac.mint(&vault_addr, &10_0000000i128);

    // Stale quote → NAV cannot be computed → revert (documented limitation).
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky_addr, &mock_addr);
    mock.set(
        &symbol_short!("RSK"),
        &(3 * PRICE_SCALE),
        &(3 * PRICE_SCALE),
        &(100_000 - TEST_STALENESS - 1),
    );

    vault.total_assets();
}

// ===========================================================================
// Pause / guardian tests (A2) - OZ Pausable. Pause halts deposit/mint/strategy;
// withdraw/redeem stay callable (User Exit Guarantee). EnforcedPause = #1000.
// ===========================================================================

#[test]
fn test_constructor_sets_the_guardian_and_the_fee_recipient() {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let guardian = Address::generate(&e);
    let recipient = Address::generate(&e);
    let base = new_token(&e);
    let config = fee_config(&e, &base, 0, 0);
    let name = String::from_str(&e, "VS");
    let args = StrategyVaultContractArgs::__constructor(
        &admin,
        &base,
        &admin,
        &guardian,
        &recipient,
        &name,
        &name,
        &config,
        &TEST_DEPOSIT_CAP,
    );
    let vault_addr = e.register(StrategyVaultContract, args);
    let vault = StrategyVaultContractClient::new(&e, &vault_addr);

    assert_eq!(vault.get_admin(), admin);
    assert_eq!(vault.get_guardian(), guardian);
    assert_eq!(vault.get_fee_recipient(), recipient);
    assert!(!vault.paused());
    vault.pause(&guardian);
    assert!(vault.paused());
}

#[test]
#[should_panic(expected = "Error(Contract, #1000)")]
fn test_pause_blocks_deposit() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.pause(&admin);
    assert!(vault.paused());
    vault.deposit(&user, &1_000_0000000i128, &user);
}

#[test]
#[should_panic(expected = "Error(Contract, #1000)")]
fn test_pause_blocks_strategy() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let router = Address::generate(&e);
    vault.deposit(&user, &1_000_0000000i128, &user);
    vault.pause(&admin);
    vault.execute_strategy(
        &op, &router, &token_addr, &token_addr,
        &100_0000000i128, &90_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
}

#[test]
fn test_pause_allows_withdraw() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.deposit(&user, &1_000_0000000i128, &user);
    vault.pause(&admin);

    // Exit guarantee: withdraw remains callable while paused.
    let max_w = vault.max_withdraw(&user);
    vault.withdraw(&user, &max_w, &user);
    assert_eq!(vault.balance(&user), 0);
}

#[test]
fn test_unpause_restores_deposit() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.pause(&admin);
    vault.unpause(&admin);
    assert!(!vault.paused());
    let shares = vault.deposit(&user, &1_000_0000000i128, &user);
    assert!(shares > 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #25)")]
fn test_pause_unauthorized_caller() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.pause(&user); // neither guardian nor admin
}

#[test]
fn test_set_guardian_then_pause() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let guardian = Address::generate(&e);
    vault.set_guardian(&guardian);
    assert_eq!(vault.get_guardian(), guardian);
    vault.pause(&guardian); // delegated guardian can pause
    assert!(vault.paused());
}

#[test]
fn test_pause_emits_event() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    vault.pause(&admin);
    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![pausable::Paused {}.to_xdr(&e, &vault_addr)],
    );
}

// ===========================================================================
// Negative share amounts
// ===========================================================================

#[test]
fn test_transfer_from_refuses_a_negative_amount() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, victim);
    let attacker = Address::generate(&e);
    let shares = vault.deposit(&victim, &1_000_0000000i128, &victim);

    let result = vault.try_transfer_from(&attacker, &attacker, &victim, &(-shares));

    assert_eq!(result, Err(Ok(crate::errors::VaultError::InvalidDepositAmount)));
    assert_eq!(vault.balance(&victim), shares);
    assert_eq!(vault.balance(&attacker), 0);
}

#[test]
fn test_burn_from_refuses_a_negative_amount() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let spender = Address::generate(&e);
    let shares = vault.deposit(&user, &1_000_0000000i128, &user);

    let result = vault.try_burn_from(&spender, &user, &-1i128);

    assert_eq!(result, Err(Ok(crate::errors::VaultError::InvalidDepositAmount)));
    assert_eq!(vault.balance(&user), shares);
    assert_eq!(vault.total_supply(), shares);
}

#[test]
fn test_approve_refuses_a_negative_amount() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let spender = Address::generate(&e);
    let expiry = e.ledger().sequence() + 100;

    let result = vault.try_approve(&user, &spender, &-1i128, &expiry);

    assert_eq!(result, Err(Ok(crate::errors::VaultError::InvalidDepositAmount)));
    assert_eq!(vault.allowance(&user, &spender), 0);
}

#[test]
fn test_event_burn_emitted() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);

    let assets = 1_000_0000000i128;
    let shares = vault.deposit(&user, &assets, &user);
    let burn_amt = shares / 4;
    vault.burn(&user, &burn_amt);

    // `all()` returns events from the most recent invocation (the burn).
    let vault_events = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(
        vault_events,
        std::vec![events::Burn {
            from: user.clone(),
            amount: burn_amt,
        }
        .to_xdr(&e, &vault_addr)],
    );
}

// ===========================================================================
// Math overflow - an overflow is MathOverflow = #30, never a clamped value.
// ===========================================================================

/// Error #30 as a view with a plain return value gives it.
fn view_error() -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(VaultError::MathOverflow as u32)
}

#[test]
fn test_share_math_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let max = i128::MAX;
    let overflow = Err(Ok(VaultError::MathOverflow));
    let view_overflow = Err(Ok(view_error()));

    // Empty vault: `assets * (supply + 10^offset)` is over the limit.
    assert_eq!(vault.try_deposit(&user, &max, &user), overflow);
    assert_eq!(vault.try_withdraw(&user, &max, &user), overflow);
    assert_eq!(vault.try_convert_to_shares(&max), view_overflow);
    assert_eq!(vault.try_preview_deposit(&max), view_overflow);
    assert_eq!(vault.try_preview_withdraw(&max), view_overflow);

    // With assets in the vault: `shares * (assets + 1)` is over the limit.
    let shares = vault.deposit(&user, &1_000_0000000i128, &user);
    assert_eq!(vault.try_redeem(&user, &max, &user), overflow);
    assert_eq!(vault.try_mint(&user, &max, &user), overflow);
    assert_eq!(vault.try_convert_to_assets(&max), view_overflow);
    assert_eq!(vault.try_preview_redeem(&max), view_overflow);
    assert_eq!(vault.try_preview_mint(&max), view_overflow);

    // A donation makes the shares of the holder too large to value.
    sac.mint(&vault_addr, &10i128.pow(26));
    assert_eq!(vault.try_max_withdraw(&user), view_overflow);

    assert_eq!(vault.balance(&user), shares);
    assert_eq!(vault.total_supply(), shares);
}

#[test]
fn test_share_math_sum_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let view_overflow = Err(Ok(view_error()));

    // The round-up term: `shares + 10^offset - 1` is over the limit.
    assert_eq!(vault.try_preview_mint(&i128::MAX), view_overflow);

    // The assets term: the balance of the vault is at the limit.
    sac.mint(&vault_addr, &i128::MAX);
    assert_eq!(vault.try_convert_to_shares(&1i128), view_overflow);
}

#[test]
fn test_share_supply_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    // A deposit of almost `i128::MAX` shares is refused: `nav * 10^14` of the
    // share price after the mint is over the limit.
    let assets = i128::MAX / 1_000;
    sac.mint(&user, &assets);
    let overflow = Err(Ok(VaultError::MathOverflow));
    assert_eq!(vault.try_deposit(&user, &assets, &user), overflow);
    assert_eq!(vault.total_supply(), 0);

    // A supply of almost `i128::MAX` shares, written in the storage.
    let supply = i128::MAX - 1;
    e.as_contract(&vault_addr, || crate::storage::set_total_shares(&e, supply));
    assert_eq!(vault.try_convert_to_assets(&1i128), Err(Ok(view_error())));
}

#[test]
fn test_offset_that_overflows_is_refused_by_the_config_bounds() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    // 10^39 does not fit in an i128. The limit refuses it before the share math.
    let mut cfg = vault.get_config();
    cfg.decimals_offset = 39;
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_config(&cfg), invalid);
    assert_eq!(vault.get_config().decimals_offset, TEST_DECIMALS_OFFSET);
    assert_eq!(try_deploy(&e, &token_addr, &cfg), Err(Some(32)));
}

#[test]
fn test_nav_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    e.ledger().set_timestamp(100_000);
    let risky_asset = e.register_stellar_asset_contract_v2(admin.clone());
    let risky_addr = risky_asset.address();
    let risky_sac = token::StellarAssetClient::new(&e, &risky_addr);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky_addr, &mock_addr);
    let rsk = symbol_short!("RSK");
    mock.set(&rsk, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    let overflow = Err(Ok(VaultError::MathOverflow));
    let view_overflow = Err(Ok(view_error()));

    // The sum of the legs: the base balance is at the limit, and the risky leg adds 10.
    sac.mint(&vault_addr, &i128::MAX);
    risky_sac.mint(&vault_addr, &10i128);
    assert_eq!(vault.try_total_assets(), view_overflow);

    // The value of one leg: `balance * price` is over the limit.
    risky_sac.mint(&vault_addr, &10i128.pow(25));
    assert_eq!(vault.try_total_assets(), view_overflow);
    assert_eq!(vault.try_withdraw(&user, &1i128, &user), overflow);
}

#[test]
fn test_fee_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.set_config(&fee_config(&e, &token_addr, 100, 2000));
    let assets = 1_000_0000000i128;
    vault.deposit(&user, &assets, &user);
    let overflow = Err(Ok(VaultError::MathOverflow));

    // The share price: `nav * 10^14` is over the limit. A deposit collects first.
    sac.mint(&vault_addr, &10i128.pow(25));
    assert_eq!(vault.try_collect_fees(), overflow);
    assert_eq!(
        vault.try_deposit(&user, &assets, &user),
        Err(Ok(VaultError::MathOverflow))
    );

    // The management fee of one year: `nav * bps * seconds` is over the limit.
    sac.mint(&vault_addr, &10i128.pow(30));
    e.ledger().set_timestamp(31_536_000);
    assert_eq!(vault.try_collect_fees(), overflow);

    // `nav * bps` alone is over the limit.
    sac.mint(&vault_addr, &10i128.pow(37));
    assert_eq!(vault.try_collect_fees(), overflow);
}

#[test]
fn test_fee_time_before_the_last_collect_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    e.ledger().set_timestamp(100_000);
    vault.deposit(&user, &1_000_0000000i128, &user);

    // The ledger time of a network never goes back. The test ledger can.
    e.ledger().set_timestamp(99_999);
    assert_eq!(vault.try_collect_fees(), Err(Ok(VaultError::MathOverflow)));
}

#[test]
fn test_oracle_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = new_token(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    let rsk = symbol_short!("RSK");
    let overflow = Err(Ok(VaultError::MathOverflow));

    // The sum of the records.
    mock.set(&rsk, &10i128.pow(38), &10i128.pow(38), &100_000u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);

    // The difference to the mean, in bps.
    mock.set(&rsk, &10i128.pow(38), &1i128, &100_000u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);

    // The mean times the limit in bps.
    mock.set(&rsk, &10i128.pow(36), &10i128.pow(36), &100_000u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);

    // The cross rate.
    let price = 2 * 10i128.pow(24);
    mock.set(&rsk, &price, &price, &100_000u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);
}

#[test]
fn test_cooldown_that_overflows_is_refused_by_the_config_bounds() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    // `last trade time + u64::MAX` does not fit in a u64.
    let mut cfg = vault.get_config();
    cfg.cooldown_period = u64::MAX;
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_config(&cfg), invalid);
    assert_eq!(vault.get_config().cooldown_period, 60);
    assert_eq!(try_deploy(&e, &f.base, &cfg), Err(Some(32)));
}

// ===========================================================================
// Oracle breaker on both legs. A price is checked against the mean of its
// older records. OracleDeviation = #41, NoPriceHistory = #51.
// ===========================================================================

/// The error of a view that returns a plain value.
fn view_fails(error: VaultError) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(error as u32)
}

/// One trade of the operator through the mock router, which pays `out`. A trade
/// from the base into the safe token removes risk. The other way adds risk.
fn trade(
    e: &Env,
    f: &StratFix,
    removes_risk: bool,
    amount_in: i128,
    out: i128,
    min_out: i128,
) -> Result<(), VaultError> {
    let vault = StrategyVaultContractClient::new(e, &f.vault);
    MockRouterClient::new(e, &f.router).set_out(&out);
    let (token_in, token_out) = if removes_risk {
        (&f.base, &f.risky)
    } else {
        (&f.risky, &f.base)
    };
    let result = vault.try_execute_strategy(
        &f.op,
        &f.router,
        token_in,
        token_out,
        &amount_in,
        &min_out,
        &vault.get_nonce(),
        &200_000u64,
        &Vec::new(e),
    );
    match result {
        Ok(Ok(())) => Ok(()),
        Err(Ok(error)) => Err(error),
        other => panic!("unexpected trade result: {other:?}"),
    }
}

/// Sell `amount_in` of the base for `out` of the safe token.
fn de_risk(e: &Env, f: &StratFix, amount_in: i128, out: i128) -> Result<(), VaultError> {
    trade(e, f, true, amount_in, out, out)
}

/// Sell `amount_in` of the safe token for `out` of the base.
fn add_risk(e: &Env, f: &StratFix, amount_in: i128, out: i128) -> Result<(), VaultError> {
    trade(e, f, false, amount_in, out, 1)
}

/// A live vault that holds 800 base and 100 safe after a fair trade. The ledger
/// time is then after the cooldown.
fn vault_with_both_tokens<'a>(e: &'a Env, f: &StratFix) -> StrategyVaultContractClient<'a> {
    let vault = StrategyVaultContractClient::new(e, &f.vault);
    assert_eq!(de_risk(e, f, 200_0000000, 100_0000000), Ok(()));
    e.ledger().set_timestamp(100_100);
    vault
}

/// Replace the older records of the safe token. Each pair is the time of one
/// record, in seconds before the last price at 100_000, and its price.
fn set_older_records(e: &Env, f: &StratFix, records: &[(i64, i128)]) {
    let mut older = Vec::new(e);
    for (seconds_before, price) in records {
        older.push_back(PriceData {
            price: *price,
            timestamp: (100_000 - seconds_before) as u64,
        });
    }
    MockReflectorClient::new(e, &f.oracle).set_older(&symbol_short!("RSK"), &Some(older));
}

#[test]
fn test_base_leg_deviation_is_refused() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let rsk = symbol_short!("RSK");
    let deviation = Err(Ok(VaultError::OracleDeviation));

    // The base quote is 50% under the mean of its older records.
    oracle.set(&xlm, &(PRICE_SCALE / 2), &PRICE_SCALE, &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);

    // The same move on the other leg.
    oracle.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    oracle.set(&rsk, &PRICE_SCALE, &(2 * PRICE_SCALE), &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
}

#[test]
fn test_reference_excludes_the_newest_record() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let deviation = Err(Ok(VaultError::OracleDeviation));
    let mean = 2 * PRICE_SCALE;

    // 5.5% over the mean of the older records. With the newest record in the
    // mean, the same quote reads as 4.7% and passes a limit of 5%.
    oracle.set(&rsk, &(mean * 1_055 / 1_000), &mean, &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
}

#[test]
fn test_deviation_at_the_limit_passes() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let deviation = Err(Ok(VaultError::OracleDeviation));
    let mean = 2 * PRICE_SCALE;

    // Exactly 500 bps over the mean, then one unit more.
    let high = mean * 105 / 100;
    oracle.set(&rsk, &high, &mean, &100_000u64);
    assert_eq!(vault.safe_price(&f.risky), high);
    oracle.set(&rsk, &(high + 1), &mean, &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);

    // Exactly 500 bps under the mean, then one unit less.
    let low = mean * 95 / 100;
    oracle.set(&rsk, &low, &mean, &100_000u64);
    assert_eq!(vault.safe_price(&f.risky), low);
    oracle.set(&rsk, &(low - 1), &mean, &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
}

#[test]
fn test_old_records_are_not_a_reference() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    // After a gap of the feed, four of the six older records are hours old.
    let gap = [
        (300, p),
        (600, p),
        (7_200, p),
        (7_500, p),
        (7_800, p),
        (8_100, p),
    ];
    set_older_records(&e, &f, &gap);
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // Three recent records agree with the last price. The old records do not
    // count, so their far price does not trip the breaker.
    let q = 10 * p;
    let far = [
        (300, p),
        (600, p),
        (900, p),
        (7_200, q),
        (7_500, q),
        (7_800, q),
    ];
    set_older_records(&e, &f, &far);
    assert_eq!(vault.safe_price(&f.risky), p);
}

#[test]
fn test_reference_skips_a_record_at_the_time_of_the_last_price() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    set_older_records(&e, &f, &[(0, p), (300, p), (600, p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // With three older records, a far price at that time does not move the mean.
    set_older_records(&e, &f, &[(0, 10 * p), (300, p), (600, p), (900, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);
}

#[test]
fn test_reference_skips_a_record_after_the_last_price() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    set_older_records(&e, &f, &[(-300, p), (300, p), (600, p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);

    set_older_records(&e, &f, &[(-300, 10 * p), (300, p), (600, p), (900, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);
}

#[test]
fn test_reference_needs_the_minimum_number_of_records() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    set_older_records(&e, &f, &[(300, p), (600, p), (900, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);

    set_older_records(&e, &f, &[(300, p), (600, p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // The feed answers with the last price alone, or with no list.
    set_older_records(&e, &f, &[]);
    assert_eq!(vault.try_safe_price(&f.risky), none);
    oracle.set_older(&symbol_short!("RSK"), &None);
    assert_eq!(vault.try_safe_price(&f.risky), none);
}

#[test]
fn test_reference_counts_a_record_at_the_age_limit() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    set_older_records(&e, &f, &[(300, p), (600, p), (3_600, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);

    set_older_records(&e, &f, &[(300, p), (600, p), (3_601, p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);
}

#[test]
fn test_reference_skips_a_record_with_no_positive_price() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let none = Err(Ok(VaultError::NoPriceHistory));
    let p = 2 * PRICE_SCALE;

    set_older_records(&e, &f, &[(300, p), (600, p), (900, 0)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);
    set_older_records(&e, &f, &[(300, p), (600, p), (900, -p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // A zero in the mean of four records would read as a deviation of 33%.
    set_older_records(&e, &f, &[(300, p), (600, p), (900, p), (1_200, 0)]);
    assert_eq!(vault.safe_price(&f.risky), p);
}

#[test]
fn test_cross_rate_takes_the_worse_status_of_its_two_legs() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let rsk = symbol_short!("RSK");
    let safe = 2 * PRICE_SCALE;
    let assets = 1_0000000i128;
    let deviation = Err(Ok(VaultError::OracleDeviation));
    let none = Err(Ok(VaultError::NoPriceHistory));

    // No history on the base leg and a deviating quote on the other leg.
    oracle.set_older(&xlm, &None);
    oracle.set(&rsk, &(safe * 11 / 10), &safe, &100_100u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    assert_eq!(vault.try_withdraw(&f.user, &assets, &f.user), deviation);

    // The other way around.
    oracle.set(&xlm, &(PRICE_SCALE * 11 / 10), &PRICE_SCALE, &100_100u64);
    oracle.set(&rsk, &safe, &safe, &100_100u64);
    oracle.set_older(&rsk, &None);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    assert_eq!(vault.try_withdraw(&f.user, &assets, &f.user), deviation);

    // No history on the base leg alone.
    oracle.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_100u64);
    oracle.set(&rsk, &safe, &safe, &100_100u64);
    oracle.set_older(&xlm, &None);
    assert_eq!(vault.try_safe_price(&f.risky), none);
    assert!(vault.withdraw(&f.user, &assets, &f.user) > 0);
}

#[test]
fn test_no_history_refuses_deposit_trade_and_fees() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let rsk = symbol_short!("RSK");
    let safe = 2 * PRICE_SCALE;
    let amount = 1_0000000i128;
    let none = Err(Ok(VaultError::NoPriceHistory));
    let no_history = VaultError::NoPriceHistory;

    oracle.set_older(&rsk, &None);
    assert_eq!(vault.try_deposit(&f.user, &amount, &f.user), none);
    assert_eq!(vault.try_mint(&f.user, &amount, &f.user), none);
    assert_eq!(vault.try_safe_price(&f.risky), none);
    assert_eq!(vault.try_collect_fees(), Err(Ok(no_history)));
    assert_eq!(vault.try_record_stop(), Err(Ok(no_history)));
    assert_eq!(add_risk(&e, &f, 10_0000000, 20_0000000), Err(no_history));

    // The base leg alone has no history.
    oracle.set(&rsk, &safe, &safe, &100_100u64);
    oracle.set_older(&xlm, &None);
    assert_eq!(vault.try_deposit(&f.user, &amount, &f.user), none);
    assert_eq!(vault.try_collect_fees(), Err(Ok(no_history)));
    assert_eq!(add_risk(&e, &f, 10_0000000, 20_0000000), Err(no_history));
}

#[test]
fn test_no_history_keeps_withdraw_open() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let shares = 1_000_0000000i128;

    oracle.set_older(&rsk, &None);
    oracle.set_older(&symbol_short!("XLM"), &None);
    assert!(vault.withdraw(&f.user, &1_0000000i128, &f.user) > 0);
    assert!(vault.redeem(&f.user, &shares, &f.user) > 0);

    // After the stop, the exit in kind is open too.
    oracle.set(&rsk, &(5 * PRICE_SCALE), &(5 * PRICE_SCALE), &100_100u64);
    oracle.set_older(&rsk, &None);
    assert!(vault.strategy_stopped());
    assert_eq!(vault.redeem_in_kind(&f.user, &shares, &f.user).len(), 2);
}

#[test]
fn test_views_use_the_price_rule_of_their_action() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let safe = 2 * PRICE_SCALE;
    let assets = 1_0000000i128;
    let shares = 1_000_0000000i128;

    // No history: the views of a deposit refuse, and the other views answer.
    oracle.set_older(&rsk, &None);
    let none = Err(Ok(view_fails(VaultError::NoPriceHistory)));
    assert_eq!(vault.try_preview_deposit(&assets), none);
    assert_eq!(vault.try_preview_mint(&shares), none);
    assert!(vault.preview_withdraw(&assets) > 0);
    assert!(vault.preview_redeem(&shares) > 0);
    assert!(vault.max_withdraw(&f.user) > 0);
    assert!(vault.total_assets() > 0);
    assert!(vault.convert_to_shares(&assets) > 0);
    assert!(vault.convert_to_assets(&shares) > 0);
    assert!(vault.share_value_safe() > 0);
    assert!(!vault.strategy_stopped());

    // A deviating quote: each view refuses.
    oracle.set(&rsk, &(safe * 11 / 10), &safe, &100_100u64);
    let deviation = Err(Ok(view_fails(VaultError::OracleDeviation)));
    assert_eq!(vault.try_preview_deposit(&assets), deviation);
    assert_eq!(vault.try_preview_mint(&shares), deviation);
    assert_eq!(vault.try_preview_withdraw(&assets), deviation);
    assert_eq!(vault.try_preview_redeem(&shares), deviation);
    assert_eq!(vault.try_max_withdraw(&f.user), deviation);
    assert_eq!(vault.try_total_assets(), deviation);
    assert_eq!(vault.try_convert_to_shares(&assets), deviation);
    assert_eq!(vault.try_convert_to_assets(&shares), deviation);
    let refused = VaultError::OracleDeviation;
    assert_eq!(vault.try_share_value_safe(), Err(Ok(refused)));
    assert_eq!(vault.try_strategy_stopped(), Err(Ok(refused)));
}

#[test]
fn test_de_risk_passes_a_deviating_quote_and_leaves_the_epoch_unchanged() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let deviation = Err(Ok(VaultError::OracleDeviation));
    let epoch = vault.get_epoch();

    // A fast fall: the base quote is 20% under its older records, and one safe
    // token costs 2.5 base. The vault can still sell 100 base for 40 safe.
    oracle.set(&xlm, &(PRICE_SCALE * 8 / 10), &PRICE_SCALE, &100_000u64);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    assert_eq!(de_risk(&e, &f, 100_0000000, 40_0000000), Ok(()));
    assert_eq!(vault.get_nonce(), 1);
    assert_eq!(vault.get_epoch(), epoch);

    // A fast rise: 60% over, and one safe token costs 1.25 base. The share
    // value is a new high. With no checked price, the high and the floor stay.
    e.ledger().set_timestamp(100_100);
    oracle.set(&xlm, &(PRICE_SCALE * 16 / 10), &PRICE_SCALE, &100_100u64);
    assert_eq!(de_risk(&e, &f, 100_0000000, 80_0000000), Ok(()));
    assert_eq!(vault.get_nonce(), 2);
    assert_eq!(vault.get_epoch(), epoch);
}

#[test]
fn test_de_risk_passes_with_no_history_and_leaves_the_epoch_unchanged() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let epoch = vault.get_epoch();

    // The base is at 1.6, a new high of the share value, and its feed has no
    // older record.
    let base = PRICE_SCALE * 16 / 10;
    oracle.set(&xlm, &base, &base, &100_000u64);
    oracle.set_older(&xlm, &None);
    assert_eq!(de_risk(&e, &f, 100_0000000, 80_0000000), Ok(()));
    assert_eq!(vault.get_nonce(), 1);
    assert_eq!(vault.get_epoch(), epoch);
}

#[test]
fn test_de_risk_on_checked_prices_still_ratchets() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // The base is at 1.6 and its older records agree. One share is worth 0.0008
    // safe: three lock-in steps over the start.
    let base = PRICE_SCALE * 16 / 10;
    oracle.set(&symbol_short!("XLM"), &base, &base, &100_000u64);
    assert_eq!(de_risk(&e, &f, 100_0000000, 80_0000000), Ok(()));

    let epoch = vault.get_epoch();
    assert_eq!(epoch.hwm, SHARE_START * 8 / 5);
    assert_eq!(epoch.floor, SHARE_START * (6_000 + 3 * 1_900) / 10_000);
}

#[test]
fn test_de_risk_on_a_deviating_quote_keeps_the_other_checks() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");

    // The base quote is 20% under its older records. 100 base buy 40 safe.
    oracle.set(&xlm, &(PRICE_SCALE * 8 / 10), &PRICE_SCALE, &100_000u64);
    let amount = 100_0000000i128;
    let fair = 40_0000000i128;
    let bad = 39_0000000i128;

    // The minimum of the operator, then the oracle cap of 1%.
    let under_minimum = trade(&e, &f, true, amount, bad, fair);
    assert_eq!(under_minimum, Err(VaultError::SlippageExceeded));
    let under_cap = trade(&e, &f, true, amount, bad, 1);
    assert_eq!(under_cap, Err(VaultError::SlippageCapExceeded));

    // A pause.
    vault.pause(&vault.get_admin());
    let paused = vault.try_execute_strategy(
        &f.op,
        &f.router,
        &f.base,
        &f.risky,
        &amount,
        &fair,
        &0u64,
        &200_000u64,
        &Vec::new(&e),
    );
    assert_eq!(paused, Err(Err(soroban_sdk::InvokeError::Contract(1000))));
    vault.unpause(&vault.get_admin());

    // A stale quote.
    e.ledger().set_timestamp(100_000 + TEST_STALENESS + 1);
    assert_eq!(de_risk(&e, &f, amount, fair), Err(VaultError::OracleStale));
    assert_eq!(vault.get_nonce(), 0);
}

#[test]
fn test_add_risk_refused_on_a_deviating_base_quote() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let refused = Err(VaultError::OracleDeviation);

    // The base quote is 6% over its older records. 10 safe buy about 18.9 base.
    oracle.set(&xlm, &(PRICE_SCALE * 106 / 100), &PRICE_SCALE, &100_100u64);
    assert_eq!(add_risk(&e, &f, 10_0000000, 19_0000000), refused);
    assert_eq!(vault.get_nonce(), 1);

    // Inside the limit, at 4% over, the trade passes.
    oracle.set(&xlm, &(PRICE_SCALE * 104 / 100), &PRICE_SCALE, &100_100u64);
    assert_eq!(add_risk(&e, &f, 10_0000000, 19_3000000), Ok(()));
    assert_eq!(vault.get_nonce(), 2);
}

#[test]
fn test_deviating_base_quote_blocks_withdraw() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    let assets = 1_0000000i128;
    let shares = 1_000_0000000i128;
    let deviation = Err(Ok(VaultError::OracleDeviation));

    // A fast fall of the base: 10% under its older records. The vault holds
    // the safe token, so each exit needs this price.
    let fallen = PRICE_SCALE * 9 / 10;
    oracle.set(&xlm, &fallen, &PRICE_SCALE, &100_100u64);
    assert_eq!(vault.try_withdraw(&f.user, &assets, &f.user), deviation);
    assert_eq!(vault.try_redeem(&f.user, &shares, &f.user), deviation);
    let in_kind = vault.try_redeem_in_kind(&f.user, &shares, &f.user);
    assert_eq!(in_kind, Err(Ok(VaultError::OracleDeviation)));

    // The exits open again when the older records are at the new price.
    oracle.set(&xlm, &fallen, &fallen, &100_100u64);
    assert!(vault.withdraw(&f.user, &assets, &f.user) > 0);
}

#[test]
fn test_stale_oracle_blocks_every_exit_during_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let shares = vault.balance(&f.user);
    let assets = 1_0000000i128;
    let stale = Err(Ok(VaultError::OracleStale));

    // No oracle round for longer than `staleness`.
    e.ledger().set_timestamp(100_000 + TEST_STALENESS + 1);
    assert_eq!(vault.try_redeem(&f.user, &shares, &f.user), stale);
    assert_eq!(vault.try_withdraw(&f.user, &assets, &f.user), stale);
    let in_kind = vault.try_redeem_in_kind(&f.user, &shares, &f.user);
    assert_eq!(in_kind, Err(Ok(VaultError::OracleStale)));
}

#[test]
fn test_one_call_reads_each_oracle_asset_one_time() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    // The base and the safe token have a quote. One call reads `lastprice` and
    // `prices` one time for each of them.
    let once_each = (2u32, 2u32);

    oracle.count_calls();
    vault.deposit(&f.user, &1_0000000i128, &f.user);
    assert_eq!(oracle.calls(), once_each);

    // A trade that removes risk, then a trade that adds risk.
    oracle.count_calls();
    assert_eq!(de_risk(&e, &f, 200_0000000, 100_0000000), Ok(()));
    assert_eq!(oracle.calls(), once_each);
    e.ledger().set_timestamp(100_200);
    oracle.count_calls();
    assert_eq!(add_risk(&e, &f, 50_0000000, 100_0000000), Ok(()));
    assert_eq!(oracle.calls(), once_each);

    oracle.count_calls();
    vault.withdraw(&f.user, &1_0000000i128, &f.user);
    assert_eq!(oracle.calls(), once_each);
    oracle.count_calls();
    vault.collect_fees();
    assert_eq!(oracle.calls(), once_each);

    // The base has the price 1.0 with no oracle call.
    oracle.count_calls();
    assert_eq!(vault.safe_price(&f.base), PRICE_SCALE);
    assert_eq!(oracle.calls(), (0, 0));
}

#[test]
fn test_one_call_reads_the_base_quote_one_time() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // A second priced token that the vault holds.
    let issuer = Address::generate(&e);
    let other = e.register_stellar_asset_contract_v2(issuer).address();
    token::StellarAssetClient::new(&e, &other).mint(&f.vault, &10_0000000i128);
    let oth = symbol_short!("OTH");
    oracle.set(&oth, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    let mut cfg = vault.get_config();
    cfg.allowed_tokens.push_back(other.clone());
    cfg.asset_symbols.set(other, oth);
    vault.set_config(&cfg);

    // Three quotes, each read one time: the base quote serves both tokens.
    oracle.count_calls();
    vault.deposit(&f.user, &1_0000000i128, &f.user);
    assert_eq!(oracle.calls(), (3, 3));
}

#[test]
fn test_stale_base_quote_is_refused_for_each_use() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let stale = VaultError::OracleStale;

    // The safe quote is new. The base quote is one second over the limit.
    let now = 100_000 + TEST_STALENESS + 1;
    e.ledger().set_timestamp(now);
    let safe = 2 * PRICE_SCALE;
    oracle.set(&symbol_short!("RSK"), &safe, &safe, &now);
    assert_eq!(vault.try_safe_price(&f.risky), Err(Ok(stale)));
    let withdraw = vault.try_withdraw(&f.user, &1_0000000i128, &f.user);
    assert_eq!(withdraw, Err(Ok(stale)));
    assert_eq!(de_risk(&e, &f, 100_0000000, 50_0000000), Err(stale));
}

#[test]
fn test_worst_status_stays_after_a_later_checked_read() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // A third token, held by the vault, is read before the safe token.
    let third = new_token(&e);
    token::StellarAssetClient::new(&e, &third).mint(&f.vault, &10_0000000i128);
    let oth = symbol_short!("OTH");
    oracle.set(&oth, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    let mut cfg = vault.get_config();
    cfg.allowed_tokens = vec![&e, f.base.clone(), third.clone(), f.risky.clone()];
    cfg.asset_symbols.set(third, oth.clone());
    vault.set_config(&cfg);

    // The base rises to 1.6: a new high of the share value. The base quote and
    // the safe quote are checked. The third quote is 50% over its reference.
    let base = PRICE_SCALE * 16 / 10;
    oracle.set(&symbol_short!("XLM"), &base, &base, &100_000u64);
    oracle.set(&oth, &(PRICE_SCALE * 15 / 10), &PRICE_SCALE, &100_000u64);
    let epoch = vault.get_epoch();
    assert_eq!(de_risk(&e, &f, 100_0000000, 80_0000000), Ok(()));
    assert_eq!(vault.get_epoch(), epoch);
}

#[test]
fn test_deviation_and_staleness_come_from_the_config() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let mean = 2 * PRICE_SCALE;

    // 4% over the mean: refused at 300 bps.
    oracle.set(&rsk, &(mean * 104 / 100), &mean, &100_000u64);
    let mut cfg = vault.get_config();
    cfg.deviation_bps = 300;
    vault.set_config(&cfg);
    let deviation = Err(Ok(VaultError::OracleDeviation));
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    // 6% over the mean: accepted at 1000 bps.
    oracle.set(&rsk, &(mean * 106 / 100), &mean, &100_000u64);
    cfg.deviation_bps = 1_000;
    vault.set_config(&cfg);
    assert_eq!(vault.safe_price(&f.risky), mean * 106 / 100);

    // A staleness of 900 s: an age of 900 s passes, 901 s is stale.
    oracle.set(&rsk, &mean, &mean, &100_000u64);
    cfg.staleness = 900;
    vault.set_config(&cfg);
    e.ledger().set_timestamp(100_900);
    assert_eq!(vault.safe_price(&f.risky), mean);
    e.ledger().set_timestamp(100_901);
    let stale = Err(Ok(VaultError::OracleStale));
    assert_eq!(vault.try_safe_price(&f.risky), stale);
}

#[test]
fn test_de_risk_on_unchecked_prices_before_an_epoch_is_refused() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let base = PRICE_SCALE * 8 / 10;
    oracle.set(&symbol_short!("XLM"), &base, &PRICE_SCALE, &100_000u64);
    let result = de_risk(&e, &f, 100_0000000, 40_0000000);
    assert_eq!(result, Err(VaultError::EpochNotStarted));
}

#[test]
fn test_trade_from_the_base_into_a_third_token_is_strict() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    let third = new_token(&e);
    token::StellarAssetClient::new(&e, &third).mint(&f.router, &1_000_0000000i128);
    let mut cfg = vault.get_config();
    allow(&mut cfg, third.clone());
    vault.set_config(&cfg);

    // The third quote is 20% over its reference. 100 base buy 83.3 third.
    let oth = symbol_short!("OTH");
    oracle.set(&oth, &(PRICE_SCALE * 12 / 10), &PRICE_SCALE, &100_000u64);
    MockRouterClient::new(&e, &f.router).set_out(&83_3333333i128);
    let result = vault.try_execute_strategy(
        &f.op,
        &f.router,
        &f.base,
        &third,
        &100_0000000i128,
        &1i128,
        &vault.get_nonce(),
        &200_000u64,
        &Vec::new(&e),
    );
    assert_eq!(result, Err(Ok(VaultError::OracleDeviation)));
}

#[test]
fn test_reference_age_counts_from_the_last_price() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let p = 2 * PRICE_SCALE;
    // Three records, 3_000 to 3_600 s older than the last price at 100_000.
    set_older_records(&e, &f, &[(3_600, p), (3_300, p), (3_000, p)]);
    // The ledger is 600 s after the last price: from the ledger time, the
    // records are 3_600 to 4_200 s old.
    e.ledger().set_timestamp(100_600);
    assert_eq!(vault.safe_price(&f.risky), p);
}

#[test]
fn test_cross_rate_of_zero_is_refused() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    // The base is worth 2 units of account, the safe token 10^-14. The cross
    // rate rounds to 0, so the vault would value a held token at 0.
    let base = 2 * PRICE_SCALE;
    oracle.set(&symbol_short!("XLM"), &base, &base, &100_000u64);
    oracle.set(&symbol_short!("RSK"), &1i128, &1i128, &100_000u64);
    let unavailable = Err(Ok(VaultError::PriceUnavailable));
    assert_eq!(vault.try_safe_price(&f.risky), unavailable);
}

#[test]
fn test_de_risk_passes_a_deviating_safe_leg() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // The safe token is 10% under the mean of its older records.
    let safe = 2 * PRICE_SCALE;
    oracle.set(&symbol_short!("RSK"), &(safe * 9 / 10), &safe, &100_000u64);
    let deviation = Err(Ok(VaultError::OracleDeviation));
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    // 100 base buy 55.5555555 safe at the feed price, and the trade passes.
    assert_eq!(de_risk(&e, &f, 100_0000000, 55_5555555), Ok(()));
    assert_eq!(vault.get_nonce(), 1);
}

/// Accepted behavior: a vault that holds only the base needs no price for an
/// exit. One unit of the safe token, sent by anyone, makes each exit read the
/// cross rate, so a fast move of the base then stops each exit with error 41.
#[test]
fn test_one_unit_of_the_safe_token_puts_base_exits_under_the_price_rule() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let assets = 1_0000000i128;
    let shares = 1_000_0000000i128;

    // A fast fall of the base: 10% under the mean of its older records.
    let base = PRICE_SCALE * 9 / 10;
    oracle.set(&symbol_short!("XLM"), &base, &PRICE_SCALE, &100_000u64);
    assert!(vault.withdraw(&f.user, &assets, &f.user) > 0);

    // A stranger sends one unit of the safe token.
    let donor = Address::generate(&e);
    token::StellarAssetClient::new(&e, &f.risky).mint(&donor, &1i128);
    token::Client::new(&e, &f.risky).transfer(&donor, &f.vault, &1i128);

    let deviation = Err(Ok(VaultError::OracleDeviation));
    assert_eq!(vault.try_withdraw(&f.user, &assets, &f.user), deviation);
    assert_eq!(vault.try_redeem(&f.user, &shares, &f.user), deviation);
}

/// A feed stand-in that returns each answer as a test stores it: any shape,
/// any type. A test can make one of its calls fail.
#[contract]
pub struct StandInFeed;

#[contractimpl]
impl StandInFeed {
    pub fn set_answer(e: Env, sym: Symbol, last: Val, records: Val) {
        let store = e.storage().instance();
        store.set(&(symbol_short!("last"), sym.clone()), &last);
        store.set(&(symbol_short!("records"), sym), &records);
    }

    /// From this call on, the call `name` for `sym` fails.
    pub fn set_failing(e: Env, sym: Symbol, name: Symbol) {
        e.storage().instance().set(&(name, sym), &true);
    }

    /// The count of records that the last `prices` call asked for.
    pub fn asked(e: Env) -> u32 {
        let asked = e.storage().instance().get(&symbol_short!("asked"));
        asked.unwrap_or(0)
    }

    pub fn lastprice(e: Env, asset: Asset) -> Val {
        feed_answer(&e, asset, symbol_short!("last"), symbol_short!("lastprice"))
    }

    pub fn prices(e: Env, asset: Asset, records: u32) -> Val {
        let store = e.storage().instance();
        store.set(&symbol_short!("asked"), &records);
        feed_answer(&e, asset, symbol_short!("records"), symbol_short!("prices"))
    }
}

fn feed_answer(e: &Env, asset: Asset, key: Symbol, name: Symbol) -> Val {
    let Asset::Other(sym) = asset else {
        return ().into_val(e);
    };
    if e.storage().instance().has(&(name, sym.clone())) {
        panic!("the feed call fails");
    }
    let stored = e.storage().instance().get(&(key, sym));
    stored.unwrap_or(().into_val(e))
}

/// A vault that reads its prices from a new `StandInFeed`. The base quote is
/// 1.0 with three older records that agree.
fn vault_on_stand_in_feed<'a>(
    e: &'a Env,
    f: &StratFix,
) -> (StrategyVaultContractClient<'a>, Address) {
    let vault = StrategyVaultContractClient::new(e, &f.vault);
    let feed = e.register(StandInFeed, ());
    let mut cfg = vault.get_config();
    cfg.reflector_id = feed.clone();
    vault.set_config(&cfg);
    let agree = [(300, PRICE_SCALE), (600, PRICE_SCALE), (900, PRICE_SCALE)];
    set_feed_answer(e, &feed, &symbol_short!("XLM"), PRICE_SCALE, &agree);
    (vault, feed)
}

/// The answer of the feed for `sym`: the last price at 100_000, and the older
/// records as (seconds before the last price, price).
fn set_feed_answer(e: &Env, feed: &Address, sym: &Symbol, last: i128, records: &[(i64, i128)]) {
    let last = PriceData {
        price: last,
        timestamp: 100_000,
    };
    let mut answer = vec![e, last.clone()];
    for (seconds_before, price) in records {
        answer.push_back(PriceData {
            price: *price,
            timestamp: (100_000 - seconds_before) as u64,
        });
    }
    let answer: Option<Vec<PriceData>> = Some(answer);
    StandInFeedClient::new(e, feed).set_answer(sym, &last.into_val(e), &answer.into_val(e));
}

#[test]
fn test_vault_asks_the_feed_for_six_records() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let (vault, feed) = vault_on_stand_in_feed(&e, &f);
    let p = 2 * PRICE_SCALE;
    let rsk = symbol_short!("RSK");
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (600, p), (900, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);
    assert_eq!(StandInFeedClient::new(&e, &feed).asked(), 6);
}

/// The reference does not depend on the order of the records. It skips a
/// record at the time of the last price, and it counts each record in the
/// window, also past the count that the vault asks for. A record that the feed
/// sends two times counts two times.
#[test]
fn test_reference_does_not_depend_on_the_shape_of_the_answer() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let (vault, feed) = vault_on_stand_in_feed(&e, &f);
    let rsk = symbol_short!("RSK");
    let p = 2 * PRICE_SCALE;
    let deviation = Err(Ok(VaultError::OracleDeviation));
    let none = Err(Ok(VaultError::NoPriceHistory));

    // Oldest first, and a far price at the time of the last price.
    let shuffled = [(900, p), (600, p), (0, 10 * p), (300, p)];
    set_feed_answer(&e, &feed, &rsk, p, &shuffled);
    assert_eq!(vault.safe_price(&f.risky), p);

    // Twelve older records in the window: all twelve make the mean. The six
    // newest agree with the last price, the six oldest are 12% higher, so the
    // last price is 5.7% under the mean of twelve.
    let mut twelve = [(0i64, 0i128); 12];
    for (i, record) in twelve.iter_mut().enumerate() {
        let price = if i < 6 { p } else { p * 112 / 100 };
        *record = ((i as i64 + 1) * 300, price);
    }
    set_feed_answer(&e, &feed, &rsk, p, &twelve);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);

    // One older record, sent three times, makes a reference of three records.
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (300, p), (300, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);
    // Two distinct records are not enough.
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (600, p)]);
    assert_eq!(vault.try_safe_price(&f.risky), none);
}

#[test]
fn test_a_failing_prices_call_reads_as_no_history() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let (vault, feed) = vault_on_stand_in_feed(&e, &f);
    let rsk = symbol_short!("RSK");
    let p = 2 * PRICE_SCALE;
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (600, p), (900, p)]);
    assert_eq!(de_risk(&e, &f, 200_0000000, 100_0000000), Ok(()));
    e.ledger().set_timestamp(100_100);

    // The safe token costs 5.0 base: 800 base and 100 safe are worth 260 safe,
    // under the floor of 300.
    let p = 5 * PRICE_SCALE;
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (600, p), (900, p)]);
    // The `prices` call of the base leg fails.
    let xlm = symbol_short!("XLM");
    StandInFeedClient::new(&e, &feed).set_failing(&xlm, &symbol_short!("prices"));

    assert!(vault.strategy_stopped());
    assert!(vault.withdraw(&f.user, &1_0000000i128, &f.user) > 0);
    let payout = vault.redeem_in_kind(&f.user, &1_000_0000000i128, &f.user);
    assert_eq!(payout.len(), 2);
    assert_eq!(de_risk(&e, &f, 10_0000000, 2_0000000), Ok(()));
    let none = Err(Ok(VaultError::NoPriceHistory));
    assert_eq!(vault.try_deposit(&f.user, &1_0000000i128, &f.user), none);
}

#[test]
fn test_a_prices_answer_that_cannot_be_read_reads_as_no_history() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let (vault, feed) = vault_on_stand_in_feed(&e, &f);
    let feed_client = StandInFeedClient::new(&e, &feed);
    let p = 2 * PRICE_SCALE;
    let rsk = symbol_short!("RSK");
    let last: Val = PriceData {
        price: p,
        timestamp: 100_000,
    }
    .into_val(&e);
    let none = Err(Ok(VaultError::NoPriceHistory));

    // The answer is a number, not a list.
    feed_client.set_answer(&rsk, &last, &7u32.into_val(&e));
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // A list of numbers, not of price records.
    let numbers: Option<Vec<i128>> = Some(vec![&e, p, p, p, p]);
    feed_client.set_answer(&rsk, &last, &numbers.into_val(&e));
    assert_eq!(vault.try_safe_price(&f.risky), none);

    // Three good records and one that the vault cannot read.
    let mut mixed: Vec<Val> = Vec::new(&e);
    for seconds_before in [300u64, 600, 900] {
        let record = PriceData {
            price: p,
            timestamp: 100_000 - seconds_before,
        };
        mixed.push_back(record.into_val(&e));
    }
    mixed.push_back(p.into_val(&e));
    feed_client.set_answer(&rsk, &last, &mixed.into_val(&e));
    assert_eq!(vault.try_safe_price(&f.risky), none);
}

#[test]
fn test_a_failing_lastprice_call_is_price_unavailable() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let (vault, feed) = vault_on_stand_in_feed(&e, &f);
    let feed_client = StandInFeedClient::new(&e, &feed);
    let p = 2 * PRICE_SCALE;
    let rsk = symbol_short!("RSK");
    let unavailable = Err(Ok(VaultError::PriceUnavailable));

    // The answer is a number, not a price record.
    let records: Option<Vec<PriceData>> = None;
    feed_client.set_answer(&rsk, &p.into_val(&e), &records.into_val(&e));
    assert_eq!(vault.try_safe_price(&f.risky), unavailable);

    // The call fails.
    set_feed_answer(&e, &feed, &rsk, p, &[(300, p), (600, p), (900, p)]);
    assert_eq!(vault.safe_price(&f.risky), p);
    feed_client.set_failing(&rsk, &symbol_short!("lastprice"));
    assert_eq!(vault.try_safe_price(&f.risky), unavailable);
}

// ===========================================================================
// Stop latch and restart delay. A call that sees the value at or under the
// floor on checked prices records the stop. Only `start_epoch` clears it, after
// `restart_delay`. RestartTooEarly = #48, NoShares = #50.
// ===========================================================================

/// The `epoch` event of the vault of `f`.
fn epoch_event(
    e: &Env,
    f: &StratFix,
    kind: &str,
    value: i128,
    state: &EpochState,
) -> ContractEvent {
    let event = events::EpochChanged {
        kind: Symbol::new(e, kind),
        value,
        initial: state.initial,
        hwm: state.hwm,
        floor: state.floor,
        stopped_at: state.stopped_at,
    };
    event.to_xdr(e, &f.vault)
}

/// The epoch of the fixture, with the stop recorded at `stopped_at`.
fn first_epoch(stopped_at: u64) -> EpochState {
    EpochState {
        initial: SHARE_START,
        hwm: SHARE_START,
        floor: FLOOR_START,
        active: true,
        stopped_at,
    }
}

#[test]
fn test_record_stop_latches_and_emits_epoch_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let value = vault.share_value_safe();
    e.ledger().set_timestamp(100_050);

    assert_eq!(vault.record_stop(), 100_050);
    let state = first_epoch(100_050);
    let vault_events = e.events().all().filter_by_contract(&f.vault);
    let stopped = epoch_event(&e, &f, "stop", value, &state);
    assert_eq!(vault_events, std::vec![stopped]);
    assert_eq!(vault.get_epoch(), state);
}

#[test]
fn test_record_stop_refused_above_the_floor() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let not_stopped = Err(Ok(VaultError::StrategyNotStopped));
    assert_eq!(vault.try_record_stop(), not_stopped);
    assert_eq!(vault.get_epoch(), first_epoch(0));
}

#[test]
fn test_record_stop_without_an_epoch_is_refused() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    let no_epoch = Err(Ok(VaultError::EpochNotStarted));
    assert_eq!(vault.try_record_stop(), no_epoch);
}

#[test]
fn test_record_stop_returns_the_stored_time() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);

    // The value recovers and the oracle goes stale. The stop stays, and the
    // call reads no price.
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let safe = PRICE_SCALE;
    oracle.set(&symbol_short!("RSK"), &safe, &safe, &100_000u64);
    e.ledger().set_timestamp(100_000 + TEST_STALENESS + 1);
    assert_eq!(vault.record_stop(), 100_000);
    let vault_events = e.events().all().filter_by_contract(&f.vault);
    assert!(vault_events.events().is_empty());
    assert_eq!(vault.get_epoch(), first_epoch(100_000));
}

#[test]
fn test_record_stop_needs_no_signature_and_works_while_paused() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    vault.pause(&vault.get_admin());
    e.set_auths(&[]);
    assert_eq!(vault.record_stop(), 100_000);
}

#[test]
fn test_record_stop_needs_checked_prices() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");

    // The base quote is 1.0, and its older records are at 1.2.
    oracle.set(&xlm, &PRICE_SCALE, &(PRICE_SCALE * 12 / 10), &100_000u64);
    let deviation = Err(Ok(VaultError::OracleDeviation));
    assert_eq!(vault.try_record_stop(), deviation);
    oracle.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    oracle.set_older(&xlm, &None);
    let none = Err(Ok(VaultError::NoPriceHistory));
    assert_eq!(vault.try_record_stop(), none);
    assert_eq!(vault.get_epoch(), first_epoch(0));
}

#[test]
fn test_refused_deposit_does_not_latch() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let stopped = Err(Ok(VaultError::StrategyStopped));
    assert_eq!(vault.try_deposit(&f.user, &1_0000000i128, &f.user), stopped);
    assert_eq!(vault.try_mint(&f.user, &1_0000000i128, &f.user), stopped);
    assert_eq!(vault.get_epoch(), first_epoch(0));
}

#[test]
fn test_de_risk_trade_latches_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let value = vault.share_value_safe();
    e.ledger().set_timestamp(100_100);

    // 10 base buy 2 safe at 5.0 base per safe token.
    assert_eq!(de_risk(&e, &f, 10_0000000, 2_0000000), Ok(()));
    let state = first_epoch(100_100);
    let all = e.events().all().filter_by_contract(&f.vault);
    let vault_events = all.events();
    assert_eq!(vault_events.len(), 2);
    assert_eq!(vault_events[0], epoch_event(&e, &f, "stop", value, &state));
    assert_eq!(vault.get_epoch(), state);
}

/// The trade sees the value before and after the swap. Either one at or under
/// the floor records the stop.
#[test]
fn test_de_risk_trade_latches_on_the_value_before_or_after() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    e.ledger().set_timestamp(100_100);

    // 200 base buy 100 safe, worth 500 base: the value after is over the floor.
    assert_eq!(de_risk(&e, &f, 200_0000000, 100_0000000), Ok(()));
    assert!(vault.share_value_safe() > FLOOR_START);
    assert_eq!(vault.get_epoch().stopped_at, 100_100);

    // 798.8 base and 100.6 safe at 4.0 base per safe token: 300.3 safe, over
    // the floor of 300. 200 base buy 49.5 safe, 1% under the oracle price: the
    // value after is 299.8.
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    assert_eq!(de_risk(&e, &f, 201_2000000, 100_6000000), Ok(()));
    advance_with_prices(&e, &f, 100_100, 4 * PRICE_SCALE);
    assert!(!vault.strategy_stopped());
    assert_eq!(de_risk(&e, &f, 200_0000000, 49_5000000), Ok(()));
    assert!(vault.share_value_safe() <= FLOOR_START);
    assert_eq!(vault.get_epoch().stopped_at, 100_100);
}

/// After the stop, an exit in kind reads no price of a token that the vault
/// does not hold.
#[test]
fn test_redeem_in_kind_after_the_stop_reads_no_price_of_a_token_not_held() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // The vault holds only base. The safe token rises to 5.0 base: 200 safe.
    let safe = 5 * PRICE_SCALE;
    oracle.set(&symbol_short!("RSK"), &safe, &safe, &100_000u64);
    vault.record_stop();

    // The safe quote goes stale. The base quote stays new.
    let now = 100_000 + TEST_STALENESS + 1;
    e.ledger().set_timestamp(now);
    oracle.set(&symbol_short!("XLM"), &PRICE_SCALE, &PRICE_SCALE, &now);
    let shares = vault.balance(&f.user) / 2;
    let payout = vault.redeem_in_kind(&f.user, &shares, &f.user);
    assert_eq!(payout.len(), 1);
}

#[test]
fn test_redeem_in_kind_latches_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let value = vault.share_value_safe();
    e.ledger().set_timestamp(100_100);

    let shares = vault.balance(&f.user) / 2;
    assert_eq!(vault.redeem_in_kind(&f.user, &shares, &f.user).len(), 2);
    let state = first_epoch(100_100);
    let all = e.events().all().filter_by_contract(&f.vault);
    let vault_events = all.events();
    assert_eq!(vault_events.len(), 2);
    assert_eq!(vault_events[0], epoch_event(&e, &f, "stop", value, &state));
    assert_eq!(vault.get_epoch(), state);
}

#[test]
fn test_unchecked_prices_store_no_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");
    e.ledger().set_timestamp(100_100);

    // The base quote deviates from its older records. A de-risk trade passes
    // and sees the value under the floor, but it writes no stop.
    oracle.set(&xlm, &PRICE_SCALE, &(PRICE_SCALE * 12 / 10), &100_000u64);
    assert_eq!(de_risk(&e, &f, 10_0000000, 2_0000000), Ok(()));
    assert_eq!(vault.get_epoch(), first_epoch(0));

    // The base quote has no history. The exit in kind pays, and writes no stop.
    oracle.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    oracle.set_older(&xlm, &None);
    let shares = vault.balance(&f.user) / 2;
    assert_eq!(vault.redeem_in_kind(&f.user, &shares, &f.user).len(), 2);
    assert_eq!(vault.get_epoch(), first_epoch(0));
}

#[test]
fn test_no_ratchet_while_latched() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let epoch = vault.get_epoch();

    // The safe token falls to 1.0 base: the share value is a new high. A
    // de-risk trade passes and leaves the epoch as it is.
    advance_with_prices(&e, &f, 100_100, PRICE_SCALE);
    assert!(vault.share_value_safe() > epoch.hwm);
    assert_eq!(de_risk(&e, &f, 10_0000000, 10_0000000), Ok(()));
    assert_eq!(vault.get_epoch(), epoch);
}

/// The stop stays when the value recovers, for example after a donation.
#[test]
fn test_stop_stays_when_the_value_recovers() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);

    // A stranger sends 3000 base: the value is far over the floor.
    let donor = Address::generate(&e);
    token::StellarAssetClient::new(&e, &f.base).mint(&donor, &3_000_0000000i128);
    token::Client::new(&e, &f.base).transfer(&donor, &f.vault, &3_000_0000000i128);
    assert!(vault.share_value_safe() > FLOOR_START);

    assert!(vault.strategy_stopped());
    assert!(vault.de_risk_state().stopped);
    let stopped = Err(Ok(VaultError::StrategyStopped));
    assert_eq!(vault.try_deposit(&f.user, &1_0000000i128, &f.user), stopped);
    e.ledger().set_timestamp(100_100);
    let add = add_risk(&e, &f, 10_0000000, 50_0000000);
    assert_eq!(add, Err(VaultError::StrategyStopped));
    let shares = vault.balance(&f.user) / 2;
    assert_eq!(vault.redeem_in_kind(&f.user, &shares, &f.user).len(), 2);
}

#[test]
fn test_add_risk_after_the_stop_is_refused_before_any_price_read() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    e.ledger().set_timestamp(100_000 + TEST_STALENESS + 1);
    let add = add_risk(&e, &f, 10_0000000, 50_0000000);
    assert_eq!(add, Err(VaultError::StrategyStopped));
    let sell = de_risk(&e, &f, 10_0000000, 2_0000000);
    assert_eq!(sell, Err(VaultError::OracleStale));
    assert_eq!(vault.get_nonce(), 1);
}

/// The gate of a trade refuses risk after the stop by itself, also when
/// `execute` does not refuse the trade first. A trade into the safe asset
/// passes and writes nothing: no ratchet on a new high, no new stop time.
#[test]
fn test_trade_gate_refuses_risk_after_the_stop_by_itself() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let epoch = vault.get_epoch();
    e.ledger().set_timestamp(100_100);
    let high = epoch.hwm * 2;
    let low = epoch.floor / 2;
    e.as_contract(&f.vault, || {
        for checked in [true, false] {
            let add = crate::floor::check_trade(&e, true, checked, high, high);
            assert_eq!(add, Err(VaultError::StrategyStopped));
            let sell = crate::floor::check_trade(&e, false, checked, high, high);
            assert_eq!(sell, Ok(()));
            let sell = crate::floor::check_trade(&e, false, checked, low, low);
            assert_eq!(sell, Ok(()));
        }
    });
    assert_eq!(vault.get_epoch(), epoch);
}

#[test]
fn test_fees_run_while_stopped() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let recipient = enable_management_fee(&e, &vault);
    advance_with_prices(&e, &f, 100_000 + 31_536_000, 5 * PRICE_SCALE);

    // One year at 1% of a NAV of 1300 base.
    assert_eq!(vault.collect_fees(), (13_0000000, 0));
    assert!(vault.balance(&recipient) > 0);
}

#[test]
fn test_epoch_ends_when_supply_reaches_zero() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let shares = vault.balance(&f.user);

    let assets = vault.redeem(&f.user, &shares, &f.user);
    let ended = epoch_event(&e, &f, "end", 0, &first_epoch(0));
    let withdraw = events::Withdraw {
        owner: f.user.clone(),
        receiver: f.user.clone(),
        assets,
        shares,
    };
    let vault_events = e.events().all().filter_by_contract(&f.vault);
    let withdraw = withdraw.to_xdr(&e, &f.vault);
    assert_eq!(vault_events, std::vec![ended, withdraw]);
    let no_epoch = EpochState {
        initial: 0,
        hwm: 0,
        floor: 0,
        active: false,
        stopped_at: 0,
    };
    assert_eq!(vault.get_epoch(), no_epoch);

    // With no epoch, a deposit is open, and a new epoch needs its shares.
    let no_shares = Err(Ok(VaultError::NoShares));
    assert_eq!(vault.try_start_epoch(), no_shares);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    assert!(vault.start_epoch().active);
}

#[test]
fn test_epoch_ends_after_the_stop_when_supply_reaches_zero() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);

    // The last holder leaves in kind. The `end` event keeps the stop time.
    vault.redeem_in_kind(&f.user, &vault.balance(&f.user), &f.user);
    let ended = epoch_event(&e, &f, "end", 0, &first_epoch(100_000));
    let all = e.events().all().filter_by_contract(&f.vault);
    let vault_events = all.events();
    assert_eq!(vault_events.len(), 2);
    assert_eq!(vault_events[0], ended);
    assert!(!vault.get_epoch().active);
    assert_eq!(vault.get_epoch().stopped_at, 0);
    assert!(!vault.strategy_stopped());
}

#[test]
fn test_burn_of_the_last_share_ends_the_epoch() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.burn(&f.user, &(vault.balance(&f.user) - 1));
    assert!(vault.get_epoch().active);
    vault.burn(&f.user, &1i128);
    assert!(!vault.get_epoch().active);
}

#[test]
fn test_start_epoch_refused_under_the_floor_until_the_stop_is_recorded() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let live = Err(Ok(VaultError::EpochActive));
    assert_eq!(vault.try_start_epoch(), live);
    vault.record_stop();
    assert_eq!(vault.start_epoch().stopped_at, 0);
}

#[test]
fn test_start_epoch_waits_for_the_restart_delay() {
    let e = Env::default();
    let f = setup_strategy_with_delay(&e, true, 86_400);
    let vault = stopped_vault(&e, &f);
    let crash = 5 * PRICE_SCALE;

    advance_with_prices(&e, &f, 100_000 + 86_399, crash);
    let too_early = Err(Ok(VaultError::RestartTooEarly));
    assert_eq!(vault.try_start_epoch(), too_early);

    // At the end of the delay, the new epoch needs checked prices.
    advance_with_prices(&e, &f, 100_000 + 86_400, crash);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    oracle.set_older(&symbol_short!("XLM"), &None);
    let none = Err(Ok(VaultError::NoPriceHistory));
    assert_eq!(vault.try_start_epoch(), none);

    advance_with_prices(&e, &f, 100_000 + 86_400, crash);
    let epoch = vault.start_epoch();
    assert_eq!(epoch.stopped_at, 0);
    assert!(!vault.strategy_stopped());
    assert!(vault.deposit(&f.user, &1_0000000i128, &f.user) > 0);
}

#[test]
fn test_start_epoch_needs_shares() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let no_shares = Err(Ok(VaultError::NoShares));
    assert_eq!(vault.try_start_epoch(), no_shares);

    // A donation is no share.
    token::StellarAssetClient::new(&e, &f.base).mint(&f.vault, &1i128);
    assert_eq!(vault.try_start_epoch(), no_shares);
}

#[test]
fn test_start_epoch_runs_the_fee_step_first() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = stopped_vault(&e, &f);
    let recipient = enable_management_fee(&e, &vault);
    advance_with_prices(&e, &f, 100_000 + 31_536_000, 5 * PRICE_SCALE);
    let value_before_fees = vault.share_value_safe();

    let epoch = vault.start_epoch();
    assert!(vault.balance(&recipient) > 0);
    assert!(epoch.initial < value_before_fees);
    assert_eq!(epoch.initial, vault.share_value_safe());
    assert_eq!(vault.collect_fees(), (0, 0));
}

// ---------------------------------------------------------------------------
// The view of the keeper for a trade into the safe asset.
// ---------------------------------------------------------------------------

#[test]
fn test_de_risk_state_answers_in_a_deviating_round() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let xlm = symbol_short!("XLM");

    // A fast fall of the base: 10% under the mean of its older records. Each
    // view of today refuses, and the new view answers.
    let fallen = PRICE_SCALE * 9 / 10;
    oracle.set(&xlm, &fallen, &PRICE_SCALE, &100_100u64);
    let deviation = Err(Ok(VaultError::OracleDeviation));
    assert_eq!(vault.try_share_value_safe(), deviation);
    assert_eq!(vault.try_safe_price(&f.risky), deviation);
    let state = vault.de_risk_state();
    assert!(!state.checked);

    // The same last prices, with older records that agree, give the same
    // values through the views of today.
    oracle.set(&xlm, &fallen, &fallen, &100_100u64);
    let expected = DeRiskState {
        nav: vault.total_assets(),
        share_value: vault.share_value_safe(),
        floor: FLOOR_START,
        stopped: false,
        stopped_at: 0,
        safe_price: vault.safe_price(&f.risky),
        checked: false,
    };
    assert_eq!(state, expected);
    assert!(vault.de_risk_state().checked);

    // The keeper sizes a trade from the answer: 100 base buy 45 safe.
    oracle.set(&xlm, &fallen, &PRICE_SCALE, &100_100u64);
    let out = 100_0000000 * PRICE_SCALE / state.safe_price;
    assert_eq!(out, 45_0000000);
    assert_eq!(de_risk(&e, &f, 100_0000000, out), Ok(()));
}

#[test]
fn test_de_risk_state_answers_with_no_history() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let checked = vault.de_risk_state();
    assert!(checked.checked);

    oracle.set_older(&symbol_short!("XLM"), &None);
    let none = Err(Ok(VaultError::NoPriceHistory));
    assert_eq!(vault.try_safe_price(&f.risky), none);
    let state = vault.de_risk_state();
    let expected = DeRiskState {
        checked: false,
        ..checked
    };
    assert_eq!(state, expected);
}

#[test]
fn test_de_risk_state_fails_on_a_bad_quote() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    let safe = 2 * PRICE_SCALE;
    let unavailable = Err(Ok(VaultError::PriceUnavailable));

    // A quote of zero, and a quote dated after the ledger time.
    oracle.set(&rsk, &0i128, &safe, &100_100u64);
    assert_eq!(vault.try_de_risk_state(), unavailable);
    oracle.set(&rsk, &safe, &safe, &100_101u64);
    assert_eq!(vault.try_de_risk_state(), unavailable);

    // A stale quote.
    oracle.set(&rsk, &safe, &safe, &100_100u64);
    e.ledger().set_timestamp(100_100 + TEST_STALENESS + 1);
    let stale = Err(Ok(VaultError::OracleStale));
    assert_eq!(vault.try_de_risk_state(), stale);

    // No quote for the symbol.
    e.ledger().set_timestamp(100_100);
    let mut cfg = vault.get_config();
    let unknown = symbol_short!("NONE");
    cfg.asset_symbols.set(f.risky.clone(), unknown);
    vault.set_config(&cfg);
    assert_eq!(vault.try_de_risk_state(), unavailable);
}

#[test]
fn test_de_risk_state_gives_the_stop_and_writes_nothing() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // Under the floor, with a deviating base quote: the view sees the stop.
    let xlm = symbol_short!("XLM");
    oracle.set(&xlm, &PRICE_SCALE, &(PRICE_SCALE * 12 / 10), &100_000u64);
    let state = vault.de_risk_state();
    assert!(state.stopped && !state.checked);
    assert_eq!((state.floor, state.stopped_at), (FLOOR_START, 0));

    // On checked prices the view still records nothing.
    oracle.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_000u64);
    assert!(vault.de_risk_state().stopped);
    assert_eq!(vault.get_epoch(), first_epoch(0));

    vault.record_stop();
    let state = vault.de_risk_state();
    assert!(state.stopped && state.checked);
    assert_eq!(state.stopped_at, 100_000);
}

#[test]
fn test_de_risk_state_without_an_epoch() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    let state = vault.de_risk_state();
    let expected = DeRiskState {
        nav: 1_000_0000000,
        share_value: SHARE_START,
        floor: 0,
        stopped: false,
        stopped_at: 0,
        safe_price: 2 * PRICE_SCALE,
        checked: true,
    };
    assert_eq!(state, expected);
}

// ---------------------------------------------------------------------------
// Exit in kind before the stop: the base asset first.
// ---------------------------------------------------------------------------

#[test]
fn test_redeem_in_kind_pays_base_first_above_the_floor() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    vault.pause(&vault.get_admin());

    // 800 base and 100 safe at 2.0. Half of the shares is worth about 500
    // base, and the base balance pays all of it, as `redeem` does.
    let shares = vault.balance(&f.user) / 2;
    let value = vault.preview_redeem(&shares);
    let payout = vault.redeem_in_kind(&f.user, &shares, &f.user);
    assert_eq!(payout, vec![&e, (f.base.clone(), value)]);
    let safe_left = token::Client::new(&e, &f.risky).balance(&f.vault);
    assert_eq!(safe_left, 100_0000000);
}

#[test]
fn test_redeem_in_kind_pays_the_rest_in_the_other_tokens() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let receiver = Address::generate(&e);

    // 90% of the shares is worth about 900 base: all 800 base, and the rest
    // as a fraction of the 100 safe, which are worth 200 base.
    let shares = vault.balance(&f.user) * 9 / 10;
    let value = vault.preview_redeem(&shares);
    let safe_out = 100_0000000 * (value - 800_0000000) / 200_0000000;
    let payout = vault.redeem_in_kind(&f.user, &shares, &receiver);
    let expected = vec![
        &e,
        (f.base.clone(), 800_0000000i128),
        (f.risky.clone(), safe_out),
    ];
    assert_eq!(payout, expected);
    let base = token::Client::new(&e, &f.base);
    let safe = token::Client::new(&e, &f.risky);
    assert_eq!(base.balance(&receiver), 800_0000000);
    assert_eq!(safe.balance(&receiver), safe_out);
    assert_eq!(vault.get_epoch(), first_epoch(0));
}

#[test]
fn test_redeem_in_kind_before_the_stop_refuses_shares_too_small_to_pay() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let nothing = Err(Ok(VaultError::InvalidRedeemAmount));
    assert_eq!(vault.try_redeem_in_kind(&f.user, &1i128, &f.user), nothing);
}

#[test]
fn test_redeem_in_kind_without_an_epoch_pays_base_first() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    let shares = vault.balance(&f.user) / 4;
    let value = vault.preview_redeem(&shares);
    let payout = vault.redeem_in_kind(&f.user, &shares, &f.user);
    assert_eq!(payout, vec![&e, (f.base.clone(), value)]);
}

/// Each exit in kind pays at most the value of its shares at the prices of
/// the call. It pays less by at most one unit of each other token, and two base
/// units for the rounded-up value of the other tokens.
#[test]
fn test_redeem_in_kind_never_pays_more_than_the_value_of_the_shares() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // 100 base, 450 safe and 30 of a third token.
    assert_eq!(de_risk(&e, &f, 900_0000000, 450_0000000), Ok(()));
    let third = new_token(&e);
    token::StellarAssetClient::new(&e, &third).mint(&f.vault, &30_0000000i128);
    let mut cfg = vault.get_config();
    allow(&mut cfg, third.clone());
    vault.set_config(&cfg);

    let cases = [
        (7, 2 * PRICE_SCALE + 12_345, 3 * PRICE_SCALE - 777),
        (3, 2 * PRICE_SCALE - 98_765, 3 * PRICE_SCALE + 1),
        (5, 2 * PRICE_SCALE + 1, 3 * PRICE_SCALE - 3),
        (2, 2 * PRICE_SCALE + 3_333_333, 3 * PRICE_SCALE + 7_777_777),
        (1, 2 * PRICE_SCALE - 1, 3 * PRICE_SCALE - 1),
    ];
    for (part, safe_price, third_price) in cases {
        let (rsk, oth) = (symbol_short!("RSK"), symbol_short!("OTH"));
        oracle.set(&rsk, &safe_price, &safe_price, &100_000u64);
        oracle.set(&oth, &third_price, &third_price, &100_000u64);
        assert!(!vault.strategy_stopped());
        let shares = vault.balance(&f.user) / part;
        let value = vault.preview_redeem(&shares);
        let payout = vault.redeem_in_kind(&f.user, &shares, &f.user);

        // The value of the payout, scaled by PRICE_SCALE.
        let mut paid = 0i128;
        for (token_addr, amount) in payout.iter() {
            let price = if token_addr == f.base {
                PRICE_SCALE
            } else if token_addr == f.risky {
                safe_price
            } else {
                third_price
            };
            paid += amount * price;
        }
        assert!(paid <= value * PRICE_SCALE, "case {part}: over the value");
        let least = value * PRICE_SCALE - (safe_price + third_price + 2 * PRICE_SCALE);
        assert!(paid >= least, "case {part}: too little");
    }
    assert_eq!(vault.total_supply(), 0);
}

/// The fraction divides by the value of the other tokens rounded up. A token
/// with a low price and a large balance shows the rounding.
#[test]
fn test_redeem_in_kind_divides_by_the_other_value_rounded_up() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // 1000 base, and 1_000_000 of a third token at 0.001 base and a fraction.
    let third = new_token(&e);
    let balance = 1_000_000_0000000i128;
    token::StellarAssetClient::new(&e, &third).mint(&f.vault, &balance);
    let mut cfg = vault.get_config();
    allow(&mut cfg, third.clone());
    vault.set_config(&cfg);
    let price = PRICE_SCALE / 1_000 + 7;
    oracle.set(&symbol_short!("OTH"), &price, &price, &100_000u64);

    let shares = vault.balance(&f.user) * 3 / 4;
    let rest = vault.preview_redeem(&shares) - 1_000_0000000;
    let others = (balance * price + PRICE_SCALE - 1) / PRICE_SCALE;
    let payout = vault.redeem_in_kind(&f.user, &shares, &f.user);
    let expected = vec![
        &e,
        (f.base.clone(), 1_000_0000000i128),
        (third, balance * rest / others),
    ];
    assert_eq!(payout, expected);
}

#[test]
fn test_last_holder_can_leave_in_kind() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let receiver = Address::generate(&e);

    let payout = vault.redeem_in_kind(&f.user, &vault.balance(&f.user), &receiver);
    assert_eq!(payout.len(), 2);
    assert_eq!(vault.total_supply(), 0);
    assert!(!vault.get_epoch().active);
    // The virtual offset keeps less than one base unit of value in the vault.
    let base_out = token::Client::new(&e, &f.base).balance(&receiver);
    assert_eq!(base_out, 800_0000000);
    let safe_left = token::Client::new(&e, &f.risky).balance(&f.vault);
    assert!(safe_left <= 1);
}

/// A deposit and an exit in kind in a row return only base: the depositor
/// cannot swap base for the safe token at the oracle price.
#[test]
fn test_deposit_then_redeem_in_kind_returns_only_base() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);

    // The vault holds only the safe token: 1000 base sold for 500 safe.
    assert_eq!(de_risk(&e, &f, 1_000_0000000, 500_0000000), Ok(()));
    let attacker = Address::generate(&e);
    token::StellarAssetClient::new(&e, &f.base).mint(&attacker, &300_0000000i128);

    let shares = vault.deposit(&attacker, &300_0000000i128, &attacker);
    let payout = vault.redeem_in_kind(&attacker, &shares, &attacker);
    assert_eq!(payout.len(), 1);
    let (token_addr, amount) = payout.get_unchecked(0);
    assert_eq!(token_addr, f.base);
    assert!(amount <= 300_0000000);
    assert_eq!(token::Client::new(&e, &f.risky).balance(&attacker), 0);
}

/// A donation of the safe token lifts the claim of each holder, so the donor
/// gets back only his part of it.
#[test]
fn test_safe_token_donation_does_not_open_a_cheap_swap() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    assert_eq!(de_risk(&e, &f, 1_000_0000000, 500_0000000), Ok(()));

    let attacker = Address::generate(&e);
    token::StellarAssetClient::new(&e, &f.base).mint(&attacker, &300_0000000i128);
    token::StellarAssetClient::new(&e, &f.risky).mint(&attacker, &100_0000000i128);
    let shares = vault.deposit(&attacker, &300_0000000i128, &attacker);
    token::Client::new(&e, &f.risky).transfer(&attacker, &f.vault, &100_0000000i128);
    vault.redeem_in_kind(&attacker, &shares, &attacker);

    // 300 base and 100 safe (worth 200 base) went in. Less comes back.
    let base_back = token::Client::new(&e, &f.base).balance(&attacker);
    let safe_back = token::Client::new(&e, &f.risky).balance(&attacker);
    assert_eq!(base_back, 300_0000000);
    assert!(base_back + 2 * safe_back < 500_0000000);
}

#[test]
fn test_max_withdraw_is_limited_by_the_base_balance() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);

    // The shares are worth about 1000 base, and the vault holds 800 base.
    let shares = vault.balance(&f.user);
    assert!(vault.preview_redeem(&shares) > 800_0000000);
    assert_eq!(vault.max_withdraw(&f.user), 800_0000000);
    let max_shares = vault.max_redeem(&f.user);
    assert!(max_shares < shares);
    assert!(vault.preview_redeem(&max_shares) <= 800_0000000);
    assert!(vault.preview_redeem(&(max_shares + 1_000)) > 800_0000000);
    assert!(vault.redeem(&f.user, &max_shares, &f.user) <= 800_0000000);

    // A holder whose shares are worth less than the base balance.
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let other = Address::generate(&e);
    vault.transfer(&f.user, &other, &(vault.balance(&f.user) / 10));
    let value = vault.preview_redeem(&vault.balance(&other));
    assert_eq!(vault.max_withdraw(&other), value);
    assert_eq!(vault.max_redeem(&other), vault.balance(&other));
    let other_shares = vault.balance(&other);
    assert_eq!(vault.withdraw(&other, &value, &other), other_shares);
}

// ===========================================================================
// Config bounds. The constructor and `set_config` share one validator.
// InvalidConfig = #32, ImmutableConfig = #33, TokenStillHeld = #34.
// ===========================================================================

/// A token stand-in for the config rules. It reports the decimals of its
/// constructor and the balance that a test sets, and a test can make its calls
/// fail. The tokens of the fixtures have 7 decimals.
#[contract]
pub struct StandInToken;

#[contractimpl]
impl StandInToken {
    pub fn __constructor(e: Env, decimals: u32) {
        e.storage().instance().set(&symbol_short!("dec"), &decimals);
    }

    pub fn set_balance(e: Env, amount: i128) {
        e.storage().instance().set(&symbol_short!("bal"), &amount);
    }

    pub fn set_failing(e: Env, failing: bool) {
        e.storage().instance().set(&symbol_short!("fail"), &failing);
    }

    pub fn decimals(e: Env) -> u32 {
        fail_if_set(&e);
        e.storage().instance().get(&symbol_short!("dec")).unwrap()
    }

    pub fn balance(e: Env, _id: Address) -> i128 {
        fail_if_set(&e);
        let stored = e.storage().instance().get(&symbol_short!("bal"));
        stored.unwrap_or(0)
    }
}

fn fail_if_set(e: &Env) {
    let failing = e.storage().instance().get(&symbol_short!("fail"));
    if failing.unwrap_or(false) {
        panic!("the token call fails");
    }
}

/// Deploy a vault whose admin holds each role. A constructor that fails gives
/// its contract error code, read from the panic of `register`.
fn try_deploy(e: &Env, base: &Address, config: &StrategyConfig) -> Result<Address, Option<u32>> {
    try_deploy_with_cap(e, base, config, TEST_DEPOSIT_CAP)
}

/// `try_deploy` with a deposit cap.
fn try_deploy_with_cap(
    e: &Env,
    base: &Address,
    config: &StrategyConfig,
    cap: i128,
) -> Result<Address, Option<u32>> {
    let admin = Address::generate(e);
    let name = String::from_str(e, "VS");
    let args = StrategyVaultContractArgs::__constructor(
        &admin, base, &admin, &admin, &admin, &name, &name, config, &cap,
    );
    let deploy = || e.register(StrategyVaultContract, args);
    let panic = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(deploy)) {
        Ok(vault) => return Ok(vault),
        Err(panic) => panic,
    };
    let marker = "constructor invocation has failed with error\", Error(Contract, #";
    let text = panic.downcast_ref::<std::string::String>();
    let code = text.and_then(|text| text.split(marker).nth(1));
    Err(code.and_then(|code| code.split(')').next()?.parse().ok()))
}

/// A valid config for a new vault that allows its base and one safe token.
fn two_token_config(e: &Env) -> (Address, StrategyConfig) {
    let base = new_token(e);
    let safe = new_token(e);
    let mut syms = Map::new(e);
    syms.set(base.clone(), symbol_short!("XLM"));
    syms.set(safe.clone(), symbol_short!("RSK"));
    let allowed = vec![e, base.clone(), safe.clone()];
    let reflector = Address::generate(e);
    let config = make_config(1_000_0000000, 60, allowed, reflector, syms, safe);
    (base, config)
}

/// Put `token` in the allowlist, with a price symbol.
fn allow(cfg: &mut StrategyConfig, token: Address) {
    cfg.allowed_tokens.push_back(token.clone());
    cfg.asset_symbols.set(token, symbol_short!("OTH"));
}

/// Each limit of the config: the field, a value at the limit, and the next
/// value outside. For a list, the value is its length.
const BOUND_CASES: [(&str, i128, i128); 18] = [
    ("max_trade_size", 1, 0),
    ("max_trade_size", 1, -1),
    ("cooldown_period", 86_400, 86_401),
    ("allowed_tokens", 1, 0),
    ("allowed_tokens", 4, 5),
    ("allowed_routers", 4, 5),
    ("max_slippage_bps", 500, 501),
    ("floor_bps", 1, 0),
    ("floor_bps", 9_500, 9_501),
    ("deviation_bps", 100, 99),
    ("deviation_bps", 2_000, 2_001),
    ("staleness", 400, 399),
    ("staleness", 3_600, 3_601),
    ("decimals_offset", 6, 7),
    ("mgmt_fee_bps", 500, 501),
    ("perf_fee_bps", 3_000, 3_001),
    ("entry_fee_bps", 100, 101),
    ("restart_delay", 2_592_000, 2_592_001),
];

/// Give one field of `cfg` the `value`. A shorter token list loses its last
/// token, so the base stays to the end. The base becomes the safe asset when
/// the safe token leaves.
fn set_field(e: &Env, cfg: &mut StrategyConfig, field: &str, value: i128) {
    match field {
        "max_trade_size" => cfg.max_trade_size = value,
        "cooldown_period" => cfg.cooldown_period = value as u64,
        "allowed_tokens" => {
            for _ in value as u32..cfg.allowed_tokens.len() {
                cfg.allowed_tokens.pop_back();
            }
            for _ in cfg.allowed_tokens.len()..value as u32 {
                allow(cfg, new_token(e));
            }
            if !cfg.allowed_tokens.contains(&cfg.safe_asset) {
                if let Some(base) = cfg.allowed_tokens.first() {
                    cfg.safe_asset = base;
                }
            }
        }
        "allowed_routers" => {
            for _ in cfg.allowed_routers.len()..value as u32 {
                cfg.allowed_routers.push_back(Address::generate(e));
            }
        }
        "max_slippage_bps" => cfg.max_slippage_bps = value as u32,
        "floor_bps" => cfg.floor_bps = value as u32,
        "deviation_bps" => cfg.deviation_bps = value as u32,
        "staleness" => cfg.staleness = value as u64,
        "decimals_offset" => cfg.decimals_offset = value as u32,
        "mgmt_fee_bps" => cfg.mgmt_fee_bps = value as u32,
        "perf_fee_bps" => cfg.perf_fee_bps = value as u32,
        "entry_fee_bps" => cfg.entry_fee_bps = value as u32,
        "restart_delay" => cfg.restart_delay = value as u64,
        other => panic!("no field {other}"),
    }
}

#[test]
fn test_config_bounds_refused_in_constructor_and_set_config() {
    let e = Env::default();
    e.mock_all_auths();
    let (base, valid) = two_token_config(&e);

    for (field, limit, outside) in BOUND_CASES {
        let mut good = valid.clone();
        set_field(&e, &mut good, field, limit);
        let mut bad = good.clone();
        set_field(&e, &mut bad, field, outside);
        let case = std::format!("{field} {outside}");

        assert_eq!(try_deploy(&e, &base, &bad), Err(Some(32)), "{case}");
        let deployed = try_deploy(&e, &base, &good);
        assert!(deployed.is_ok(), "{field} {limit} is refused");
        let vault = StrategyVaultContractClient::new(&e, &deployed.unwrap());
        let invalid = Err(Ok(VaultError::InvalidConfig));
        assert_eq!(vault.try_set_config(&bad), invalid, "{case}");
        assert_eq!(vault.try_set_config(&good), Ok(Ok(())), "{field} {limit}");
        assert_eq!(vault.get_config(), good, "{case}");
    }
}

#[test]
fn test_set_config_refuses_a_change_of_decimals_offset() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    // Each value is inside the limit. Only the change is refused.
    for offset in [TEST_DECIMALS_OFFSET - 1, TEST_DECIMALS_OFFSET + 1] {
        let mut cfg = vault.get_config();
        cfg.decimals_offset = offset;
        let fixed = Err(Ok(VaultError::ImmutableConfig));
        assert_eq!(vault.try_set_config(&cfg), fixed);
    }
    assert_eq!(vault.get_config().decimals_offset, TEST_DECIMALS_OFFSET);
}

#[test]
fn test_set_config_refuses_a_change_of_restart_delay() {
    let e = Env::default();
    e.mock_all_auths();
    let (base, mut cfg) = two_token_config(&e);
    cfg.restart_delay = 86_400;
    let vault = StrategyVaultContractClient::new(&e, &try_deploy(&e, &base, &cfg).unwrap());

    for delay in [0, 86_399, 86_401] {
        let mut shorter_or_longer = cfg.clone();
        shorter_or_longer.restart_delay = delay;
        let result = vault.try_set_config(&shorter_or_longer);
        assert_eq!(result, Err(Ok(VaultError::ImmutableConfig)));
    }
    // Another field can change while the delay stays.
    cfg.cooldown_period = 120;
    assert_eq!(vault.try_set_config(&cfg), Ok(Ok(())));
    assert_eq!(vault.get_config().restart_delay, 86_400);
}

#[test]
fn test_set_config_refuses_a_duplicate_token() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);

    // The NAV would count the balance of that token two times.
    for token in [&f.base, &f.risky] {
        let mut cfg = vault.get_config();
        cfg.allowed_tokens.push_back(token.clone());
        let invalid = Err(Ok(VaultError::InvalidConfig));
        assert_eq!(vault.try_set_config(&cfg), invalid);
        assert_eq!(try_deploy(&e, &f.base, &cfg), Err(Some(32)));
    }
}

#[test]
fn test_set_config_refuses_to_drop_a_held_token() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let held = Err(Ok(VaultError::TokenStillHeld));

    // Two more tokens enter the list. The vault holds one stroop of the first.
    let other = new_token(&e);
    let spare = new_token(&e);
    token::StellarAssetClient::new(&e, &other).mint(&f.vault, &1i128);
    let mut cfg = vault.get_config();
    allow(&mut cfg, other.clone());
    allow(&mut cfg, spare);
    vault.set_config(&cfg);

    // The token with no balance can leave.
    cfg.allowed_tokens.pop_back();
    assert_eq!(vault.try_set_config(&cfg), Ok(Ok(())));

    // The held token cannot: its value would leave the NAV.
    let mut without_other = cfg.clone();
    without_other.allowed_tokens.pop_back();
    assert_eq!(vault.try_set_config(&without_other), held);
    assert!(vault.get_config().allowed_tokens.contains(&other));

    // It can leave when the balance is zero.
    token::Client::new(&e, &other).burn(&f.vault, &1i128);
    assert_eq!(vault.try_set_config(&without_other), Ok(Ok(())));
}

#[test]
fn test_config_refuses_a_token_list_without_the_base() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let invalid = Err(Ok(VaultError::InvalidConfig));

    // Each trade needs its two tokens in the list, and the base is one of them.
    let mut without_base = vault.get_config();
    without_base.allowed_tokens = vec![&e, f.risky.clone()];
    assert_eq!(try_deploy(&e, &f.base, &without_base), Err(Some(32)));
    assert_eq!(vault.try_set_config(&without_base), invalid);

    // The rule does not depend on a balance.
    vault.deposit(&f.user, &1_0000000i128, &f.user);
    assert_eq!(vault.try_set_config(&without_base), invalid);
    assert!(vault.get_config().allowed_tokens.contains(&f.base));
}

#[test]
fn test_set_config_does_not_read_a_token_that_stays() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let other = e.register(StandInToken, (7u32,));
    let token = StandInTokenClient::new(&e, &other);
    let mut cfg = vault.get_config();
    allow(&mut cfg, other.clone());
    vault.set_config(&cfg);

    // The token starts to fail. A config that keeps it still passes.
    token.set_failing(&true);
    cfg.cooldown_period = 120;
    assert_eq!(vault.try_set_config(&cfg), Ok(Ok(())));
    assert_eq!(vault.get_config().cooldown_period, 120);

    // A token that enters the list is read. This one left, so it enters again.
    let mut without_other = cfg.clone();
    without_other.allowed_tokens.pop_back();
    vault.set_config(&without_other);
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_config(&cfg), invalid);
    token.set_failing(&false);
    assert_eq!(vault.try_set_config(&cfg), Ok(Ok(())));
}

#[test]
fn test_set_config_reads_the_base_only_for_a_token_that_enters() {
    let e = Env::default();
    e.mock_all_auths();
    let base = e.register(StandInToken, (7u32,));
    let mut cfg = fee_config(&e, &base, 0, 0);
    let vault = StrategyVaultContractClient::new(&e, &try_deploy(&e, &base, &cfg).unwrap());

    // The base starts to fail. A config with the same tokens makes no token call.
    StandInTokenClient::new(&e, &base).set_failing(&true);
    cfg.cooldown_period = 120;
    assert_eq!(vault.try_set_config(&cfg), Ok(Ok(())));

    // A new token cannot be compared with the base.
    let mut with_new = cfg.clone();
    allow(&mut with_new, new_token(&e));
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_config(&with_new), invalid);
    StandInTokenClient::new(&e, &base).set_failing(&false);
    assert_eq!(vault.try_set_config(&with_new), Ok(Ok(())));
}

#[test]
fn test_set_config_lets_a_token_with_a_failing_balance_leave() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let other = e.register(StandInToken, (7u32,));
    let token = StandInTokenClient::new(&e, &other);
    let without_other = vault.get_config();
    let mut with_other = without_other.clone();
    allow(&mut with_other, other.clone());
    vault.set_config(&with_other);

    // A balance that the token reports keeps it in the list.
    token.set_balance(&1i128);
    let held = Err(Ok(VaultError::TokenStillHeld));
    assert_eq!(vault.try_set_config(&without_other), held);
    token.set_balance(&0i128);
    assert_eq!(vault.total_assets(), 1_000_0000000);

    // The balance call fails: the NAV stops, and the token can leave.
    token.set_failing(&true);
    assert!(vault.try_total_assets().is_err());
    let exit = vault.try_withdraw(&f.user, &1_0000000i128, &f.user);
    assert!(exit.is_err());
    assert_eq!(vault.try_set_config(&without_other), Ok(Ok(())));
    assert_eq!(vault.total_assets(), 1_000_0000000);
    let exit = vault.try_withdraw(&f.user, &1_0000000i128, &f.user);
    assert!(matches!(exit, Ok(Ok(_))));
}

#[test]
fn test_set_config_refuses_a_token_without_symbol() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let invalid = Err(Ok(VaultError::InvalidConfig));

    // A new token with no symbol: the NAV would fail when the vault holds it.
    let mut cfg = vault.get_config();
    cfg.allowed_tokens.push_back(new_token(&e));
    assert_eq!(vault.try_set_config(&cfg), invalid);
    assert_eq!(try_deploy(&e, &f.base, &cfg), Err(Some(32)));

    // A token of the list that loses its symbol.
    let mut cfg = vault.get_config();
    cfg.asset_symbols.remove(f.risky.clone());
    assert_eq!(vault.try_set_config(&cfg), invalid);

    // The base is one leg of each price. It is in the list, so it needs a symbol.
    let mut cfg = vault.get_config();
    cfg.asset_symbols.remove(f.base.clone());
    assert_eq!(vault.try_set_config(&cfg), invalid);
    assert_eq!(try_deploy(&e, &f.base, &cfg), Err(Some(32)));
}

#[test]
fn test_constructor_refuses_a_token_with_other_decimals() {
    let e = Env::default();
    e.mock_all_auths();
    let (base, valid) = two_token_config(&e);
    let six = e.register(StandInToken, (6u32,));
    let invalid = Err(Ok(VaultError::InvalidConfig));

    // The NAV would count a token with 6 decimals at one tenth of its value.
    let mut cfg = valid.clone();
    allow(&mut cfg, six.clone());
    assert_eq!(try_deploy(&e, &base, &cfg), Err(Some(32)));
    let vault = StrategyVaultContractClient::new(&e, &try_deploy(&e, &base, &valid).unwrap());
    assert_eq!(vault.try_set_config(&cfg), invalid);

    // The base is the reference: a token with 7 decimals does not fit a base
    // with 6, and a second token with 6 does.
    let mut cfg = valid.clone();
    cfg.allowed_tokens.set(0, six.clone());
    cfg.asset_symbols.set(six.clone(), symbol_short!("SIX"));
    assert_eq!(try_deploy(&e, &six, &cfg), Err(Some(32)));
    let other_six = e.register(StandInToken, (6u32,));
    cfg.allowed_tokens.pop_back();
    allow(&mut cfg, other_six.clone());
    cfg.safe_asset = other_six;
    assert!(try_deploy(&e, &six, &cfg).is_ok());

    // An address with no token contract has no decimals.
    let mut cfg = valid.clone();
    allow(&mut cfg, Address::generate(&e));
    assert_eq!(try_deploy(&e, &base, &cfg), Err(Some(32)));
    assert_eq!(vault.try_set_config(&cfg), invalid);
}

#[test]
fn test_share_decimals_are_the_asset_decimals_plus_the_offset() {
    let e = Env::default();
    e.mock_all_auths();
    let six = e.register(StandInToken, (6u32,));
    let mut cfg = fee_config(&e, &six, 0, 0);
    cfg.decimals_offset = 5;
    let vault = StrategyVaultContractClient::new(&e, &try_deploy(&e, &six, &cfg).unwrap());
    assert_eq!(vault.decimals(), 11);

    // The sum does not fit in a u32.
    let huge = e.register(StandInToken, (u32::MAX,));
    let cfg = fee_config(&e, &huge, 0, 0);
    assert_eq!(try_deploy(&e, &huge, &cfg), Err(Some(30)));
}

#[test]
fn test_entering_token_first_in_the_list_needs_the_base_decimals() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let six = e.register(StandInToken, (6u32,));
    let mut cfg = vault.get_config();
    let mut tokens = vec![&e, six.clone()];
    for token in cfg.allowed_tokens.iter() {
        tokens.push_back(token);
    }
    cfg.allowed_tokens = tokens;
    cfg.asset_symbols.set(six, symbol_short!("OTH"));
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_config(&cfg), invalid);
}

// ===========================================================================
// Admin events and the two-step admin change
// ===========================================================================

/// A vault with a different address in each role.
struct Roles {
    vault: Address,
    admin: Address,
    operator: Address,
    guardian: Address,
    recipient: Address,
}

fn deploy_with_roles(e: &Env, base: &Address, config: &StrategyConfig) -> Roles {
    let admin = Address::generate(e);
    let operator = Address::generate(e);
    let guardian = Address::generate(e);
    let recipient = Address::generate(e);
    let name = String::from_str(e, "VS");
    let args = StrategyVaultContractArgs::__constructor(
        &admin,
        base,
        &operator,
        &guardian,
        &recipient,
        &name,
        &name,
        config,
        &TEST_DEPOSIT_CAP,
    );
    let vault = e.register(StrategyVaultContract, args);
    Roles {
        vault,
        admin,
        operator,
        guardian,
        recipient,
    }
}

/// From now on, only `signer` authorizes, and only one call `fn_name(args)` of the vault.
fn sign_only(e: &Env, signer: &Address, vault: &Address, fn_name: &str, args: Vec<Val>) {
    e.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: vault,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

/// Event bytes that one transaction can emit on mainnet
/// (`tx_max_contract_events_size_bytes`, read on 2026-12-09).
const MAINNET_EVENT_BYTES: usize = 16_384;

#[test]
fn test_constructor_emits_the_roles_and_the_config() {
    let e = Env::default();
    let base = new_token(&e);
    // The longest lists that the limits accept.
    let mut config = fee_config(&e, &base, 0, 0);
    set_field(&e, &mut config, "allowed_tokens", 4);
    set_field(&e, &mut config, "allowed_routers", 4);
    let r = deploy_with_roles(&e, &base, &config);

    let emitted = e.events().all().filter_by_contract(&r.vault);
    let role = |role: &str, new: &Address| {
        let event = events::RoleSet {
            role: Symbol::new(&e, role),
            previous: None,
            new: new.clone(),
        };
        event.to_xdr(&e, &r.vault)
    };
    let config_set = events::ConfigSet {
        admin: r.admin.clone(),
        config,
    };
    let cap_set = events::DepositCapSet {
        admin: r.admin.clone(),
        previous: None,
        new: TEST_DEPOSIT_CAP,
    };
    assert_eq!(
        emitted,
        std::vec![
            role("admin", &r.admin),
            role("operator", &r.operator),
            role("guardian", &r.guardian),
            role("fee_recipient", &r.recipient),
            config_set.to_xdr(&e, &r.vault),
            cap_set.to_xdr(&e, &r.vault),
        ],
    );

    let bytes = |event: &ContractEvent| event.to_xdr(Limits::none()).unwrap().len();
    let size: usize = emitted.events().iter().map(bytes).sum();
    assert!(size < MAINNET_EVENT_BYTES, "{size} bytes");
}

#[test]
fn test_set_config_emits_the_new_config() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let config = base_config(&e, &token_addr, 500_0000000, 120);

    vault.set_config(&config);
    let config_set = events::ConfigSet {
        admin: admin.clone(),
        config,
    };
    assert_eq!(
        e.events().all().filter_by_contract(&vault_addr),
        std::vec![config_set.to_xdr(&e, &vault_addr)],
    );
}

#[test]
fn test_role_setters_emit_the_previous_and_the_new_address() {
    let e = Env::default();
    e.mock_all_auths();
    let base = new_token(&e);
    let r = deploy_with_roles(&e, &base, &fee_config(&e, &base, 0, 0));
    let vault = StrategyVaultContractClient::new(&e, &r.vault);
    let emitted = || e.events().all().filter_by_contract(&r.vault);
    let role_set = |role: &str, previous: &Address, new: &Address| {
        let event = events::RoleSet {
            role: Symbol::new(&e, role),
            previous: Some(previous.clone()),
            new: new.clone(),
        };
        std::vec![event.to_xdr(&e, &r.vault)]
    };
    let second = Address::generate(&e);
    let third = Address::generate(&e);

    vault.set_operator(&second);
    assert_eq!(emitted(), role_set("operator", &r.operator, &second));
    vault.set_guardian(&second);
    assert_eq!(emitted(), role_set("guardian", &r.guardian, &second));
    vault.set_fee_recipient(&second);
    assert_eq!(emitted(), role_set("fee_recipient", &r.recipient, &second));

    // The next change reports the address of the last change as the previous one.
    vault.set_operator(&third);
    assert_eq!(emitted(), role_set("operator", &second, &third));
    vault.set_guardian(&third);
    assert_eq!(emitted(), role_set("guardian", &second, &third));
    vault.set_fee_recipient(&third);
    assert_eq!(emitted(), role_set("fee_recipient", &second, &third));
}

#[test]
fn test_start_epoch_emits_the_epoch_event() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let emitted = || e.events().all().filter_by_contract(&f.vault);
    let started = |value: i128, floor: i128| {
        let event = events::EpochChanged {
            kind: symbol_short!("start"),
            value,
            initial: value,
            hwm: value,
            floor,
            stopped_at: 0,
        };
        std::vec![event.to_xdr(&e, &f.vault)]
    };
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);

    vault.start_epoch();
    assert_eq!(emitted(), started(SHARE_START, FLOOR_START));

    // A crash stops the strategy. The next epoch starts at the value of that time.
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let crash = 5 * PRICE_SCALE;
    oracle.set(&symbol_short!("RSK"), &crash, &crash, &100_000u64);
    vault.record_stop();
    vault.start_epoch();
    let value = SHARE_START * 2 / 5;
    assert_eq!(emitted(), started(value, value * 6 / 10));
}

#[test]
fn test_propose_then_accept_moves_the_admin() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    assert_eq!(vault.get_pending_admin(), None);

    vault.propose_admin(&new_admin);
    let proposed = events::AdminProposed {
        admin: admin.clone(),
        pending: Some(new_admin.clone()),
    };
    assert_eq!(
        e.events().all().filter_by_contract(&vault_addr),
        std::vec![proposed.to_xdr(&e, &vault_addr)],
    );
    // The proposal moves nothing.
    assert_eq!(vault.get_admin(), admin);
    assert_eq!(vault.get_pending_admin(), Some(new_admin.clone()));

    vault.accept_admin();
    // The second step needs the signature of the proposed address, and no other.
    let accept = Symbol::new(&e, "accept_admin");
    let call = (vault_addr.clone(), accept, Vec::new(&e));
    let signed = AuthorizedInvocation {
        function: AuthorizedFunction::Contract(call),
        sub_invocations: std::vec![],
    };
    assert_eq!(e.auths(), std::vec![(new_admin.clone(), signed)]);
    let role_set = events::RoleSet {
        role: symbol_short!("admin"),
        previous: Some(admin.clone()),
        new: new_admin.clone(),
    };
    assert_eq!(
        e.events().all().filter_by_contract(&vault_addr),
        std::vec![role_set.to_xdr(&e, &vault_addr)],
    );
    assert_eq!(vault.get_admin(), new_admin);
    assert_eq!(vault.get_pending_admin(), None);
}

#[test]
fn test_admin_power_moves_only_at_the_acceptance() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    let operator = Address::generate(&e);
    let args: Vec<Val> = (operator.clone(),).into_val(&e);
    vault.propose_admin(&new_admin);

    // Before the acceptance, the proposed address has no admin power.
    sign_only(&e, &new_admin, &vault_addr, "set_operator", args.clone());
    assert!(vault.try_set_operator(&operator).is_err());
    sign_only(&e, &admin, &vault_addr, "set_operator", args.clone());
    assert_eq!(vault.try_set_operator(&operator), Ok(Ok(())));

    e.mock_all_auths();
    vault.accept_admin();

    // After it, the old admin has none.
    sign_only(&e, &admin, &vault_addr, "set_operator", args.clone());
    assert!(vault.try_set_operator(&operator).is_err());
    sign_only(&e, &new_admin, &vault_addr, "set_operator", args);
    assert_eq!(vault.try_set_operator(&operator), Ok(Ok(())));
}

#[test]
fn test_accept_admin_needs_the_signature_of_the_proposed_address() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    vault.propose_admin(&new_admin);

    for signer in [&admin, &op] {
        sign_only(&e, signer, &vault_addr, "accept_admin", Vec::new(&e));
        assert!(vault.try_accept_admin().is_err());
    }
    e.set_auths(&[]);
    assert!(vault.try_accept_admin().is_err());
    assert_eq!(vault.get_admin(), admin);
    assert_eq!(vault.get_pending_admin(), Some(new_admin.clone()));

    sign_only(&e, &new_admin, &vault_addr, "accept_admin", Vec::new(&e));
    assert_eq!(vault.try_accept_admin(), Ok(Ok(())));
    assert_eq!(vault.get_admin(), new_admin);
}

#[test]
fn test_propose_admin_needs_the_admin_signature() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    let args: Vec<Val> = (new_admin.clone(),).into_val(&e);

    for signer in [&new_admin, &op] {
        sign_only(&e, signer, &vault_addr, "propose_admin", args.clone());
        assert!(vault.try_propose_admin(&new_admin).is_err());
    }
    e.set_auths(&[]);
    assert!(vault.try_propose_admin(&new_admin).is_err());
    assert_eq!(vault.get_pending_admin(), None);

    sign_only(&e, &admin, &vault_addr, "propose_admin", args);
    assert_eq!(vault.try_propose_admin(&new_admin), Ok(Ok(())));
    assert_eq!(vault.get_pending_admin(), Some(new_admin));
}

#[test]
fn test_proposing_the_admin_clears_the_proposal() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    vault.propose_admin(&new_admin);

    vault.propose_admin(&admin);
    let cleared = events::AdminProposed {
        admin: admin.clone(),
        pending: None,
    };
    assert_eq!(
        e.events().all().filter_by_contract(&vault_addr),
        std::vec![cleared.to_xdr(&e, &vault_addr)],
    );
    assert_eq!(vault.get_pending_admin(), None);

    // The address of the cleared proposal cannot take the role.
    let no_proposal = Err(Ok(VaultError::NoPendingAdmin));
    assert_eq!(vault.try_accept_admin(), no_proposal);
    assert_eq!(vault.get_admin(), admin);
}

#[test]
fn test_accept_admin_with_no_proposal_returns_no_pending_admin() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    assert_eq!(VaultError::NoPendingAdmin as u32, 35);
    let no_proposal = Err(Ok(VaultError::NoPendingAdmin));
    assert_eq!(vault.try_accept_admin(), no_proposal);

    // An accepted proposal cannot be used a second time.
    vault.propose_admin(&op);
    vault.accept_admin();
    assert_eq!(vault.try_accept_admin(), no_proposal);
    assert_eq!(vault.get_admin(), op);
}

#[test]
fn test_a_new_proposal_replaces_the_pending_one() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let first = Address::generate(&e);
    let second = Address::generate(&e);
    vault.propose_admin(&first);
    vault.propose_admin(&second);
    assert_eq!(vault.get_pending_admin(), Some(second.clone()));

    sign_only(&e, &first, &vault_addr, "accept_admin", Vec::new(&e));
    assert!(vault.try_accept_admin().is_err());
    assert_eq!(vault.get_admin(), admin);
    sign_only(&e, &second, &vault_addr, "accept_admin", Vec::new(&e));
    assert_eq!(vault.try_accept_admin(), Ok(Ok(())));
    assert_eq!(vault.get_admin(), second);
}

#[test]
fn test_no_single_call_moves_the_admin() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);
    let args: Vec<Val> = (new_admin,).into_val(&e);
    let set_admin = Symbol::new(&e, "set_admin");
    let result = e.try_invoke_contract::<(), soroban_sdk::Error>(&vault_addr, &set_admin, args);
    assert!(result.is_err());
    assert_eq!(vault.get_admin(), admin);
}

#[test]
fn test_admin_events_have_their_topics_and_data() {
    let e = Env::default();
    e.mock_all_auths();
    let base = new_token(&e);
    let config = fee_config(&e, &base, 0, 0);
    let r = deploy_with_roles(&e, &base, &config);
    let vault = StrategyVaultContractClient::new(&e, &r.vault);
    let emitted = || e.events().all().filter_by_contract(&r.vault);
    let raw = |topics: Vec<Val>, data: Val| (r.vault.clone(), topics, data);
    let role_set = |role: &str| (Symbol::new(&e, "role_set"), Symbol::new(&e, role)).into_val(&e);
    let void: Val = ().into_val(&e);

    // The constructor: each role has no previous address.
    let first = |role: &str, new: &Address| raw(role_set(role), (void, new).into_val(&e));
    let config_topics = (symbol_short!("config"), r.admin.clone()).into_val(&e);
    let cap_topics = || (Symbol::new(&e, "deposit_cap"), r.admin.clone()).into_val(&e);
    let constructed = vec![
        &e,
        first("admin", &r.admin),
        first("operator", &r.operator),
        first("guardian", &r.guardian),
        first("fee_recipient", &r.recipient),
        raw(config_topics, config.clone().into_val(&e)),
        raw(cap_topics(), (void, TEST_DEPOSIT_CAP).into_val(&e)),
    ];
    assert_eq!(emitted(), constructed);

    let next = Address::generate(&e);
    vault.set_operator(&next);
    let data = (r.operator.clone(), next.clone()).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(role_set("operator"), data)]);

    vault.set_deposit_cap(&7i128);
    let data = (TEST_DEPOSIT_CAP, 7i128).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(cap_topics(), data)]);

    // The data of a proposal is a list of one value, so a cleared proposal
    // gives [void] and not a bare void.
    let proposal_topics = || (Symbol::new(&e, "admin_proposed"), r.admin.clone()).into_val(&e);
    vault.propose_admin(&next);
    let data = (next.clone(),).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(proposal_topics(), data)]);
    vault.propose_admin(&r.admin);
    let data = (void,).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(proposal_topics(), data)]);

    vault.propose_admin(&next);
    vault.accept_admin();
    let data = (r.admin.clone(), next.clone()).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(role_set("admin"), data)]);

    // The epoch event, with a different number in each field.
    let state = EpochState {
        initial: 2,
        hwm: 3,
        floor: 4,
        active: true,
        stopped_at: 6,
    };
    for kind in ["start", "stop", "end"] {
        e.as_contract(&r.vault, || events::epoch(&e, kind, 1, &state, 5));
        let topics = (symbol_short!("epoch"), Symbol::new(&e, kind)).into_val(&e);
        let data = (1i128, 2i128, 3i128, 4i128, 5u64).into_val(&e);
        assert_eq!(emitted(), vec![&e, raw(topics, data)]);
    }
}

#[test]
fn test_frozen_events_keep_their_topics_and_data() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let other = Address::generate(&e);
    let emitted = || e.events().all().filter_by_contract(&f.vault);
    let raw = |topics: Vec<Val>, data: Val| vec![&e, (f.vault.clone(), topics, data)];

    let assets = 1_000_0000000i128;
    let shares = vault.deposit(&f.user, &assets, &other);
    let topics = (symbol_short!("deposit"), f.user.clone(), other.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, (assets, shares).into_val(&e)));

    vault.transfer(&other, &f.user, &shares);
    let topics = (symbol_short!("transfer"), other.clone(), f.user.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, shares.into_val(&e)));

    vault.approve(&f.user, &other, &5i128, &1_000u32);
    let topics = (symbol_short!("approve"), f.user.clone(), other.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, (5i128, 1_000u32).into_val(&e)));

    vault.burn(&f.user, &1i128);
    let topics = (symbol_short!("burn"), f.user.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, 1i128.into_val(&e)));

    let burned = vault.withdraw(&f.user, &10_0000000i128, &other);
    let topics = (symbol_short!("withdraw"), f.user.clone(), other.clone()).into_val(&e);
    let data = (10_0000000i128, burned).into_val(&e);
    assert_eq!(emitted(), raw(topics, data));

    // 100 base buy 49.9 safe tokens, worth 99.8 base: the NAV loses 0.2 base.
    let nav = vault.total_assets();
    let nav_after = nav - 2000000;
    let (amount_in, out) = (100_0000000i128, 49_9000000i128);
    assert_eq!(de_risk(&e, &f, amount_in, out), Ok(()));
    let topics = (symbol_short!("strategy"), f.op.clone()).into_val(&e);
    let data = (0u64, &f.base, &f.risky, amount_in, out, nav, nav_after).into_val(&e);
    assert_eq!(emitted(), raw(topics, data));

    let recipient = enable_management_fee(&e, &vault);
    advance_with_prices(&e, &f, 100_000 + 31_536_000, 2 * PRICE_SCALE);
    let (mgmt_fee, perf_fee) = vault.collect_fees();
    let fees = emitted();
    let minted = vault.balance(&recipient);
    let topics = (symbol_short!("fees"), recipient.clone()).into_val(&e);
    assert_eq!(fees, raw(topics, (mgmt_fee, perf_fee, minted).into_val(&e)));
    assert!(mgmt_fee > 0 && minted > 0);

    // The two pause events come from the OpenZeppelin module.
    let admin = vault.get_admin();
    let no_data = || Map::<Symbol, Val>::new(&e).into_val(&e);
    vault.pause(&admin);
    let topics = (symbol_short!("paused"),).into_val(&e);
    assert_eq!(emitted(), raw(topics, no_data()));
    vault.unpause(&admin);
    let topics = (symbol_short!("unpaused"),).into_val(&e);
    assert_eq!(emitted(), raw(topics, no_data()));
}

// ===========================================================================
// Code update and code lock
// ===========================================================================

/// A second code for the vault address. It reads the storage of the vault.
#[contract]
pub struct UpgradeTarget;

#[contractimpl]
impl UpgradeTarget {
    pub fn __constructor(e: Env) {
        e.storage().instance().set(&symbol_short!("built"), &true);
    }

    pub fn version() -> u32 {
        2
    }

    pub fn constructed(e: Env) -> bool {
        e.storage().instance().has(&symbol_short!("built"))
    }

    pub fn admin(e: Env) -> Address {
        crate::storage::get_admin(&e)
    }

    pub fn shares(e: Env, id: Address) -> (i128, i128) {
        let total = crate::storage::get_total_shares(&e);
        (crate::storage::get_balance(&e, &id), total)
    }
}

/// The topics of each system event of the last call.
fn system_event_topics(e: &Env) -> std::vec::Vec<Vec<Val>> {
    let events = e.to_snapshot().events.0.into_iter().map(|s| s.event);
    let system = events.filter(|event| event.type_ == ContractEventType::System);
    let topics = system.map(|event| {
        let ContractEventBody::V0(body) = event.body;
        Vec::try_from_val(e, &ScVal::Vec(Some(ScVec(body.topics)))).unwrap()
    });
    topics.collect()
}

#[test]
fn test_upgrade_runs_the_new_code_on_the_same_state() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let shares = vault.deposit(&user, &1_000_0000000i128, &user);
    let assets = tc.balance(&vault_addr);
    let new_code = e.upload(UpgradeTarget);

    vault.upgrade(&new_code);
    // The next call runs the new code at the same address.
    let next = UpgradeTargetClient::new(&e, &vault_addr);
    assert_eq!(next.version(), 2);
    assert!(vault.try_get_admin().is_err());
    // The storage and the balances stay.
    assert_eq!(next.admin(), admin);
    assert_eq!(next.shares(&user), (shares, shares));
    assert_eq!(tc.balance(&vault_addr), assets);
    // The constructor of the new code runs at a deployment, not at an upgrade.
    assert!(!next.constructed());
    let deployed = UpgradeTargetClient::new(&e, &e.register(UpgradeTarget, ()));
    assert!(deployed.constructed());
}

#[test]
fn test_upgrade_and_lock_code_emit_their_events() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let emitted = || e.events().all().filter_by_contract(&vault_addr);
    let raw = |topics: Vec<Val>, data: Val| vec![&e, (vault_addr.clone(), topics, data)];
    let first = e.upload(StrategyVaultContract);
    let second = e.upload(StrategyVaultContract);
    vault.upgrade(&first);

    vault.upgrade(&second);
    let topics = (symbol_short!("upgraded"), admin.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, second.clone().into_val(&e)));
    // The host adds the system event executable_update with the old and the new code.
    let wasm = |hash: &BytesN<32>| ContractExecutable::Wasm(hash.clone()).into_val(&e);
    let update = Symbol::new(&e, "executable_update").to_val();
    let expected = vec![&e, update, wasm(&first), wasm(&second)];
    assert_eq!(system_event_topics(&e), std::vec![expected]);

    vault.lock_code();
    let topics = (Symbol::new(&e, "code_locked"), admin.clone()).into_val(&e);
    assert_eq!(emitted(), raw(topics, Vec::<Val>::new(&e).into_val(&e)));
}

#[test]
fn test_upgrade_and_lock_code_need_the_admin_signature() {
    let e = Env::default();
    let base = new_token(&e);
    let r = deploy_with_roles(&e, &base, &fee_config(&e, &base, 0, 0));
    let vault = StrategyVaultContractClient::new(&e, &r.vault);
    let other_code = e.upload(UpgradeTarget);
    let args: Vec<Val> = (other_code.clone(),).into_val(&e);
    let stranger = Address::generate(&e);

    for signer in [&r.operator, &r.guardian, &r.recipient, &stranger] {
        sign_only(&e, signer, &r.vault, "upgrade", args.clone());
        assert!(vault.try_upgrade(&other_code).is_err());
        sign_only(&e, signer, &r.vault, "lock_code", Vec::new(&e));
        assert!(vault.try_lock_code().is_err());
    }
    e.set_auths(&[]);
    assert!(vault.try_upgrade(&other_code).is_err());
    assert!(vault.try_lock_code().is_err());
    // The vault keeps its code, and the code is not locked.
    assert!(!vault.code_locked());

    let same_code = e.upload(StrategyVaultContract);
    let args: Vec<Val> = (same_code.clone(),).into_val(&e);
    sign_only(&e, &r.admin, &r.vault, "upgrade", args);
    assert_eq!(vault.try_upgrade(&same_code), Ok(Ok(())));
    sign_only(&e, &r.admin, &r.vault, "lock_code", Vec::new(&e));
    assert_eq!(vault.try_lock_code(), Ok(Ok(())));
    assert!(vault.code_locked());
}

#[test]
fn test_upgrade_is_refused_after_the_lock() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_code = e.upload(UpgradeTarget);
    assert!(!vault.code_locked());

    vault.lock_code();
    assert!(vault.code_locked());
    assert_eq!(VaultError::CodeLocked as u32, 36);
    let locked = Err(Ok(VaultError::CodeLocked));
    assert_eq!(vault.try_upgrade(&new_code), locked);
    assert_eq!(vault.get_admin(), admin);

    // The lock does not depend on the admin.
    let new_admin = Address::generate(&e);
    vault.propose_admin(&new_admin);
    vault.accept_admin();
    assert_eq!(vault.try_upgrade(&new_code), locked);
    assert!(vault.code_locked());
}

#[test]
fn test_lock_code_a_second_time_returns_code_locked() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    vault.lock_code();

    assert_eq!(vault.try_lock_code(), Err(Ok(VaultError::CodeLocked)));
    assert!(vault.code_locked());
}

#[test]
fn test_upgrade_works_while_paused() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_code = e.upload(UpgradeTarget);
    vault.pause(&admin);

    assert_eq!(vault.try_upgrade(&new_code), Ok(Ok(())));
    assert_eq!(UpgradeTargetClient::new(&e, &vault_addr).version(), 2);
}

#[test]
#[should_panic(expected = "Wasm does not exist")]
fn test_upgrade_to_a_hash_that_is_not_uploaded_fails_in_the_host() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    vault.upgrade(&BytesN::from_array(&e, &[7u8; 32]));
}

// ===========================================================================
// Entry fee, high-water mark after a mint, and deposit cap.
// DepositCapExceeded = #49.
// ===========================================================================

/// Set the entry fee of the vault.
fn set_entry_fee(vault: &StrategyVaultContractClient, bps: u32) {
    let mut cfg = vault.get_config();
    cfg.entry_fee_bps = bps;
    vault.set_config(&cfg);
}

/// `max_deposit` and `max_mint` of `user`.
fn deposit_limits(vault: &StrategyVaultContractClient, user: &Address) -> (i128, i128) {
    (vault.max_deposit(user), vault.max_mint(user))
}

/// The share price that the fee step compares with the high-water mark.
fn share_price_of(vault: &StrategyVaultContractClient, nav: i128) -> i128 {
    nav * PRICE_SCALE / vault.total_supply()
}

#[test]
fn test_deposit_keeps_the_entry_fee_in_the_vault() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    set_entry_fee(&vault, 100);

    // 101 stroops: the fee of 1.01 rounds up to 2, so 99 make the shares.
    assert_eq!(vault.preview_deposit(&101i128), 99_000);
    assert_eq!(vault.deposit(&user, &101i128, &user), 99_000);
    let deposit = events::Deposit {
        from: user.clone(),
        receiver: user.clone(),
        assets: 101,
        shares: 99_000,
    };
    let emitted = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(emitted, std::vec![deposit.to_xdr(&e, &vault_addr)]);
    assert_eq!(tc.balance(&vault_addr), 101);
    vault.redeem(&user, &99_000i128, &user);
    assert_eq!(vault.total_supply(), 0);
    let left = tc.balance(&vault_addr);

    // A first deposit of 1000 makes shares on 990.
    let first = Address::generate(&e);
    sac.mint(&first, &1_000_0000000i128);
    let first_shares = vault.deposit(&first, &1_000_0000000i128, &first);
    assert_eq!(first_shares, 990_0000000 * 1_000 / (left + 1));
    let held = tc.balance(&vault_addr);
    let supply = vault.total_supply();
    assert_eq!(held, left + 1_000_0000000);

    // A second deposit of 1000 pays its fee of 10 to the holders.
    let preview = vault.preview_deposit(&1_000_0000000i128);
    let second = vault.deposit(&user, &1_000_0000000i128, &user);
    assert_eq!(second, preview);
    assert_eq!(second, 990_0000000 * (supply + 1_000) / (held + 1));
    assert_eq!(tc.balance(&vault_addr), held + 1_000_0000000);
    let value = vault.convert_to_assets(&first_shares);
    assert!(value > 1_004_0000000, "{value}");
}

#[test]
fn test_mint_and_preview_mint_include_the_entry_fee() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    set_entry_fee(&vault, 100);

    // 1,000,000 shares need 1000 stroops net, and 1000 / 0.99 = 1010.1 rounds up.
    assert_eq!(vault.preview_mint(&1_000_000i128), 1_011);
    assert_eq!(vault.mint(&user, &1_000_000i128, &user), 1_011);
    let deposit = events::Deposit {
        from: user.clone(),
        receiver: user.clone(),
        assets: 1_011,
        shares: 1_000_000,
    };
    let emitted = e.events().all().filter_by_contract(&vault_addr);
    assert_eq!(emitted, std::vec![deposit.to_xdr(&e, &vault_addr)]);
    assert_eq!(vault.balance(&user), 1_000_000);
    assert_eq!(tc.balance(&vault_addr), 1_011);

    // The assets of a mint always buy the shares through `deposit`.
    for shares in [1i128, 999, 1_000, 123_456_789, 7_000_0000000_000] {
        let assets = vault.preview_mint(&shares);
        assert!(vault.preview_deposit(&assets) >= shares, "{shares}");
        assert!(vault.preview_deposit(&(assets - 1)) < shares, "{shares}");
    }
}

/// Plan A0 point 4: one stroop in the empty vault before the first deposit.
#[test]
fn test_one_stroop_before_the_first_deposit_charges_no_performance_fee() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.set_config(&fee_config(&e, &token_addr, 0, 2_000));
    sac.mint(&vault_addr, &1i128);

    // The stroop halves the shares of the deposit, and doubles the share price.
    let shares = vault.deposit(&user, &1_000_0000000i128, &user);
    assert_eq!(shares, 1_000_0000000 * 1_000 / 2);
    let price = share_price_of(&vault, 1_000_0000000 + 1);
    assert_eq!(vault.get_high_water_mark(), price);

    e.ledger().set_timestamp(31_536_000);
    assert_eq!(vault.collect_fees(), (0, 0));
    assert_eq!(vault.balance(&admin), 0);
    assert_eq!(vault.total_supply(), shares);
}

#[test]
fn test_entry_fee_is_not_charged_as_performance() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let mut cfg = fee_config(&e, &token_addr, 0, 2_000);
    cfg.entry_fee_bps = 100;
    vault.set_config(&cfg);

    vault.deposit(&user, &1_000_0000000i128, &user);
    let price = share_price_of(&vault, 1_000_0000000);
    assert_eq!(vault.get_high_water_mark(), price);
    vault.deposit(&user, &1_000_0000000i128, &user);
    let price = share_price_of(&vault, 2_000_0000000);
    assert_eq!(vault.get_high_water_mark(), price);
    e.ledger().set_timestamp(31_536_000);
    assert_eq!(vault.collect_fees(), (0, 0));
    assert_eq!(vault.balance(&admin), 0);

    // A real gain of 100 is still charged: 20 % of it, rounded down.
    let hwm = vault.get_high_water_mark();
    sac.mint(&vault_addr, &100_0000000i128);
    let supply = vault.total_supply();
    let profit = (share_price_of(&vault, 2_100_0000000) - hwm) * supply / PRICE_SCALE;
    assert_eq!(vault.collect_fees(), (0, profit * 2_000 / 10_000));
    assert!(profit > 99_9000000, "{profit}");
}

#[test]
fn test_mint_aligns_the_high_water_mark() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let mut cfg = fee_config(&e, &token_addr, 0, 2_000);
    cfg.entry_fee_bps = 100;
    vault.set_config(&cfg);
    sac.mint(&vault_addr, &1i128);

    let assets = vault.mint(&user, &1_000_000_0000000i128, &user);
    let price = share_price_of(&vault, assets + 1);
    assert_eq!(vault.get_high_water_mark(), price);
    e.ledger().set_timestamp(31_536_000);
    assert_eq!(vault.collect_fees(), (0, 0));
    assert_eq!(vault.balance(&admin), 0);
}

/// After a loss, a deposit leaves the high-water mark where it is.
#[test]
fn test_deposit_never_lowers_the_high_water_mark() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let hwm = vault.get_high_water_mark();
    assert_eq!(hwm, share_price_of(&vault, 1_000_0000000));

    // The safe token falls from 2.0 to 1.0 base: the NAV falls from 1000 to 900.
    advance_with_prices(&e, &f, 100_100, PRICE_SCALE);
    vault.deposit(&f.user, &100_0000000i128, &f.user);
    assert!(share_price_of(&vault, vault.total_assets()) < hwm);
    assert_eq!(vault.get_high_water_mark(), hwm);
    vault.mint(&f.user, &100_0000000_000i128, &f.user);
    assert_eq!(vault.get_high_water_mark(), hwm);
}

#[test]
fn test_constructor_sets_the_deposit_cap() {
    let e = Env::default();
    e.mock_all_auths();
    let base = new_token(&e);
    let config = base_config(&e, &base, 1_000_000_0000000, 60);
    for cap in [500_0000000, 0] {
        let vault = try_deploy_with_cap(&e, &base, &config, cap).unwrap();
        let client = StrategyVaultContractClient::new(&e, &vault);
        assert_eq!(client.get_deposit_cap(), cap);
    }
    assert_eq!(try_deploy_with_cap(&e, &base, &config, -1), Err(Some(32)));
}

#[test]
fn test_set_deposit_cap_needs_the_admin_and_a_cap_of_zero_or_more() {
    let e = Env::default();
    let base = new_token(&e);
    let r = deploy_with_roles(&e, &base, &fee_config(&e, &base, 0, 0));
    let vault = StrategyVaultContractClient::new(&e, &r.vault);
    let args: Vec<Val> = (5i128,).into_val(&e);
    let stranger = Address::generate(&e);
    for signer in [&r.operator, &r.guardian, &r.recipient, &stranger] {
        sign_only(&e, signer, &r.vault, "set_deposit_cap", args.clone());
        assert!(vault.try_set_deposit_cap(&5i128).is_err());
    }
    assert_eq!(vault.get_deposit_cap(), TEST_DEPOSIT_CAP);

    let args: Vec<Val> = (-1i128,).into_val(&e);
    sign_only(&e, &r.admin, &r.vault, "set_deposit_cap", args);
    let invalid = Err(Ok(VaultError::InvalidConfig));
    assert_eq!(vault.try_set_deposit_cap(&-1i128), invalid);
    let args: Vec<Val> = (5i128,).into_val(&e);
    sign_only(&e, &r.admin, &r.vault, "set_deposit_cap", args);
    assert_eq!(vault.try_set_deposit_cap(&5i128), Ok(Ok(())));
    assert_eq!(vault.get_deposit_cap(), 5);
}

/// The cap counts the assets that enter, the entry fee included.
#[test]
fn test_deposit_cap_counts_the_gross_assets() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    set_entry_fee(&vault, 100);
    vault.set_deposit_cap(&1_000_0000000i128);
    let full = Err(Ok(VaultError::DepositCapExceeded));

    vault.deposit(&user, &400_0000000i128, &user);
    // 600.0000001 is over the room, also with its net of 594 after the fee.
    assert_eq!(vault.try_deposit(&user, &600_0000001i128, &user), full);
    let shares = vault.preview_deposit(&700_0000000i128);
    assert_eq!(vault.try_mint(&user, &shares, &user), full);
    assert_eq!(tc.balance(&vault_addr), 400_0000000);

    vault.deposit(&user, &600_0000000i128, &user);
    assert_eq!(tc.balance(&vault_addr), 1_000_0000000);
    assert_eq!(vault.try_deposit(&user, &1i128, &user), full);
    assert_eq!(vault.try_mint(&user, &1_000i128, &user), full);

    // A mint up to the cap passes.
    vault.set_deposit_cap(&1_100_0000000i128);
    let shares = vault.preview_deposit(&100_0000000i128);
    let assets = vault.mint(&user, &shares, &user);
    assert!(assets <= 100_0000000, "{assets}");
    assert_eq!(vault.try_mint(&user, &1_000_000i128, &user), full);
}

#[test]
fn test_deposit_cap_counts_a_donation() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    vault.set_deposit_cap(&1_000_0000000i128);
    sac.mint(&vault_addr, &1_000_0000000i128);
    let full = Err(Ok(VaultError::DepositCapExceeded));
    assert_eq!(vault.try_deposit(&user, &1i128, &user), full);
    sac.mint(&vault_addr, &1i128);
    assert_eq!(vault.max_deposit(&user), 0);
    assert_eq!(vault.max_mint(&user), 0);
}

#[test]
fn test_deposit_cap_of_zero_closes_deposits_and_keeps_trades_and_exits() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.set_deposit_cap(&0i128);
    let full = Err(Ok(VaultError::DepositCapExceeded));
    assert_eq!(vault.try_deposit(&f.user, &1_0000000i128, &f.user), full);
    assert_eq!(vault.try_mint(&f.user, &1_0000000_000i128, &f.user), full);
    assert_eq!(vault.max_deposit(&f.user), 0);
    assert_eq!(vault.max_mint(&f.user), 0);

    assert_eq!(de_risk(&e, &f, 200_0000000, 100_0000000), Ok(()));
    e.ledger().set_timestamp(100_100);
    assert_eq!(add_risk(&e, &f, 10_0000000, 20_0000000), Ok(()));
    vault.withdraw(&f.user, &10_0000000i128, &f.user);
    vault.redeem(&f.user, &10_0000000_000i128, &f.user);
    let shares = vault.balance(&f.user) / 2;
    assert!(!vault.redeem_in_kind(&f.user, &shares, &f.user).is_empty());
}

#[test]
fn test_max_deposit_is_the_room_under_the_cap() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    set_entry_fee(&vault, 30);
    vault.set_deposit_cap(&5_000_0000000i128);

    let room = 5_000_0000000 - vault.total_assets();
    assert_eq!(vault.max_deposit(&f.user), room);
    let shares = vault.preview_deposit(&room);
    assert_eq!(vault.max_mint(&f.user), shares);
    assert_eq!(vault.deposit(&f.user, &room, &f.user), shares);
    assert_eq!(vault.max_deposit(&f.user), 0);
    assert_eq!(vault.max_mint(&f.user), 0);
    let full = Err(Ok(VaultError::DepositCapExceeded));
    assert_eq!(vault.try_deposit(&f.user, &1i128, &f.user), full);
}

#[test]
fn test_max_deposit_without_an_epoch_and_with_no_cap() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.set_deposit_cap(&2_000_0000000i128);
    vault.deposit(&f.user, &500_0000000i128, &f.user);
    assert_eq!(vault.max_deposit(&f.user), 1_500_0000000);
    let shares = vault.preview_deposit(&1_500_0000000i128);
    assert_eq!(vault.max_mint(&f.user), shares);

    // The room of a cap at the limit is worth more shares than an i128 holds.
    vault.set_deposit_cap(&i128::MAX);
    assert_eq!(vault.max_deposit(&f.user), i128::MAX - 500_0000000);
    assert_eq!(vault.max_mint(&f.user), i128::MAX);
}

#[test]
fn test_max_deposit_is_zero_when_deposits_are_closed() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    let open = vault.max_deposit(&f.user);
    assert!(open > 0);

    vault.pause(&vault.get_admin());
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
    vault.unpause(&vault.get_admin());
    assert_eq!(vault.max_deposit(&f.user), open);

    // A stale price, a deviating price, and no history: each is a price error.
    e.ledger().set_timestamp(100_000 + TEST_STALENESS + 1);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
    e.ledger().set_timestamp(100_100);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let rsk = symbol_short!("RSK");
    oracle.set(&rsk, &(3 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
    oracle.set(&rsk, &(2 * PRICE_SCALE), &(2 * PRICE_SCALE), &100_000u64);
    assert_eq!(vault.max_deposit(&f.user), open);
    oracle.set_older(&rsk, &None);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
}

#[test]
fn test_max_deposit_is_zero_at_or_under_the_floor_and_after_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = under_the_floor(&e, &f);
    assert_eq!(vault.get_epoch().stopped_at, 0);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
    vault.record_stop();
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));

    // The value recovers over the floor: the recorded stop keeps deposits closed.
    advance_with_prices(&e, &f, 100_000, 2 * PRICE_SCALE);
    assert!(vault.share_value_safe() > FLOOR_START);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
}

#[test]
fn test_max_deposit_is_zero_at_the_floor() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = vault_with_both_tokens(&e, &f);
    // 800 base and 100 safe at 4.0 base: 1200 base, or 300 safe for 1000 shares.
    advance_with_prices(&e, &f, 100_100, 4 * PRICE_SCALE);
    assert_eq!(vault.share_value_safe(), FLOOR_START);
    assert_eq!(deposit_limits(&vault, &f.user), (0, 0));
    let stopped = Err(Ok(VaultError::StrategyStopped));
    assert_eq!(vault.try_deposit(&f.user, &1_0000000i128, &f.user), stopped);
}

// ===========================================================================
// TTL. Only a call that a role signs extends the instance and the code of the
// vault, at or under the threshold. A user entry extends at or under its own
// threshold. The ledger has the archival settings of mainnet.
// ===========================================================================

/// Archival settings of mainnet, read on 2026-12-09. Each value counts the
/// current ledger, as the host reads it.
const MAINNET_MIN_PERSISTENT_ENTRY_TTL: u32 = 2_073_600;
const MAINNET_MAX_ENTRY_TTL: u32 = 3_110_400;

fn mainnet_env() -> Env {
    let e = Env::default();
    e.ledger().with_mut(|ledger| {
        ledger.min_persistent_entry_ttl = MAINNET_MIN_PERSISTENT_ENTRY_TTL;
        ledger.max_entry_ttl = MAINNET_MAX_ENTRY_TTL;
    });
    e
}

fn vault_of<'a>(e: &'a Env, f: &StratFix) -> StrategyVaultContractClient<'a> {
    StrategyVaultContractClient::new(e, &f.vault)
}

/// The TTL of the instance and of the code of the vault.
fn vault_ttls(e: &Env, vault: &Address) -> (u32, u32) {
    let deployer = e.deployer();
    (
        deployer.get_contract_instance_ttl(vault),
        deployer.get_contract_code_ttl(vault),
    )
}

fn wait_ledgers(e: &Env, ledgers: u32) {
    e.ledger()
        .with_mut(|ledger| ledger.sequence_number += ledgers);
}

/// Move the ledger until the instance and the code of the vault have the TTL `ttl`.
fn wait_until_ttl(e: &Env, vault: &Address, ttl: u32) {
    wait_ledgers(e, e.deployer().get_contract_instance_ttl(vault) - ttl);
    assert_eq!(vault_ttls(e, vault), (ttl, ttl));
}

/// The TTL of a persistent entry of the vault.
fn entry_ttl(e: &Env, f: &StratFix, key: &DataKey) -> u32 {
    e.as_contract(&f.vault, || e.storage().persistent().get_ttl(key))
}

/// `call` signed by a role: one ledger over the threshold it extends nothing.
/// At the threshold it extends the instance and the code to the network
/// maximum, which is one ledger under the target. `prepare` runs first, on a
/// new vault.
fn check_role_call(prepare: impl Fn(&Env, &StratFix), call: impl Fn(&Env, &StratFix)) {
    for over in [1, 0] {
        let e = mainnet_env();
        let f = setup_strategy(&e);
        prepare(&e, &f);
        wait_until_ttl(&e, &f.vault, INSTANCE_TTL_THRESHOLD + over);
        call(&e, &f);
        let ttl = if over > 0 {
            INSTANCE_TTL_THRESHOLD + over
        } else {
            INSTANCE_TTL_TARGET - 1
        };
        assert_eq!(vault_ttls(&e, &f.vault), (ttl, ttl));
    }
}

#[test]
fn test_ttl_pairs_fit_the_network() {
    assert_eq!(INSTANCE_TTL_TARGET, MAINNET_MAX_ENTRY_TTL);
    assert_eq!(USER_TTL_TARGET, MAINNET_MAX_ENTRY_TTL);
    const { assert!(INSTANCE_TTL_THRESHOLD < MAINNET_MIN_PERSISTENT_ENTRY_TTL) };
    const { assert!(USER_TTL_THRESHOLD < MAINNET_MIN_PERSISTENT_ENTRY_TTL) };
}

#[test]
fn test_mainnet_ttl_a_new_vault_keeps_the_ttl_of_the_network() {
    let e = mainnet_env();
    let f = setup_strategy(&e);
    let network = MAINNET_MIN_PERSISTENT_ENTRY_TTL - 1;
    assert_eq!(vault_ttls(&e, &f.vault), (network, network));
}

#[test]
fn test_mainnet_ttl_operator_trade_extends_at_the_threshold() {
    check_role_call(
        |_, _| {},
        |e, f| assert_eq!(de_risk(e, f, 10_0000000, 5_0000000), Ok(())),
    );
}

#[test]
fn test_mainnet_ttl_guardian_calls_extend_at_the_threshold() {
    let guardian = |e: &Env, f: &StratFix| vault_of(e, f).set_guardian(&Address::generate(e));
    check_role_call(guardian, |e, f| {
        vault_of(e, f).pause(&vault_of(e, f).get_guardian())
    });
    let paused = |e: &Env, f: &StratFix| {
        guardian(e, f);
        vault_of(e, f).pause(&vault_of(e, f).get_guardian());
    };
    check_role_call(paused, |e, f| {
        vault_of(e, f).unpause(&vault_of(e, f).get_guardian())
    });
}

#[test]
fn test_mainnet_ttl_admin_calls_extend_at_the_threshold() {
    let none = |_: &Env, _: &StratFix| {};
    check_role_call(none, |e, f| {
        vault_of(e, f).set_config(&vault_of(e, f).get_config())
    });
    check_role_call(none, |e, f| vault_of(e, f).set_operator(&f.op));
    check_role_call(none, |e, f| {
        vault_of(e, f).set_guardian(&Address::generate(e))
    });
    check_role_call(none, |e, f| {
        vault_of(e, f).set_fee_recipient(&Address::generate(e))
    });
    check_role_call(none, |e, f| vault_of(e, f).set_deposit_cap(&1i128));
    check_role_call(none, |e, f| {
        vault_of(e, f).propose_admin(&Address::generate(e))
    });
    let proposed = |e: &Env, f: &StratFix| vault_of(e, f).propose_admin(&Address::generate(e));
    check_role_call(proposed, |e, f| vault_of(e, f).accept_admin());
    let stopped = |e: &Env, f: &StratFix| {
        let oracle = MockReflectorClient::new(e, &f.oracle);
        oracle.set(
            &symbol_short!("RSK"),
            &(5 * PRICE_SCALE),
            &(5 * PRICE_SCALE),
            &100_000u64,
        );
        vault_of(e, f).record_stop();
    };
    check_role_call(stopped, |e, f| {
        vault_of(e, f).start_epoch();
    });
    check_role_call(none, |e, f| vault_of(e, f).lock_code());
}

/// After `upgrade` the vault runs a new code entry, so only the instance is
/// checked here.
#[test]
fn test_mainnet_ttl_upgrade_extends_the_instance_at_the_threshold() {
    for over in [1, 0] {
        let e = mainnet_env();
        let f = setup_strategy(&e);
        let new_code = e.upload(UpgradeTarget);
        wait_until_ttl(&e, &f.vault, INSTANCE_TTL_THRESHOLD + over);
        vault_of(&e, &f).upgrade(&new_code);
        let ttl = if over > 0 {
            INSTANCE_TTL_THRESHOLD + over
        } else {
            INSTANCE_TTL_TARGET - 1
        };
        assert_eq!(e.deployer().get_contract_instance_ttl(&f.vault), ttl);
    }
}

/// At the threshold, no call that a user signs and no view extends the
/// instance or the code: the user would pay the rent of the code.
#[test]
fn test_mainnet_ttl_user_calls_and_views_do_not_extend() {
    let e = mainnet_env();
    let f = setup_strategy(&e);
    let vault = vault_of(&e, &f);
    let other = Address::generate(&e);
    let at = INSTANCE_TTL_THRESHOLD;
    wait_until_ttl(&e, &f.vault, at);
    let same = || assert_eq!(vault_ttls(&e, &f.vault), (at, at));
    let expiration = e.ledger().sequence() + 1_000;

    vault.deposit(&f.user, &10_0000000i128, &f.user);
    same();
    vault.mint(&f.user, &10_0000000_000i128, &f.user);
    same();
    vault.withdraw(&f.user, &1_0000000i128, &f.user);
    same();
    vault.redeem(&f.user, &1_0000000_000i128, &f.user);
    same();
    vault.redeem_in_kind(&f.user, &1_0000000_000i128, &f.user);
    same();
    vault.transfer(&f.user, &other, &1_000i128);
    same();
    vault.approve(&f.user, &other, &5_000i128, &expiration);
    same();
    vault.transfer_from(&other, &f.user, &other, &1_000i128);
    same();
    vault.burn(&f.user, &1_000i128);
    same();
    vault.burn_from(&other, &f.user, &1_000i128);
    same();
    vault.collect_fees();
    same();

    vault.balance(&f.user);
    vault.total_supply();
    vault.name();
    vault.symbol();
    vault.decimals();
    vault.allowance(&f.user, &other);
    vault.asset();
    vault.total_assets();
    vault.convert_to_shares(&1_0000000i128);
    vault.convert_to_assets(&1_0000000_000i128);
    vault.max_deposit(&f.user);
    vault.max_mint(&f.user);
    vault.max_withdraw(&f.user);
    vault.max_redeem(&f.user);
    vault.preview_deposit(&1_0000000i128);
    vault.preview_withdraw(&1_0000000i128);
    vault.preview_redeem(&1_0000000_000i128);
    vault.preview_mint(&1_0000000_000i128);
    vault.get_nonce();
    vault.paused();
    vault.get_guardian();
    vault.code_locked();
    vault.get_epoch();
    vault.share_value_safe();
    vault.strategy_stopped();
    vault.de_risk_state();
    vault.get_config();
    vault.get_operator();
    vault.get_admin();
    vault.get_pending_admin();
    vault.safe_price(&f.risky);
    vault.get_fee_recipient();
    vault.get_high_water_mark();
    vault.get_deposit_cap();
    same();

    // Anyone records the stop.
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    oracle.set(
        &symbol_short!("RSK"),
        &(5 * PRICE_SCALE),
        &(5 * PRICE_SCALE),
        &100_000u64,
    );
    assert_eq!(vault.record_stop(), 100_000);
    same();
}

/// A balance entry and an allowance entry extend only at or under their
/// threshold, in a call that reads or writes them.
#[test]
fn test_mainnet_ttl_user_entries_extend_only_at_or_under_their_threshold() {
    let e = mainnet_env();
    let f = setup_strategy(&e);
    let vault = vault_of(&e, &f);
    let spender = Address::generate(&e);
    vault.approve(&f.user, &spender, &1_000_000i128, &3_000_000u32);
    let balance = DataKey::Balance(f.user.clone());
    let allowance = DataKey::Allowance(f.user.clone(), spender.clone());
    let network = MAINNET_MIN_PERSISTENT_ENTRY_TTL - 1;
    assert_eq!(entry_ttl(&e, &f, &balance), network);
    assert_eq!(entry_ttl(&e, &f, &allowance), network);

    wait_ledgers(&e, network - USER_TTL_THRESHOLD - 1);
    vault.transfer_from(&spender, &f.user, &spender, &1i128);
    assert_eq!(entry_ttl(&e, &f, &balance), USER_TTL_THRESHOLD + 1);
    assert_eq!(entry_ttl(&e, &f, &allowance), USER_TTL_THRESHOLD + 1);

    wait_ledgers(&e, 1);
    vault.transfer_from(&spender, &f.user, &spender, &1i128);
    assert_eq!(entry_ttl(&e, &f, &balance), USER_TTL_TARGET - 1);
    assert_eq!(entry_ttl(&e, &f, &allowance), USER_TTL_TARGET - 1);
    // The entry of the receiver is one ledger old: it got the TTL of the network.
    let received = DataKey::Balance(spender.clone());
    assert_eq!(entry_ttl(&e, &f, &received), network - 1);
    // The instance and the code did not move.
    assert_eq!(
        vault_ttls(&e, &f.vault),
        (USER_TTL_THRESHOLD, USER_TTL_THRESHOLD)
    );
}

/// A view that reads a balance extends the entry at its threshold, and not the
/// instance or the code.
#[test]
fn test_mainnet_ttl_a_read_extends_the_user_entry_at_the_threshold() {
    let e = mainnet_env();
    let f = setup_strategy(&e);
    let vault = vault_of(&e, &f);
    let balance = DataKey::Balance(f.user.clone());
    let network = MAINNET_MIN_PERSISTENT_ENTRY_TTL - 1;
    wait_ledgers(&e, network - USER_TTL_THRESHOLD - 1);
    vault.balance(&f.user);
    assert_eq!(entry_ttl(&e, &f, &balance), USER_TTL_THRESHOLD + 1);
    wait_ledgers(&e, 1);
    vault.balance(&f.user);
    assert_eq!(entry_ttl(&e, &f, &balance), USER_TTL_TARGET - 1);
    let instance = INSTANCE_TTL_THRESHOLD;
    assert_eq!(vault_ttls(&e, &f.vault), (instance, instance));
}

/// On a ledger whose new entries live under the threshold, the constructor
/// extends the instance and the code to the target.
#[test]
fn test_constructor_extends_a_new_vault_under_the_threshold() {
    let e = Env::default();
    assert!(e.ledger().get().min_persistent_entry_ttl < INSTANCE_TTL_THRESHOLD);
    let f = setup_strategy_with(&e, false);
    let target = INSTANCE_TTL_TARGET;
    assert_eq!(vault_ttls(&e, &f.vault), (target, target));
}
