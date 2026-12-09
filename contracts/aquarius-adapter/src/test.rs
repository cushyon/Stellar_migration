//! Tests of the Aquarius adapter. No test uses `mock_all_auths`.

extern crate std;

use super::*;
use crate::test_pool::{Pull, Script, SwapCall, TestPool, TestPoolArgs, TestPoolClient};
use soroban_sdk::testutils::storage::Instance as _;
use soroban_sdk::testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::InvokeError;

/// The `Router` trait of the vault, from `strategy-vault/src/strategy.rs`.
#[allow(dead_code)]
#[contractclient(name = "RouterClient")]
pub trait Router {
    fn swap(e: Env, token_in: Address, token_out: Address, amount_in: i128, to: Address) -> i128;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TestVaultError {
    SlippageExceeded = 21,
}

/// Test vault: the swap steps of the vault, with a minimum output and no access control.
#[contract]
pub struct TestVault;

#[contractimpl]
impl TestVault {
    pub fn trade(
        e: Env,
        router: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_amount_out: i128,
    ) -> Result<i128, TestVaultError> {
        let me = e.current_contract_address();
        let balance_out_before = token::Client::new(&e, &token_out).balance(&me);
        token::Client::new(&e, &token_in).transfer(&me, &router, &amount_in);
        let _reported = RouterClient::new(&e, &router).swap(&token_in, &token_out, &amount_in, &me);
        let amount_out = token::Client::new(&e, &token_out).balance(&me) - balance_out_before;
        if amount_out < min_amount_out {
            return Err(TestVaultError::SlippageExceeded);
        }
        Ok(amount_out)
    }
}

const POOL_FUNDS: i128 = 1_000_000;
const VAULT_FUNDS: i128 = 100_000;
const POOL_SWAP_KILLED: u32 = 206;
const TOKEN_BALANCE_ERROR: u32 = 10;
/// Not a contract code: the host stopped the call.
const STOPPED_BY_THE_HOST: InvokeError = InvokeError::Abort;

struct World {
    e: Env,
    admin: Address,
    token_0: Address,
    token_1: Address,
    pool: Address,
    adapter: Address,
    vault: Address,
}

impl World {
    fn adapter(&self) -> AquariusAdapterClient<'_> {
        AquariusAdapterClient::new(&self.e, &self.adapter)
    }

    fn pool(&self) -> TestPoolClient<'_> {
        TestPoolClient::new(&self.e, &self.pool)
    }

    fn vault(&self) -> TestVaultClient<'_> {
        TestVaultClient::new(&self.e, &self.vault)
    }

    fn balance(&self, token: &Address, holder: &Address) -> i128 {
        token::Client::new(&self.e, token).balance(holder)
    }

    /// The token admin signs this one `mint`.
    fn mint(&self, token: &Address, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.e, token)
            .mock_auths(&[MockAuth {
                address: &self.admin,
                invoke: &MockAuthInvoke {
                    contract: token,
                    fn_name: "mint",
                    args: (to.clone(), amount).into_val(&self.e),
                    sub_invokes: &[],
                },
            }])
            .mint(to, &amount);
    }

    /// `from` signs this one `transfer`.
    fn send(&self, token: &Address, from: &Address, to: &Address, amount: i128) {
        token::Client::new(&self.e, token)
            .mock_auths(&[MockAuth {
                address: from,
                invoke: &MockAuthInvoke {
                    contract: token,
                    fn_name: "transfer",
                    args: (from.clone(), to.clone(), amount).into_val(&self.e),
                    sub_invokes: &[],
                },
            }])
            .transfer(from, to, &amount);
    }

    fn trader_with(&self, token: &Address, amount: i128) -> Address {
        let trader = Address::generate(&self.e);
        self.mint(token, &trader, amount);
        trader
    }

    fn assert_adapter_is_empty(&self) {
        assert_eq!(self.balance(&self.token_0, &self.adapter), 0);
        assert_eq!(self.balance(&self.token_1, &self.adapter), 0);
    }
}

fn world_in(e: Env) -> World {
    let admin = Address::generate(&e);
    let token_0 = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let token_1 = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let pool = e.register(
        TestPool,
        TestPoolArgs::__constructor(&vec![&e, token_0.clone(), token_1.clone()]),
    );
    let adapter = e.register(AquariusAdapter, AquariusAdapterArgs::__constructor(&pool));
    let vault = e.register(TestVault, ());
    let w = World {
        e,
        admin,
        token_0,
        token_1,
        pool,
        adapter,
        vault,
    };
    for token in [&w.token_0, &w.token_1] {
        w.mint(token, &w.pool, POOL_FUNDS);
        w.mint(token, &w.vault, VAULT_FUNDS);
    }
    w
}

