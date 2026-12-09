//! Test Soroswap and hook token: stand-ins for the router, the factory, one pair and a pair
//! token, for the adapter tests only.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    vec, Address, Env, IntoVal, Map, Symbol, Vec,
};

const FACTORY: Symbol = symbol_short!("FACTORY");
const SCRIPT: Symbol = symbol_short!("SCRIPT");
const LAST: Symbol = symbol_short!("LAST");
const TOKENS: Symbol = symbol_short!("TOKENS");
const PAIR: Symbol = symbol_short!("PAIR");
const CALL_BACK: Symbol = symbol_short!("CALLBACK");
const ANSWERS: Symbol = symbol_short!("ANSWERS");

/// The codes of the real router and of the real factory for the same refusals.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TestSoroswapError {
    PairDoesNotExist = 205,
    NegativeNotAllowed = 502,
    DeadlineExpired = 503,
    InsufficientOutputAmount = 507,
}

/// How the router pulls the input token from `to`. The real router does `Requested`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Pull {
    Requested,
    Twice,
    Amount(i128),
    Nothing,
}

/// What the router does with the tokens in the next swaps.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Script {
    pub pull: Pull,
    /// The real router sends the input to the pair. A value sends it to this address.
    pub pull_to: Option<Address>,
    pub pull_output: i128,
    pub send_back: i128,
    pub pay: i128,
    pub report: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapCall {
    pub amount_in: i128,
    pub amount_out_min: i128,
    pub path: Vec<Address>,
    pub to: Address,
    pub deadline: u64,
}

/// Holds the liquidity. The real pair pays the output to `to` from its own balance.
#[contract]
pub struct TestPair;

#[contractimpl]
impl TestPair {
    pub fn pay(e: Env, token: Address, to: Address, amount: i128) {
        token::Client::new(&e, &token).transfer(&e.current_contract_address(), &to, &amount);
    }
}

#[contract]
pub struct TestFactory;

#[contractimpl]
impl TestFactory {
    pub fn __constructor(e: Env, token_a: Address, token_b: Address, pair: Address) {
        e.storage()
            .instance()
            .set(&TOKENS, &vec![&e, token_a, token_b]);
        e.storage().instance().set(&PAIR, &pair);
    }

    pub fn get_pair(e: Env, token_a: Address, token_b: Address) -> Address {
        let tokens: Vec<Address> = e.storage().instance().get(&TOKENS).unwrap();
        if token_a == token_b || !tokens.contains(&token_a) || !tokens.contains(&token_b) {
            panic_with_error!(&e, TestSoroswapError::PairDoesNotExist);
        }
        e.storage().instance().get(&PAIR).unwrap()
    }
}

#[contract]
pub struct TestRouter;

#[contractimpl]
impl TestRouter {
    pub fn __constructor(e: Env, factory: Address) {
        e.storage().instance().set(&FACTORY, &factory);
    }

    pub fn set_script(e: Env, script: Script) {
        e.storage().instance().set(&SCRIPT, &script);
    }

    /// Not in the real router: in the next swaps the router first calls `adapter` back.
    pub fn set_call_back(e: Env, adapter: Address) {
        e.storage().instance().set(&CALL_BACK, &adapter);
    }

    /// If each call back of the last swap worked: the getter `router`, then `swap`.
    pub fn call_back_results(e: Env) -> Option<Vec<bool>> {
        e.storage().instance().get(&ANSWERS)
    }

    /// Not in the real router: calls the getter `router` of `adapter` and returns if the call
    /// worked.
    pub fn can_call(e: Env, adapter: Address) -> bool {
        e.try_invoke_contract::<Address, soroban_sdk::Error>(
            &adapter,
            &Symbol::new(&e, "router"),
            Vec::new(&e),
        )
        .is_ok()
    }

    pub fn last_call(e: Env) -> Option<SwapCall> {
        e.storage().instance().get(&LAST)
    }

    pub fn get_factory(e: Env) -> Address {
        e.storage().instance().get(&FACTORY).unwrap()
    }

