import { Networks } from "@stellar/stellar-base";

/**
 * The sandbox runs on Stellar testnet only. There is no path to the public
 * network: every transaction is built with this passphrase, and a test fails
 * if it changes (test/network.test.ts).
 */
export const NETWORK_PASSPHRASE: string = Networks.TESTNET;

export const NETWORK_ID = "stellar:testnet";

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";