fn world() -> World {
    world_in(Env::default())
}

/// The pool pulls the input one time, pays `pay`, and reports `pay`.
fn honest(pay: i128) -> Script {
    Script {
        pull: Pull::Requested,
        pull_output: 0,
        send_back: 0,
        pay,
        report: pay as u128,
    }
}

#[test]
fn constructor_stores_the_pool_and_its_tokens() {
    let w = world();
    assert_eq!(w.adapter().pool(), w.pool);
    assert_eq!(
        w.adapter().tokens(),
        vec![&w.e, w.token_0.clone(), w.token_1.clone()]
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #7004)")]
fn constructor_refuses_a_pool_with_fewer_than_two_tokens() {
    let e = Env::default();
    let token = Address::generate(&e);
    let pool = e.register(TestPool, TestPoolArgs::__constructor(&vec![&e, token]));
    e.register(AquariusAdapter, AquariusAdapterArgs::__constructor(&pool));
}

#[test]
fn pool_cannot_change_after_deployment() {
    let w = world();
    let other_pool = w.e.register(
        TestPool,
        TestPoolArgs::__constructor(&vec![&w.e, w.token_1.clone(), w.token_0.clone()]),
    );

    for name in ["__constructor", "set_pool", "set_tokens", "upgrade"] {
        let result = w.e.try_invoke_contract::<(), soroban_sdk::Error>(
            &w.adapter,
            &Symbol::new(&w.e, name),
            (other_pool.clone(),).into_val(&w.e),
        );
        assert!(result.is_err(), "{name} must not be callable");
    }
    assert_eq!(w.adapter().pool(), w.pool);
    assert_eq!(
        w.adapter().tokens(),
        vec![&w.e, w.token_0.clone(), w.token_1.clone()]
    );
}

#[test]
fn pool_with_a_new_token_order_cannot_take_the_other_token() {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.mint(&w.token_1, &w.adapter, 5_000);
    w.pool().set_script(&honest(990));

    // The pool now reads index 0 as `token_1`.
    w.pool()
        .set_tokens(&vec![&w.e, w.token_1.clone(), w.token_0.clone()]);

    assert_eq!(
        w.adapter().tokens(),
        vec![&w.e, w.token_0.clone(), w.token_1.clone()]
    );
    assert_eq!(
        w.adapter()
            .try_swap(&w.token_0, &w.token_1, &1_000, &trader),
        Err(Err(STOPPED_BY_THE_HOST))
    );
    assert_eq!(w.balance(&w.token_0, &w.adapter), 1_000);
    assert_eq!(w.balance(&w.token_1, &w.adapter), 5_000);

    // Control: the same swap works with the token order of the deployment.
    w.pool()
        .set_tokens(&vec![&w.e, w.token_0.clone(), w.token_1.clone()]);
    assert_eq!(
        w.adapter().swap(&w.token_0, &w.token_1, &1_000, &trader),
        990
    );
}

#[test]
fn swap_pulls_input_with_the_adapters_own_authorization() {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.pool().set_script(&honest(990));

    let amount_out = w.adapter().swap(&w.token_0, &w.token_1, &1_000, &trader);

    assert_eq!(amount_out, 990);
    // No address signed for the swap.
    assert_eq!(w.e.auths(), std::vec![]);
    assert_eq!(
        w.pool().last_call(),
        Some(SwapCall {
            user: w.adapter.clone(),
            in_idx: 0,
            out_idx: 1,
            in_amount: 1_000,
            out_min: 0,
        })
    );
    assert_eq!(w.balance(&w.token_0, &trader), 0);
    assert_eq!(w.balance(&w.token_1, &trader), 990);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS + 1_000);
    assert_eq!(w.balance(&w.token_1, &w.pool), POOL_FUNDS - 990);
    w.assert_adapter_is_empty();
}

#[test]
fn swap_works_in_the_other_direction() {
    let w = world();
    let trader = w.trader_with(&w.token_1, 2_000);
    w.send(&w.token_1, &trader, &w.adapter, 2_000);
    w.pool().set_script(&honest(1_950));

    let amount_out = w.adapter().swap(&w.token_1, &w.token_0, &2_000, &trader);

    assert_eq!(amount_out, 1_950);
    assert_eq!(w.e.auths(), std::vec![]);
    assert_eq!(
        w.pool().last_call(),
        Some(SwapCall {
            user: w.adapter.clone(),
            in_idx: 1,
            out_idx: 0,
            in_amount: 2_000,
            out_min: 0,
        })
    );
    assert_eq!(w.balance(&w.token_1, &trader), 0);
    assert_eq!(w.balance(&w.token_0, &trader), 1_950);
    assert_eq!(w.balance(&w.token_1, &w.pool), POOL_FUNDS + 2_000);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS - 1_950);
    w.assert_adapter_is_empty();
}

