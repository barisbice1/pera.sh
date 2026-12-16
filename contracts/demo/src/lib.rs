//! pera's demo contract: what the `write` MCP tool calls in demos and in the evidence (plan 5.4).
//!
//! - `ping(note)` moves nothing: it publishes the note as an event and returns it.
//! - `tip(from, amount)` moves `amount` USDC (7 decimals) from `from` to this contract.
//!
//! Names and types are the ones pera's API and tests use (apps/api/src/tools/write.test.ts):
//! `ping(note: String) -> String` and `tip(from: Address, amount: i128)`. The constructor stores
//! the USDC Stellar Asset Contract (SAC) once, at deploy. There is no admin and no way to move tips
//! out: the contract only holds testnet USDC, and the write allowlist exposes nothing else.
//!
//! Event names stay clear of token event names (transfer, mint, burn, clawback, approve): pera's
//! effects decoder reads those as token events and treats one of another shape as undecodable.
#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, symbol_short, token, Address, Env, String, Symbol};

/// Instance storage key of the USDC SAC address.
const USDC: Symbol = symbol_short!("USDC");

/// Reaches pera as "contract error #N". Other numbers come from the USDC SAC that tip calls.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// tip: the amount is zero or negative.
    InvalidAmount = 1,
}

#[contract]
pub struct DemoContract;

#[contractimpl]
impl DemoContract {
    /// Runs once, at deploy: usdc is the SAC every tip pays in (Circle's testnet USDC).
    pub fn __constructor(env: Env, usdc: Address) {
        env.storage().instance().set(&USDC, &usdc);
    }

    /// Moves nothing and needs no authorization: publishes ["ping"] with the note and returns it.
    pub fn ping(env: Env, note: String) -> String {
        env.events().publish((symbol_short!("ping"),), note.clone());
        note
    }

    /// Moves amount USDC from `from` to this contract. `from` authorizes tip(from, amount) and,
    /// inside it, the USDC transfer. Publishes ["tip", from] with the amount.
    pub fn tip(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        // Set by the constructor, which runs exactly once, at deploy.
        let usdc: Address = env.storage().instance().get(&USDC).unwrap();
        // The only creditor is this contract, which is on pera's write allowlist: a tip within the
        // owner's caps can run under an auto grant (plan 5.2 rule 4).
        token::TokenClient::new(&env, &usdc).transfer(&from, &env.current_contract_address(), &amount);
        env.events().publish((symbol_short!("tip"), from), amount);
        Ok(())
    }
}

mod test;
