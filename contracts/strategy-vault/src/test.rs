#![cfg(test)]
// Token amounts are written as `<whole>_<7-decimals>` (e.g. 1_000_0000000 =
// 1000.0 at 7 dp); this deliberate grouping trips clippy's digit-grouping lint.
#![allow(clippy::inconsistent_digit_grouping)]

extern crate std;

use crate::errors::VaultError;
use crate::floor::EpochState;
use crate::oracle::{Asset, PriceData};
use crate::storage::StrategyConfig;
use crate::{events, StrategyVaultContract, StrategyVaultContractArgs, StrategyVaultContractClient};
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, Ledger as _, MockAuth,
        MockAuthInvoke,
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
            &admin,
            &admin,
            &String::from_str(e, "Vault Share"),
            &String::from_str(e, "vSHARE"),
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
fn test_strategy_floor_breached() {
    let e = Env::default();
    let f = setup_strategy(&e);
    let vault = StrategyVaultContractClient::new(&e, &f.vault);
    let oracle = MockReflectorClient::new(&e, &f.oracle);

    // Hold 798.8 base and 100.6 safe after a fair swap.
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
        &admin, &base, &admin, &guardian, &recipient, &name, &name, &config,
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
    // The first deposit mints almost `i128::MAX` shares.
    let assets = i128::MAX / 1_000;
    sac.mint(&user, &assets);
    vault.deposit(&user, &assets, &user);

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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
    assert_eq!(vault.try_start_epoch(), Err(Ok(no_history)));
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);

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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);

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
    let admin = Address::generate(e);
    let name = String::from_str(e, "VS");
    let args = StrategyVaultContractArgs::__constructor(
        &admin, base, &admin, &admin, &admin, &name, &name, config,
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
    vault.deposit(&f.user, &1_000_0000000i128, &f.user);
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
        &admin, base, &operator, &guardian, &recipient, &name, &name, config,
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
    assert_eq!(
        emitted,
        std::vec![
            role("admin", &r.admin),
            role("operator", &r.operator),
            role("guardian", &r.guardian),
            role("fee_recipient", &r.recipient),
            config_set.to_xdr(&e, &r.vault),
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
    let constructed = vec![
        &e,
        first("admin", &r.admin),
        first("operator", &r.operator),
        first("guardian", &r.guardian),
        first("fee_recipient", &r.recipient),
        raw(config_topics, config.clone().into_val(&e)),
    ];
    assert_eq!(emitted(), constructed);

    let next = Address::generate(&e);
    vault.set_operator(&next);
    let data = (r.operator.clone(), next.clone()).into_val(&e);
    assert_eq!(emitted(), vec![&e, raw(role_set("operator"), data)]);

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