#[test]
fn vault_trades_in_both_directions_with_no_signature() {
    let w = world();

    w.pool().set_script(&honest(4_950));
    let amount_out = w
        .vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900);
    assert_eq!(amount_out, 4_950);
    assert_eq!(w.e.auths(), std::vec![]);
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS - 5_000);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS + 4_950);
    w.assert_adapter_is_empty();

    w.pool().set_script(&honest(2_970));
    let amount_out = w
        .vault()
        .trade(&w.adapter, &w.token_1, &w.token_0, &3_000, &2_950);
    assert_eq!(amount_out, 2_970);
    assert_eq!(w.e.auths(), std::vec![]);
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS - 5_000 + 2_970);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS + 4_950 - 3_000);
    w.assert_adapter_is_empty();
}

#[test]
fn swap_forwards_the_balance_delta_not_the_reported_amount() {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.pool().set_script(&Script {
        report: 990,
        ..honest(700)
    });

    let amount_out = w.adapter().swap(&w.token_0, &w.token_1, &1_000, &trader);

    assert_eq!(amount_out, 700);
    assert_eq!(w.balance(&w.token_1, &trader), 700);
    w.assert_adapter_is_empty();
}

#[test]
fn swap_sends_back_the_input_that_the_pool_returns() {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.pool().set_script(&Script {
        send_back: 400,
        ..honest(594)
    });

    let amount_out = w.adapter().swap(&w.token_0, &w.token_1, &1_000, &trader);

    assert_eq!(amount_out, 594);
    assert_eq!(w.balance(&w.token_0, &trader), 400);
    assert_eq!(w.balance(&w.token_1, &trader), 594);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS + 600);
    w.assert_adapter_is_empty();
}

#[test]
fn swap_sends_back_the_full_input_when_the_pool_pulls_nothing() {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.pool().set_script(&Script {
        pull: Pull::Nothing,
        ..honest(0)
    });

    let amount_out = w.adapter().swap(&w.token_0, &w.token_1, &1_000, &trader);

    assert_eq!(amount_out, 0);
    assert_eq!(w.balance(&w.token_0, &trader), 1_000);
    assert_eq!(w.balance(&w.token_1, &trader), 0);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS);
    w.assert_adapter_is_empty();
}

/// The adapter holds more than the pool tries to pull, so a balance is never the cause.
fn world_with_a_funded_adapter() -> (World, Address) {
    let w = world();
    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    w.mint(&w.token_0, &w.adapter, 5_000);
    w.mint(&w.token_1, &w.adapter, 5_000);
    (w, trader)
}

fn assert_host_stops_the_swap(w: &World, trader: &Address) {
    let result = w.adapter().try_swap(&w.token_0, &w.token_1, &1_000, trader);
    assert_eq!(result, Err(Err(STOPPED_BY_THE_HOST)));
    assert_eq!(w.balance(&w.token_0, &w.adapter), 6_000);
    assert_eq!(w.balance(&w.token_1, &w.adapter), 5_000);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS);
    assert_eq!(w.balance(&w.token_1, &w.pool), POOL_FUNDS);
    assert_eq!(w.balance(&w.token_1, trader), 0);

    // Control: the same swap works when the pool pulls `amount_in` one time.
    w.pool().set_script(&honest(990));
    assert_eq!(
        w.adapter().swap(&w.token_0, &w.token_1, &1_000, trader),
        990
    );
    assert_eq!(w.balance(&w.token_0, &w.adapter), 5_000);
    assert_eq!(w.balance(&w.token_1, &w.adapter), 5_000);
}

#[test]
fn pool_cannot_pull_more_than_amount_in() {
    let (w, trader) = world_with_a_funded_adapter();
    w.pool().set_script(&Script {
        pull: Pull::Amount(1_001),
        ..honest(990)
    });
    assert_host_stops_the_swap(&w, &trader);
}

