#![cfg(test)]
extern crate std;

use crate::{DemoContract, DemoContractClient, Error};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, String, Val, Vec,
};

/// What the owner starts with: 10 USDC (7 decimals).
const START: i128 = 100_000_000;
/// 0.5 USDC, the tip pera's own write tests use.
const TIP: i128 = 5_000_000;

/// A USDC Stellar Asset Contract, the demo contract constructed with it and an owner holding START.
/// Authorizations are mocked and recorded, so env.auths() shows what the last call asked for.
fn setup() -> (Env, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let usdc = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let demo = env.register(DemoContract, (usdc.clone(),));
    let owner = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&owner, &START);
    (env, usdc, demo, owner)
}

/// The events `contract` published, as (topics, data). Filtered by contract so the SAC's own
/// events never count; read right after the call under test.
fn events_of(env: &Env, contract: &Address) -> Vec<(Vec<Val>, Val)> {
    let mut events = Vec::new(env);
    for (address, topics, data) in env.events().all().iter() {
        if &address == contract {
            events.push_back((topics, data));
        }
    }
    events
}

/// USDC balances of the owner and of the demo contract.
fn balances(env: &Env, usdc: &Address, owner: &Address, demo: &Address) -> (i128, i128) {
    let token = TokenClient::new(env, usdc);
    (token.balance(owner), token.balance(demo))
}

#[test]
fn ping_publishes_the_note_and_moves_nothing() {
    let (env, usdc, demo, owner) = setup();
    let note = String::from_str(&env, "hello from pera");

    assert_eq!(DemoContractClient::new(&env, &demo).ping(&note), note);
    assert!(env.auths().is_empty());
    assert_eq!(events_of(&env, &demo), vec![&env, ((symbol_short!("ping"),).into_val(&env), note.into_val(&env))]);
    assert_eq!(balances(&env, &usdc, &owner, &demo), (START, 0));
}

#[test]
fn tip_moves_usdc_from_the_owner_to_the_contract() {
    let (env, usdc, demo, owner) = setup();

    DemoContractClient::new(&env, &demo).tip(&owner, &TIP);

    // The owner authorizes tip(owner, TIP) and, inside it, the USDC transfer to the contract: the
    // tree pera's write tests simulate (tipTree in apps/api/src/tools/write.test.ts).
    assert_eq!(
        env.auths(),
        std::vec![(
            owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((demo.clone(), symbol_short!("tip"), (owner.clone(), TIP).into_val(&env))),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((usdc.clone(), symbol_short!("transfer"), (owner.clone(), demo.clone(), TIP).into_val(&env))),
                    sub_invocations: std::vec![],
                }],
            },
        )]
    );
    assert_eq!(events_of(&env, &demo), vec![&env, ((symbol_short!("tip"), owner.clone()).into_val(&env), TIP.into_val(&env))]);
    assert_eq!(balances(&env, &usdc, &owner, &demo), (START - TIP, TIP));
}

#[test]
fn tip_refuses_an_amount_of_zero_or_less() {
    let (env, usdc, demo, owner) = setup();
    let client = DemoContractClient::new(&env, &demo);

    for amount in [0, -1, i128::MIN] {
        assert_eq!(client.try_tip(&owner, &amount), Err(Ok(Error::InvalidAmount)));
    }
    assert_eq!(balances(&env, &usdc, &owner, &demo), (START, 0));
}

/// The host error pera's simulation sees: decodeContractErrorCode reads "Error(Contract, #1)".
#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn a_refused_tip_reaches_pera_as_contract_error_1() {
    let (env, _usdc, demo, owner) = setup();
    DemoContractClient::new(&env, &demo).tip(&owner, &0);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn tip_needs_the_owner_authorization() {
    let (env, _usdc, demo, owner) = setup();
    // Enforce authorizations again, with none given.
    env.set_auths(&[]);
    DemoContractClient::new(&env, &demo).tip(&owner, &TIP);
}
