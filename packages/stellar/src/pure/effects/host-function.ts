import { Asset, hash, StrKey, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import type { DecodedEffects, JsonValue } from "@pera/policy";
import { assetJson } from "./assets";
import { hex, scAddressToString, scValsToJson, xdrText } from "./scval";

/** What a host function (or an authorized function in an auth tree) invokes. */
export interface Invocation {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

export interface HostFunctionInfo {
  kind: NonNullable<DecodedEffects["hostFunction"]>;
  /** null for uploadContractWasm, which invokes nothing. */
  invocation: Invocation | null;
  details: { [key: string]: JsonValue };
}

/**
 * Deploying a contract runs its constructor: creations are shown as a call to "__constructor" of
 * the contract id they derive, so allowlist checks see the new contract like any other call.
 */
const CONSTRUCTOR = "__constructor";

export function describeHostFunction(func: xdr.HostFunction): HostFunctionInfo {
  switch (func.type) {
    case "hostFunctionTypeInvokeContract": {
      const invocation = invokeContractCall(func.invokeContract);
      return { kind: "invokeContract", invocation, details: { contract: invocation.contract, function: invocation.fn, args: scValsToJson(invocation.args).json } };
    }
    case "hostFunctionTypeCreateContract": {
      const { contractIdPreimage, executable } = func.createContract;
      return createInfo("createContract", contractIdPreimage, executable, []);
    }
    case "hostFunctionTypeCreateContractV2": {
      const { contractIdPreimage, executable, constructorArgs } = func.createContractV2;
      return createInfo("createContractV2", contractIdPreimage, executable, constructorArgs);
    }
    case "hostFunctionTypeUploadContractWasm":
      return { kind: "uploadContractWasm", invocation: null, details: { wasmHash: hex(hash(func.wasm)), wasmBytes: func.wasm.length } };
  }
}

/** The call an auth-tree node authorizes. */
export function authorizedCall(fn: xdr.SorobanAuthorizedFunction): Invocation {
  switch (fn.type) {
    case "sorobanAuthorizedFunctionTypeContractFn":
      return invokeContractCall(fn.contractFn);
    case "sorobanAuthorizedFunctionTypeCreateContractHostFn":
      return { contract: derivedContractId(fn.createContractHostFn.contractIdPreimage), fn: CONSTRUCTOR, args: [] };
    case "sorobanAuthorizedFunctionTypeCreateContractV2HostFn":
      return { contract: derivedContractId(fn.createContractV2HostFn.contractIdPreimage), fn: CONSTRUCTOR, args: fn.createContractV2HostFn.constructorArgs };
  }
}

/** Contract id a creation yields on testnet: sha256 of the ContractId hash preimage. */
export function derivedContractId(preimage: xdr.ContractIdPreimage): string {
  const networkId = hash(new TextEncoder().encode(NETWORK_PASSPHRASE));
  const full = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage: preimage }));
  return StrKey.encodeContract(hash(full.toXdr()));
}

function invokeContractCall(args: xdr.InvokeContractArgs): Invocation {
  return { contract: scAddressToString(args.contractAddress), fn: xdrText(args.functionName), args: [...args.args] };
}

function createInfo(kind: "createContract" | "createContractV2", preimage: xdr.ContractIdPreimage, executable: xdr.ContractExecutable, constructorArgs: readonly xdr.ScVal[]): HostFunctionInfo {
  const contract = derivedContractId(preimage);
  return {
    kind,
    invocation: { contract, fn: CONSTRUCTOR, args: [...constructorArgs] },
    details: { contract, ...preimageJson(preimage), executable: executableJson(executable), constructorArgs: scValsToJson(constructorArgs).json },
  };
}

function preimageJson(preimage: xdr.ContractIdPreimage): { [key: string]: JsonValue } {
  if (preimage.type === "contractIdPreimageFromAsset") return { fromAsset: assetJson(Asset.fromOperation(preimage.fromAsset)) };
  return { deployer: scAddressToString(preimage.fromAddress.address), salt: hex(preimage.fromAddress.salt.toBytes()) };
}

function executableJson(executable: xdr.ContractExecutable): JsonValue {
  switch (executable.type) {
    case "contractExecutableWasm":
      return { type: "wasm", wasmHash: hex(executable.wasmHash.toBytes()) };
    case "contractExecutableStellarAsset":
      return { type: "stellarAsset" };
    case "contractExecutableExternalRef":
      return { type: "externalRef", owner: scAddressToString(executable.externalRef.executableOwner), tag: xdrText(executable.externalRef.tag) };
  }
}
