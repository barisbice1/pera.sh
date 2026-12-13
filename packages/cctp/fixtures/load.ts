import { readFileSync } from "node:fs";

/** Recorded network responses, wrapped with their source URL and fetch time. */
export interface Recorded<T> {
  source: string;
  fetchedAt: string;
  note?: string;
  response: T;
}

/** A Horizon transaction, trimmed to what the tests read. */
export interface RecordedTx {
  source: string;
  fetchedAt: string;
  hash: string;
  ledger: number;
  source_account: string;
  envelope_xdr: string;
}

export interface IrisMessagesBody {
  messages: Array<{
    message: string;
    attestation: string;
    eventNonce: string;
    status: string;
    destinationMintTxHash?: string;
    decodedMessage: {
      sourceDomain: string;
      destinationDomain: string;
      nonce: string;
      recipient: string;
      destinationCaller: string;
      minFinalityThreshold: string;
      finalityThresholdExecuted: string;
      decodedMessageBody: { mintRecipient: string; amount: string; maxFee: string; feeExecuted: string; expirationBlock: string; hookData: string | null };
    };
  }>;
  sourceTxHash: string;
}

export function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as T;
}

/** Plain pera-shaped burn: 0.3 USDC, no hook data, max_fee 0 (Stellar testnet tx af92872d…). */
export const plainBurn = () => fixture<Recorded<IrisMessagesBody>>("iris-message-27-af92872d.json");
/** Circle Forwarder burn with hook data and a non-zero fee (tx 0e975448…). */
export const forwardedBurn = () => fixture<Recorded<IrisMessagesBody>>("iris-message-27-0e975448.json");
export const burnTx = () => fixture<RecordedTx>("stellar-burn-af92872d.json");
export const approveTx = () => fixture<RecordedTx>("stellar-approve-3c9c90d8.json");
export const feesResponse = () => fixture<Recorded<Array<{ finalityThreshold: number; minimumFee: number }>>>("iris-fees-27-6.json");
