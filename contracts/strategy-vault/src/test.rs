#![cfg(test)]
// Token amounts are written as `<whole>_<7-decimals>` (e.g. 1_000_0000000 =
// 1000.0 at 7 dp); this deliberate grouping trips clippy's digit-grouping lint.
#![allow(clippy::inconsistent_digit_grouping)]

extern crate std;

use crate::errors::VaultError;
use crate::oracle::{Asset, PriceData};
use crate::storage::StrategyConfig;
use crate::{events, StrategyVaultContract, StrategyVaultContractArgs, StrategyVaultContractClient};
use soroban_sdk::{
    contract, contractimpl, symbol_short, vec,
    testutils::{Address as _, Events as _, Ledger as _},
    token, Address, Env, Event, IntoVal, Map, String, Symbol, Vec,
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

    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        let sym = match asset {
            Asset::Other(s) => s,
            _ => return None,
        };
        let lp: Map<Symbol, PriceData> = e.storage().instance().get(&symbol_short!("LP"))?;
        lp.get(sym)
    }

    pub fn prices(e: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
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
/// tokens). Ledger time is 100_000 so the first trade clears the cooldown.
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
    let vault_addr = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin,
            &base,
            &op,
            &String::from_str(e, "Vault Share"),
            &String::from_str(e, "vSHARE"),
            &7u32,
            &config,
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

        let mut allowed = Vec::new(&$e);
        allowed.push_back($token_addr.clone());
        let config = make_config(1_000_000_0000000, 60, allowed, Address::generate(&$e), Map::new(&$e), $token_addr.clone());

        #[allow(unused_variables)]
        let $vault_addr: Address = $e.register(
            StrategyVaultContract,
            StrategyVaultContractArgs::__constructor(
                &$admin,
                &$token_addr,
                &$op,
                &String::from_str(&$e, "Vault Share"),
                &String::from_str(&$e, "vSHARE"),
                &7u32,
                &config,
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
    }
}

/// Config with fees enabled (base-only allowlist, empty symbol map).
fn fee_config(e: &Env, base: &Address, mgmt: u32, perf: u32) -> StrategyConfig {
    let mut allowed = Vec::new(e);
    allowed.push_back(base.clone());
    let mut cfg = make_config(1_000_000_0000000, 60, allowed, Address::generate(e), Map::new(e), base.clone());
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
    let mut allowed = Vec::new(&e);
    allowed.push_back(token_addr.clone());
    let config = make_config(1_000_000_0000000, 60, allowed, Address::generate(&e), Map::new(&e), token_addr.clone());

    let vault_addr: Address = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin,
            &token_addr,
            &operator,
            &String::from_str(&e, "Vault Share"),
            &String::from_str(&e, "vSHARE"),
            &7u32,
            &config,
        ),
    );
    let vault = StrategyVaultContractClient::new(&e, &vault_addr);

    assert_eq!(vault.name(), String::from_str(&e, "Vault Share"));
    assert_eq!(vault.symbol(), String::from_str(&e, "vSHARE"));
    assert_eq!(vault.decimals(), 7);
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

    let mut allowed = Vec::new(&e);
    allowed.push_back(token_addr.clone());
    let config = make_config(1_000_000_0000000, 60, allowed, Address::generate(&e), Map::new(&e), token_addr.clone());
    let name = String::from_str(&e, "VS");

    let vault_addr: Address = e.register(
        StrategyVaultContract,
        StrategyVaultContractArgs::__constructor(
            &admin, &token_addr, &admin, &name, &name, &7u32, &config,
        ),
    );
    let vault = StrategyVaultContractClient::new(&e, &vault_addr);

    for func in ["initialize", "__constructor"] {
        let args: Vec<soroban_sdk::Val> = (
            attacker.clone(),
            token_addr.clone(),
            attacker.clone(),
            name.clone(),
            name.clone(),
            7u32,
            config.clone(),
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

    let mut allowed = Vec::new(&e);
    allowed.push_back(token_addr.clone());
    let new_config = make_config(500_0000000, 120, allowed, Address::generate(&e), Map::new(&e), token_addr.clone());

    vault.set_config(&new_config);
    let stored = vault.get_config();
    assert_eq!(stored.max_trade_size, 500_0000000);
    assert_eq!(stored.cooldown_period, 120);
    assert_eq!(stored.mgmt_fee_bps, 0);
    assert_eq!(stored.perf_fee_bps, 0);
}

#[test]
fn test_set_admin() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    let new_admin = Address::generate(&e);

    vault.set_admin(&new_admin);
    assert_eq!(vault.get_admin(), new_admin);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
#[should_panic(expected = "Error(Contract, #28)")] // FloorBreached
fn test_strategy_floor_breached() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);
    let router = MockRouterClient::new(&e, &f.router);

    // Hold 500 base and 250 safe (fair swap). Loosen the oracle cap so a bad
    // fill can reach the floor; the floor must then refuse it on its own.
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    router.set_out(&250_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.base, &f.risky, &500_0000000i128, &250_0000000i128, &0u64, &200_000u64, &Vec::new(&e),
    );
    let mut cfg = vault.get_config();
    cfg.max_slippage_bps = 9_000;
    vault.set_config(&cfg);

    // The market falls: the safe token now costs 4.0 base. Value = 500/4 + 250 = 375 safe for the 1000 base deposited, floor 300.
    oracle.set(&symbol_short!("RSK"), &(4 * PRICE_SCALE), &(4 * PRICE_SCALE), &100_000u64);
    // Add risk with a terrible fill: 200 safe should buy 800 base, the router pays 100.
    // Value after = 600/4 + 50 = 200 safe < 300 -> refused.
    e.ledger().set_timestamp(100_100);
    router.set_out(&100_0000000i128);
    vault.execute_strategy(
        &f.op, &f.router, &f.risky, &f.base, &200_0000000i128, &1i128, &1u64, &200_000u64, &Vec::new(&e),
    );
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    vault.start_epoch();
}