    pub fn swap_exact_tokens_for_tokens(
        e: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128> {
        if amount_in < 0 || amount_out_min < 0 {
            panic_with_error!(&e, TestSoroswapError::NegativeNotAllowed);
        }
        to.require_auth();
        if e.ledger().timestamp() >= deadline {
            panic_with_error!(&e, TestSoroswapError::DeadlineExpired);
        }

        let token_in = path.get_unchecked(0);
        let token_out = path.get_unchecked(1);
        let factory: Address = e.storage().instance().get(&FACTORY).unwrap();
        let pair = TestFactoryClient::new(&e, &factory).get_pair(&token_in, &token_out);
        let script: Script = e.storage().instance().get(&SCRIPT).unwrap();
        if script.report < amount_out_min {
            panic_with_error!(&e, TestSoroswapError::InsufficientOutputAmount);
        }

        let call_back: Option<Address> = e.storage().instance().get(&CALL_BACK);
        if let Some(adapter) = call_back {
            let getter_worked = Self::can_call(e.clone(), adapter.clone());
            let swap_worked = e
                .try_invoke_contract::<i128, soroban_sdk::Error>(
                    &adapter,
                    &Symbol::new(&e, "swap"),
                    (
                        token_in.clone(),
                        token_out.clone(),
                        amount_in,
                        e.current_contract_address(),
                    )
                        .into_val(&e),
                )
                .is_ok();
            e.storage()
                .instance()
                .set(&ANSWERS, &vec![&e, getter_worked, swap_worked]);
        }

        let input = token::Client::new(&e, &token_in);
        let output = token::Client::new(&e, &token_out);
        let destination = script.pull_to.unwrap_or(pair.clone());
        match script.pull {
            Pull::Requested => input.transfer(&to, &destination, &amount_in),
            Pull::Twice => {
                input.transfer(&to, &destination, &amount_in);
                input.transfer(&to, &destination, &amount_in);
            }
            Pull::Amount(amount) => input.transfer(&to, &destination, &amount),
            Pull::Nothing => {}
        }
        if script.pull_output > 0 {
            output.transfer(&to, &pair, &script.pull_output);
        }

        let pair_client = TestPairClient::new(&e, &pair);
        if script.send_back > 0 {
            pair_client.pay(&token_in, &to, &script.send_back);
        }
        if script.pay > 0 {
            pair_client.pay(&token_out, &to, &script.pay);
        }

        e.storage().instance().set(
            &LAST,
            &SwapCall {
                amount_in,
                amount_out_min,
                path,
                to,
                deadline,
            },
        );
        vec![&e, amount_in, script.report]
    }
}

const BALANCES: Symbol = symbol_short!("BALANCES");
const HOOK: Symbol = symbol_short!("HOOK");
const BAL_CALLS: Symbol = symbol_short!("BAL_CALLS");
const HOOK_RAN: Symbol = symbol_short!("HOOK_RAN");

/// When the hook token tries its transfer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HookAt {
    /// At the `balance` call with this number. The count starts at `set_hook`.
    BalanceCall(u32),
    /// At the first `transfer` call after `set_hook`.
    Transfer,
}

/// One transfer of another token, which the hook token tries from inside its own call.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Hook {
    pub at: HookAt,
    pub token: Address,
    pub from: Address,
    pub to: Address,
    pub amount: i128,
}

/// A pair token that tries to use the authorization of the adapter.
#[contract]
pub struct HookToken;

fn balances(e: &Env) -> Map<Address, i128> {
    e.storage().instance().get(&BALANCES).unwrap_or(Map::new(e))
}

fn run_hook(e: &Env, hook: &Hook) {
    let worked = token::Client::new(e, &hook.token)
        .try_transfer(&hook.from, &hook.to, &hook.amount)
        .is_ok();
    e.storage().instance().set(&HOOK_RAN, &worked);
}

#[contractimpl]
impl HookToken {
    pub fn mint(e: Env, to: Address, amount: i128) {
        let mut all = balances(&e);
        all.set(to.clone(), all.get(to).unwrap_or(0) + amount);
        e.storage().instance().set(&BALANCES, &all);
    }

    pub fn set_hook(e: Env, hook: Hook) {
        e.storage().instance().set(&HOOK, &hook);
        e.storage().instance().set(&BAL_CALLS, &0u32);
        e.storage().instance().remove(&HOOK_RAN);
    }

    /// If the transfer of the hook worked. `None`: the hook did not run.
    pub fn hook_result(e: Env) -> Option<bool> {
        e.storage().instance().get(&HOOK_RAN)
    }

    pub fn balance(e: Env, id: Address) -> i128 {
        let calls: u32 = e.storage().instance().get(&BAL_CALLS).unwrap_or(0) + 1;
        e.storage().instance().set(&BAL_CALLS, &calls);
        let hook: Option<Hook> = e.storage().instance().get(&HOOK);
        if let Some(hook) = hook {
            if hook.at == HookAt::BalanceCall(calls) {
                run_hook(&e, &hook);
            }
        }
        balances(&e).get(id).unwrap_or(0)
    }

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let hook: Option<Hook> = e.storage().instance().get(&HOOK);
        if let Some(hook) = hook {
            let ran: Option<bool> = e.storage().instance().get(&HOOK_RAN);
            if hook.at == HookAt::Transfer && ran.is_none() {
                run_hook(&e, &hook);
            }
        }
        let mut all = balances(&e);
        let from_balance = all.get(from.clone()).unwrap_or(0);
        if from_balance < amount {
            panic!("hook token: the balance is too low");
        }
        all.set(from, from_balance - amount);
        all.set(to.clone(), all.get(to).unwrap_or(0) + amount);
        e.storage().instance().set(&BALANCES, &all);
    }
}
