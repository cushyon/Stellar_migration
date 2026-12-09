#![no_std]
//! Aquarius adapter: the vault trades on one Aquarius pool through this contract.

use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, panic_with_error, symbol_short, token,
    vec, Address, Env, IntoVal, Symbol, Vec,
};

#[cfg(test)]
mod test;
#[cfg(test)]
mod test_pool;

const POOL: Symbol = symbol_short!("POOL");
const TOKENS: Symbol = symbol_short!("TOKENS");

/// Instance TTL threshold and target, in ledgers.
// PARAM: risk parameter, set per deployment
const INSTANCE_TTL_THRESHOLD: u32 = 518_400;
// PARAM: risk parameter, set per deployment
const INSTANCE_TTL_TARGET: u32 = 3_110_400;
const _: () = assert!(INSTANCE_TTL_THRESHOLD < INSTANCE_TTL_TARGET);

/// The part of an Aquarius pool that the adapter calls.
#[allow(dead_code)]
#[contractclient(name = "AquariusPoolClient")]
pub trait AquariusPool {
    fn get_tokens(e: Env) -> Vec<Address>;
    fn swap(
        e: Env,
        user: Address,
        in_idx: u32,
        out_idx: u32,
        in_amount: u128,
        out_min: u128,
    ) -> u128;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AdapterError {
    InvalidAmount = 7001,
    SameToken = 7002,
    TokenNotInPool = 7003,
    InvalidPool = 7004,
}

#[contract]
pub struct AquariusAdapter;

#[contractimpl]
impl AquariusAdapter {
    /// The pool and its token list cannot change after the deployment.
    pub fn __constructor(e: Env, pool: Address) {
        let tokens = AquariusPoolClient::new(&e, &pool).get_tokens();
        // Two tokens only. With more, a pool that changes its token order can pay a third token.
        if tokens.len() != 2 {
            panic_with_error!(&e, AdapterError::InvalidPool);
        }
        e.storage().instance().set(&POOL, &pool);
        e.storage().instance().set(&TOKENS, &tokens);
        e.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_TARGET);
    }

    pub fn pool(e: Env) -> Address {
        e.storage().instance().get(&POOL).unwrap()
    }

    pub fn tokens(e: Env) -> Vec<Address> {
        e.storage().instance().get(&TOKENS).unwrap()
    }

    /// The `Router` shape of the vault: the caller has already sent `amount_in` here.
    pub fn swap(
        e: Env,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        to: Address,
    ) -> Result<i128, AdapterError> {
        if amount_in <= 0 {
            return Err(AdapterError::InvalidAmount);
        }
        if token_in == token_out {
            return Err(AdapterError::SameToken);
        }
        let tokens: Vec<Address> = e.storage().instance().get(&TOKENS).unwrap();
        let in_idx = tokens
            .first_index_of(&token_in)
            .ok_or(AdapterError::TokenNotInPool)?;
        let out_idx = tokens
            .first_index_of(&token_out)
            .ok_or(AdapterError::TokenNotInPool)?;

        // A trade keeps the instance live: no setter extends it.
        e.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_TARGET);

        let pool: Address = e.storage().instance().get(&POOL).unwrap();
        let me = e.current_contract_address();
        let input = token::Client::new(&e, &token_in);
        let output = token::Client::new(&e, &token_out);
        let input_before = input.balance(&me);
        let output_before = output.balance(&me);

        // Allow the pool to move exactly this input from the adapter to the pool.
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: Symbol::new(&e, "transfer"),
                    args: (me.clone(), pool.clone(), amount_in).into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);

        AquariusPoolClient::new(&e, &pool).swap(
            &me,
            &in_idx,
            &out_idx,
            &amount_in.unsigned_abs(),
            &0,
        );

        // Forward what arrived, not what the pool reported.
        let amount_out = output.balance(&me) - output_before;
        if amount_out > 0 {
            output.transfer(&me, &to, &amount_out);
        }

        // Send back the input that the pool did not keep.
        let kept_by_pool = input_before - input.balance(&me);
        let unspent = amount_in - kept_by_pool;
        if unspent > 0 {
            input.transfer(&me, &to, &unspent);
        }

        Ok(amount_out)
    }
}
