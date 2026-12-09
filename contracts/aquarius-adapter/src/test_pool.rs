//! Test pool: a stand-in for one Aquarius pool, for the adapter tests only.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    Address, Env, Symbol, Vec,
};

const TOKENS: Symbol = symbol_short!("TOKENS");
const SCRIPT: Symbol = symbol_short!("SCRIPT");
const KILLED: Symbol = symbol_short!("KILLED");
const LAST: Symbol = symbol_short!("LAST");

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
