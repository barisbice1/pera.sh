/**
 * Offline test kit for the API (plan 7 offline layer). One import gives everything:
 *
 *   const tc = await buildTestContext();            // PGlite + FakePrivyGateway + FakeChain + fakes
 *   const owner = await tc.createOwner({ usdc: "50000000" });
 *   const { caller } = await tc.createAgent(owner.userId);
 *   tc.chain.simulateCall(contract, "fn", { events: [sacTransferEvent("USDC", owner.wallet.address, to, 1n)] });
 *   await activateTestGrant(tc, owner, { autoTools: ["pay"], agentTokenHashes: [caller.tokenHash] });
 *   tc.clock.advance(60_000);                       // moves expiries and the chain's ledger together
 *   await tc.close();                                // in afterAll
 *
 * Services not under test: fakeServices({ grants: { current: async () => null } }); events to assert
 * on: recordingEvents({ clock: tc.clock }). Owners sign with owner.sign(hashHex) or owner.signer();
 * the kit holds no Stellar secret key.
 */
export * from "./clock";
export * from "./fake-chain";
export * from "./fake-services";
export * from "./context";