#[test]
fn test_start_epoch_allowed_after_a_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    oracle.set(&symbol_short!("RSK"), &(5 * PRICE_SCALE), &(5 * PRICE_SCALE), &100_000u64);
    assert!(vault.strategy_stopped());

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
/// crash to 5.0 base per safe token puts the value (260 safe) under the floor (300).
fn stopped_vault<'a>(e: &'a Env, f: &StratFix) -> StrategyVaultContractClient<'a> {
    let vault = StrategyVaultContractClient::new(e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
#[should_panic(expected = "Error(Contract, #47)")] // StrategyNotStopped
fn test_redeem_in_kind_refused_before_the_stop() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    vault.redeem_in_kind(&f.user, &1_0000000i128, &f.user);
}

#[test]
#[should_panic(expected = "Error(Contract, #47)")] // StrategyNotStopped
fn test_redeem_in_kind_refused_without_an_epoch() {
    let e = Env::default();
    let f = setup_strategy_with(&e, false);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    vault.redeem_in_kind(&f.user, &1_0000000i128, &f.user);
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);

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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);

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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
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
    let risky = Address::generate(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);

    vault.safe_price(&risky);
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
fn test_guardian_defaults_to_admin() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    assert_eq!(vault.get_guardian(), admin);
    assert!(!vault.paused());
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
    // The first deposit mints almost `i128::MAX` shares.
    let assets = i128::MAX / 1_000;
    sac.mint(&user, &assets);
    vault.deposit(&user, &assets, &user);

    assert_eq!(vault.try_convert_to_assets(&1i128), Err(Ok(view_error())));
}

#[test]
fn test_offset_overflow_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, user);
    let overflow = Err(Ok(VaultError::MathOverflow));
    // 10^39 does not fit in an i128.
    let mut cfg = vault.get_config();
    cfg.decimals_offset = 39;
    vault.set_config(&cfg);

    assert_eq!(vault.try_share_value_safe(), overflow);
    assert_eq!(vault.try_deposit(&user, &1_000i128, &user), overflow);
    assert_eq!(vault.try_convert_to_shares(&1i128), Err(Ok(view_error())));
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
    let risky = Address::generate(&e);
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
fn test_oracle_timestamp_after_the_ledger_time_returns_math_overflow() {
    setup!(e, token_addr, sac, tc, vault_addr, vault, admin, op, _user);
    e.ledger().set_timestamp(100_000);
    let mock_addr = e.register(MockReflector, ());
    let mock = MockReflectorClient::new(&e, &mock_addr);
    let risky = Address::generate(&e);
    point_vault_at_mock(&e, &vault_addr, &token_addr, &risky, &mock_addr);
    let rsk = symbol_short!("RSK");
    let xlm = symbol_short!("XLM");
    let price = 2 * PRICE_SCALE;
    let overflow = Err(Ok(VaultError::MathOverflow));

    // The quote of the asset.
    mock.set(&rsk, &price, &price, &100_001u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);

    // The quote of the base.
    mock.set(&rsk, &price, &price, &100_000u64);
    mock.set(&xlm, &PRICE_SCALE, &PRICE_SCALE, &100_001u64);
    assert_eq!(vault.try_safe_price(&risky), overflow);
}

#[test]
fn test_strategy_cooldown_overflow_returns_math_overflow() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let path = Vec::new(&e);
    let amount = 100_0000000i128;
    let out = 50_0000000i128;
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
    MockRouterClient::new(&e, &f.router).set_out(&out);
    let trade = |nonce: u64| {
        vault.try_execute_strategy(
            &f.op,
            &f.router,
            &f.base,
            &f.risky,
            &amount,
            &out,
            &nonce,
            &200_000u64,
            &path,
        )
    };

    // The first trade sets the last trade time to 100_000.
    assert_eq!(trade(0), Ok(Ok(())));
    let mut cfg = vault.get_config();
    cfg.cooldown_period = u64::MAX;
    vault.set_config(&cfg);
    assert_eq!(trade(1), Err(Ok(VaultError::MathOverflow)));
}