#[test]
fn pool_cannot_pull_less_than_amount_in() {
    let (w, trader) = world_with_a_funded_adapter();
    w.pool().set_script(&Script {
        pull: Pull::Amount(999),
        ..honest(990)
    });
    assert_host_stops_the_swap(&w, &trader);
}

#[test]
fn pool_cannot_pull_the_input_twice() {
    let (w, trader) = world_with_a_funded_adapter();
    w.pool().set_script(&Script {
        pull: Pull::Twice,
        ..honest(990)
    });
    assert_host_stops_the_swap(&w, &trader);
}

#[test]
fn pool_cannot_pull_the_output_token() {
    let (w, trader) = world_with_a_funded_adapter();
    w.pool().set_script(&Script {
        pull_output: 1,
        ..honest(990)
    });
    assert_host_stops_the_swap(&w, &trader);
}

#[test]
fn swap_refuses_a_token_outside_the_pool() {
    let w = world();
    let other =
        w.e.register_stellar_asset_contract_v2(w.admin.clone())
            .address();
    let trader = w.trader_with(&other, 1_000);
    w.send(&other, &trader, &w.adapter, 1_000);
    w.mint(&w.token_0, &w.adapter, 1_000);
    w.pool().set_script(&honest(990));

    assert_eq!(
        w.adapter().try_swap(&other, &w.token_1, &1_000, &trader),
        Err(Ok(AdapterError::TokenNotInPool))
    );
    assert_eq!(
        w.adapter().try_swap(&w.token_0, &other, &1_000, &trader),
        Err(Ok(AdapterError::TokenNotInPool))
    );
    assert_eq!(w.pool().last_call(), None);
}

#[test]
fn swap_refuses_equal_tokens() {
    let w = world();
    w.mint(&w.token_0, &w.adapter, 1_000);
    w.pool().set_script(&honest(990));

    assert_eq!(
        w.adapter()
            .try_swap(&w.token_0, &w.token_0, &1_000, &w.vault),
        Err(Ok(AdapterError::SameToken))
    );
    assert_eq!(w.pool().last_call(), None);
}

#[test]
fn swap_refuses_an_amount_of_zero_or_less() {
    let w = world();
    w.mint(&w.token_0, &w.adapter, 1_000);
    w.pool().set_script(&honest(990));

    for amount_in in [0, -1, i128::MIN] {
        assert_eq!(
            w.adapter()
                .try_swap(&w.token_0, &w.token_1, &amount_in, &w.vault),
            Err(Ok(AdapterError::InvalidAmount))
        );
    }
    assert_eq!(w.pool().last_call(), None);
}

#[test]
fn swap_fails_when_the_caller_did_not_send_the_input() {
    let w = world();
    let caller = Address::generate(&w.e);
    w.pool().set_script(&honest(990));

    let result = w
        .adapter()
        .try_swap(&w.token_0, &w.token_1, &1_000, &caller);

    assert_eq!(result, Err(Err(InvokeError::Contract(TOKEN_BALANCE_ERROR))));
    assert_eq!(w.balance(&w.token_1, &caller), 0);
    assert_eq!(w.balance(&w.token_1, &w.pool), POOL_FUNDS);
}

#[test]
fn killed_pool_error_reaches_the_caller() {
    let w = world();
    w.pool().set_script(&honest(4_950));
    w.pool().set_killed(&true);

    let trader = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &trader, &w.adapter, 1_000);
    assert_eq!(
        w.adapter()
            .try_swap(&w.token_0, &w.token_1, &1_000, &trader),
        Err(Err(InvokeError::Contract(POOL_SWAP_KILLED)))
    );

    assert_eq!(
        w.vault()
            .try_trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900),
        Err(Err(InvokeError::Contract(POOL_SWAP_KILLED)))
    );
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS);

    w.pool().set_killed(&false);
    assert_eq!(
        w.vault()
            .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900),
        4_950
    );
}

#[test]
fn bad_fill_reverts_when_the_caller_sets_a_minimum() {
    let w = world();
    // The pool keeps the full input and pays 10.
    w.pool().set_script(&honest(10));

    let result = w
        .vault()
        .try_trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900);

    assert_eq!(result, Err(Ok(TestVaultError::SlippageExceeded)));
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS);
    assert_eq!(w.balance(&w.token_0, &w.pool), POOL_FUNDS);
    assert_eq!(w.balance(&w.token_1, &w.pool), POOL_FUNDS);
    w.assert_adapter_is_empty();
}

