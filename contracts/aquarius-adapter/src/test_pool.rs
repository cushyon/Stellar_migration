//! Test pool and hook token: stand-ins for one Aquarius pool and for a pool token, for the
//! adapter tests only.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    vec, Address, Env, IntoVal, Map, Symbol, Vec,
};

const TOKENS: Symbol = symbol_short!("TOKENS");
const SCRIPT: Symbol = symbol_short!("SCRIPT");
const KILLED: Symbol = symbol_short!("KILLED");
const LAST: Symbol = symbol_short!("LAST");
const CALL_BACK: Symbol = symbol_short!("CALLBACK");
const ANSWERS: Symbol = symbol_short!("ANSWERS");

/// The codes of the real pool for the same refusals.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TestPoolError {
    SwapKilled = 206,
    OutMinNotSatisfied = 2006,
    CannotSwapSameToken = 2007,
    InTokenOutOfBounds = 2008,
    OutTokenOutOfBounds = 2009,
    ZeroAmount = 2018,
}

/// How the pool pulls the input token from `user`. The real pool does `Requested`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Pull {
    Requested,
    Twice,
    Amount(i128),
    Nothing,
}

/// What the pool does with the tokens in the next swaps.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Script {
    pub pull: Pull,
    pub pull_output: i128,
    pub send_back: i128,
    pub pay: i128,
    pub report: u128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapCall {
    pub user: Address,
    pub in_idx: u32,
    pub out_idx: u32,
    pub in_amount: u128,
    pub out_min: u128,
}

#[contract]
pub struct TestPool;

#[contractimpl]
impl TestPool {
    pub fn __constructor(e: Env, tokens: Vec<Address>) {
        e.storage().instance().set(&TOKENS, &tokens);
    }

    pub fn set_script(e: Env, script: Script) {
        e.storage().instance().set(&SCRIPT, &script);
    }

    pub fn set_killed(e: Env, killed: bool) {
        e.storage().instance().set(&KILLED, &killed);
    }

    /// Not in the real pool: a test uses it to act as a pool with new code.
    pub fn set_tokens(e: Env, tokens: Vec<Address>) {
        e.storage().instance().set(&TOKENS, &tokens);
    }

    /// Not in the real pool: in the next swaps the pool first calls `adapter` back.
    pub fn set_call_back(e: Env, adapter: Address) {
        e.storage().instance().set(&CALL_BACK, &adapter);
    }

    /// If each call back of the last swap worked: the getter `pool`, then `swap`.
    pub fn call_back_results(e: Env) -> Option<Vec<bool>> {
        e.storage().instance().get(&ANSWERS)
    }

    /// Not in the real pool: calls the getter `pool` of `adapter` and returns if the call worked.
    pub fn can_call(e: Env, adapter: Address) -> bool {
        e.try_invoke_contract::<Address, soroban_sdk::Error>(
            &adapter,
            &Symbol::new(&e, "pool"),
            Vec::new(&e),
        )
        .is_ok()
    }

    pub fn last_call(e: Env) -> Option<SwapCall> {
        e.storage().instance().get(&LAST)
    }

    pub fn get_tokens(e: Env) -> Vec<Address> {
        e.storage().instance().get(&TOKENS).unwrap()
    }

    pub fn swap(
        e: Env,
        user: Address,
        in_idx: u32,
        out_idx: u32,
        in_amount: u128,
        out_min: u128,
    ) -> u128 {
        if e.storage().instance().get(&KILLED).unwrap_or(false) {
            panic_with_error!(&e, TestPoolError::SwapKilled);
        }
        user.require_auth();

        let tokens: Vec<Address> = e.storage().instance().get(&TOKENS).unwrap();
        if in_idx == out_idx {
            panic_with_error!(&e, TestPoolError::CannotSwapSameToken);
        }
        if in_idx >= tokens.len() {
            panic_with_error!(&e, TestPoolError::InTokenOutOfBounds);
        }
        if out_idx >= tokens.len() {
            panic_with_error!(&e, TestPoolError::OutTokenOutOfBounds);
        }
        if in_amount == 0 {
            panic_with_error!(&e, TestPoolError::ZeroAmount);
        }

        let me = e.current_contract_address();
        let input = token::Client::new(&e, &tokens.get_unchecked(in_idx));
        let output = token::Client::new(&e, &tokens.get_unchecked(out_idx));
        let script: Script = e.storage().instance().get(&SCRIPT).unwrap();
        let requested = in_amount as i128;

        let call_back: Option<Address> = e.storage().instance().get(&CALL_BACK);
        if let Some(adapter) = call_back {
            let getter_worked = Self::can_call(e.clone(), adapter.clone());
            let swap_worked = e
                .try_invoke_contract::<i128, soroban_sdk::Error>(
                    &adapter,
                    &Symbol::new(&e, "swap"),
                    (
                        tokens.get_unchecked(in_idx),
                        tokens.get_unchecked(out_idx),
                        requested,
                        me.clone(),
                    )
                        .into_val(&e),
                )
                .is_ok();
            e.storage()
                .instance()
                .set(&ANSWERS, &vec![&e, getter_worked, swap_worked]);
        }

        match script.pull {
            Pull::Requested => input.transfer(&user, &me, &requested),
            Pull::Twice => {
                input.transfer(&user, &me, &requested);
                input.transfer(&user, &me, &requested);
            }
            Pull::Amount(amount) => input.transfer(&user, &me, &amount),
            Pull::Nothing => {}
        }
        if script.pull_output > 0 {
            output.transfer(&user, &me, &script.pull_output);
        }
        if script.send_back > 0 {
            input.transfer(&me, &user, &script.send_back);
        }
        if script.pay > 0 {
            output.transfer(&me, &user, &script.pay);
        }
        if script.report < out_min {
            panic_with_error!(&e, TestPoolError::OutMinNotSatisfied);
        }

        e.storage().instance().set(
            &LAST,
            &SwapCall {
                user,
                in_idx,
                out_idx,
                in_amount,
                out_min,
            },
        );
        script.report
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

/// A pool token that tries to use the authorization of the adapter.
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
