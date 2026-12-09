//! Test Soroswap: a stand-in for the router, the factory and one pair, for the adapter tests only.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    vec, Address, Env, Symbol, Vec,
};

const FACTORY: Symbol = symbol_short!("FACTORY");
const SCRIPT: Symbol = symbol_short!("SCRIPT");
const LAST: Symbol = symbol_short!("LAST");
const TOKENS: Symbol = symbol_short!("TOKENS");
const PAIR: Symbol = symbol_short!("PAIR");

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