#[test]
fn limit_a_caller_with_no_minimum_takes_the_bad_fill() {
    let w = world();
    w.pool().set_script(&honest(10));

    let amount_out = w
        .vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &0);

    assert_eq!(amount_out, 10);
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS - 5_000);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS + 10);
    w.assert_adapter_is_empty();
}

#[test]
fn second_caller_gets_nothing_after_a_trade() {
    let w = world();
    w.pool().set_script(&Script {
        send_back: 1_000,
        ..honest(3_900)
    });
    w.vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &3_900);
    w.assert_adapter_is_empty();

    let second = Address::generate(&w.e);
    w.pool().set_script(&honest(990));
    assert_eq!(
        w.adapter()
            .try_swap(&w.token_0, &w.token_1, &1_000, &second),
        Err(Err(InvokeError::Contract(TOKEN_BALANCE_ERROR)))
    );
    assert_eq!(
        w.adapter()
            .try_swap(&w.token_1, &w.token_0, &1_000, &second),
        Err(Err(InvokeError::Contract(TOKEN_BALANCE_ERROR)))
    );
    assert_eq!(w.balance(&w.token_0, &second), 0);
    assert_eq!(w.balance(&w.token_1, &second), 0);
}

#[test]
fn tokens_in_the_adapter_do_not_change_the_result_of_a_trade() {
    let w = world();
    w.mint(&w.token_0, &w.adapter, 777);
    w.mint(&w.token_1, &w.adapter, 333);
    w.pool().set_script(&Script {
        send_back: 1_000,
        ..honest(3_900)
    });

    let amount_out = w
        .vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &3_900);

    assert_eq!(amount_out, 3_900);
    assert_eq!(w.balance(&w.token_0, &w.vault), VAULT_FUNDS - 4_000);
    assert_eq!(w.balance(&w.token_1, &w.vault), VAULT_FUNDS + 3_900);
    assert_eq!(w.balance(&w.token_0, &w.adapter), 777);
    assert_eq!(w.balance(&w.token_1, &w.adapter), 333);
}

#[test]
fn limit_tokens_sent_outside_a_trade_can_be_used_by_any_caller() {
    let w = world();
    let owner = w.trader_with(&w.token_0, 1_000);
    w.send(&w.token_0, &owner, &w.adapter, 1_000);

    let second = Address::generate(&w.e);
    w.pool().set_script(&honest(990));
    let amount_out = w.adapter().swap(&w.token_0, &w.token_1, &1_000, &second);

    assert_eq!(amount_out, 990);
    assert_eq!(w.balance(&w.token_1, &second), 990);
    assert_eq!(w.balance(&w.token_1, &owner), 0);
    w.assert_adapter_is_empty();
}

fn instance_ttl(w: &World) -> u32 {
    w.e.as_contract(&w.adapter, || w.e.storage().instance().get_ttl())
}

#[test]
fn instance_ttl_untouched_above_the_threshold() {
    // A new entry of the test ledger is under the threshold: the constructor extended it.
    let w = world();
    assert_eq!(instance_ttl(&w), INSTANCE_TTL_TARGET);

    w.e.ledger()
        .with_mut(|ledger| ledger.sequence_number += 1_000);
    assert_eq!(instance_ttl(&w), INSTANCE_TTL_TARGET - 1_000);

    w.pool().set_script(&honest(4_950));
    w.vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900);
    assert_eq!(instance_ttl(&w), INSTANCE_TTL_TARGET - 1_000);
}

#[test]
fn instance_ttl_extended_to_target_under_the_threshold() {
    // New entries live 6 000 000 ledgers here, so the other contracts stay live.
    let e = Env::default();
    e.ledger()
        .with_mut(|ledger| ledger.min_persistent_entry_ttl = 6_000_000);
    let w = world_in(e);
    let ttl_at_deployment = instance_ttl(&w);
    assert!(ttl_at_deployment > INSTANCE_TTL_TARGET);

    let wait = ttl_at_deployment - INSTANCE_TTL_THRESHOLD + 1_000;
    w.e.ledger()
        .with_mut(|ledger| ledger.sequence_number += wait);
    assert_eq!(instance_ttl(&w), INSTANCE_TTL_THRESHOLD - 1_000);

    w.pool().set_script(&honest(4_950));
    w.vault()
        .trade(&w.adapter, &w.token_0, &w.token_1, &5_000, &4_900);
    assert_eq!(instance_ttl(&w), INSTANCE_TTL_TARGET);
}
