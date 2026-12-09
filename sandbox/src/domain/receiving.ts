/**
 * Receiving details and deposit instructions of a sandbox account: test
 * numbers in valid formats, derived from the account ID, so they never change.
 */
import { format, toUnits } from "../lib/money";
import { iso } from "../lib/util";
import type { AccountRow } from "./model";
import { DEPOSIT_FEES, type DepositRail } from "./pricing";
import { makeIban, withClabeCheckDigit } from "./validation";

async function digitsOf(seed: string, length: number): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)));
  let digits = "";
  for (const byte of bytes) digits += String(byte % 10);
  return digits.slice(0, length);
}

function withAbaCheckDigit(first8: string): string {
  const d = [...first8].map(Number) as number[];
  const partial = 3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]!);
  return `${first8}${(10 - (partial % 10)) % 10}`;
}

export const SANDBOX_BANK = "Sandbox Bank";
export const SANDBOX_BANK_ADDRESS = "Test details. No real bank account.";
export const SANDBOX_BENEFICIARY = "TroqPay Sandbox";

function railTerms(rail: DepositRail) {
  const rule = DEPOSIT_FEES[rail];
  const feeCurrency = rule.fixedUsd === "0" ? rule.currency : "USD";
  return {
    rail,
    fee: {
      percent: format(rule.percent * 100_000n, 2),
      fixed: format(toUnits(rule.fixedUsd), 2),
      currency: rule.currency === "USDC" ? "USDC" : feeCurrency,
    },
    minimumAmount: rule.minimum ? { amount: format(toUnits(rule.minimum), 2), currency: rule.currency } : null,
  };
}

async function evpKey(seed: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)));
  const hex = [...bytes.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function receivingDetails(account: AccountRow, issuer: string) {
  const digits = await digitsOf(`receiving:${account.id}`, 40);
  const personal = account.type === "personal";
  return [
    {
      currency: "USDC",
      status: "active",
      method: "account_details",
      payers: "anyone",
      rails: [railTerms("stellar")],
      details: { network: "stellar", address: account.wallet_address, asset: { code: "USDC", issuer }, memoRequired: false },
      livemode: false,
    },
    {
      currency: "USD",
      status: "active",
      method: "account_details",
      payers: "anyone",
      rails: [railTerms("ach"), railTerms("wire"), railTerms("swift")],
      details: {
        beneficiaryName: account.name,
        accountNumber: `8${digits.slice(0, 9)}`,
        routingNumber: withAbaCheckDigit("09100001"),
        bic: "SBOXUS33",
        bankName: SANDBOX_BANK,
        bankAddress: SANDBOX_BANK_ADDRESS,
      },
      livemode: false,
    },
    {
      currency: "EUR",
      status: "active",
      method: "account_details",
      // A personal euro account takes only transfers in the holder's name.
      payers: personal ? "account_holder_only" : "anyone",
      rails: [railTerms("sepa")],
      details: {
        beneficiaryName: account.name,
        iban: makeIban("DE", `99999999${digits.slice(10, 20)}`),
        bic: "SBOXDEFFXXX",
        bankName: SANDBOX_BANK,
        bankAddress: SANDBOX_BANK_ADDRESS,
      },
      livemode: false,
    },
    {
      currency: "BRL",
      status: "active",
      method: "account_details",
      payers: "anyone",
      rails: [railTerms("pix")],
      details: {
        accountName: account.name,
        pixKey: await evpKey(`pix:${account.id}`),
        pixKeyType: "evp",
        bankName: SANDBOX_BANK,
        branch: "0001",
        accountNumber: digits.slice(20, 28),
        ispb: "99999999",
      },
      livemode: false,
    },
    {
      currency: "MXN",
      status: "active",
      method: "deposit",
      payers: "account_holder_only",
      rails: [railTerms("spei")],
      details: null,
      livemode: false,
    },
  ];
}

function tlv(id: string, value: string): string {
  return `${id}${String(value.length).padStart(2, "0")}${value}`;
}

function crc16(payload: string): string {
  let crc = 0xffff;
  for (let index = 0; index < payload.length; index += 1) {
    crc ^= payload.charCodeAt(index) << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/** A Pix copy-and-paste code (BR Code) with a valid checksum. Test only. */
export async function pixInstructions(depositId: string, amount: string, expiresAt: number) {
  const key = await evpKey(`pix-deposit:${depositId}`);
  const body =
    tlv("00", "01") +
    tlv("26", tlv("00", "br.gov.bcb.pix") + tlv("01", key)) +
    tlv("52", "0000") +
    tlv("53", "986") +
    tlv("54", amount) +
    tlv("58", "BR") +
    tlv("59", "TROQPAY SANDBOX") +
    tlv("60", "SAO PAULO") +
    tlv("62", tlv("05", depositId.replace(/[^A-Za-z0-9]/gu, "").slice(0, 25)));
  const withCrcId = `${body}6304`;
  return {
    rail: "pix",
    currency: "BRL",
    amount,
    pixCode: `${withCrcId}${crc16(withCrcId)}`,
    expiresAt: iso(expiresAt),
    beneficiary: { name: SANDBOX_BENEFICIARY, document: "12.345.678/0001-95" },
  };
}

/** The CLABE to send pesos to (a test STP number), the exact amount and the deadline. */
export async function speiInstructions(depositId: string, amount: string, expiresAt: number) {
  const digits = await digitsOf(`spei:${depositId}`, 11);
  return {
    rail: "spei",
    currency: "MXN",
    amount,
    clabe: withClabeCheckDigit(`646180${digits}`),
    bankName: "STP",
    beneficiary: { name: SANDBOX_BENEFICIARY, document: null },
    expiresAt: iso(expiresAt),
  };
}
