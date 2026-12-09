/** Format checks for account identifiers: check digits, Pix keys, Stellar addresses and memos. */
import { StrKey } from "@stellar/stellar-base";

export function isValidClabe(value: string): boolean {
  if (!/^\d{18}$/u.test(value)) return false;
  const weights = [3, 7, 1];
  let sum = 0;
  for (let index = 0; index < 17; index += 1) {
    sum += (Number(value[index]) * weights[index % 3]!) % 10;
  }
  return (10 - (sum % 10)) % 10 === Number(value[17]);
}

/** A CLABE from its first 17 digits, with the check digit. */
export function withClabeCheckDigit(first17: string): string {
  const weights = [3, 7, 1];
  let sum = 0;
  for (let index = 0; index < 17; index += 1) {
    sum += (Number(first17[index]) * weights[index % 3]!) % 10;
  }
  return `${first17}${(10 - (sum % 10)) % 10}`;
}

export function isValidUsRoutingNumber(value: string): boolean {
  if (!/^\d{9}$/u.test(value)) return false;
  const d = [...value].map(Number) as number[];
  const sum = 3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]! + d[8]!);
  return sum !== 0 && sum % 10 === 0;
}

function ibanRemainder(value: string): number {
  const rearranged = `${value.slice(4)}${value.slice(0, 4)}`;
  let remainder = 0;
  for (const character of rearranged) {
    const digits = /\d/u.test(character) ? character : String(character.charCodeAt(0) - 55);
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

export function normalizeIban(value: string): string {
  return value.replace(/\s/gu, "").toUpperCase();
}

export function isValidIban(value: string): boolean {
  const normalized = normalizeIban(value);
  return /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/u.test(normalized) && ibanRemainder(normalized) === 1;
}

/** An IBAN for a country and a basic bank account number, with check digits. */
export function makeIban(country: string, bban: string): string {
  const check = 98 - ibanRemainder(`${country}00${bban}`);
  return `${country}${String(check).padStart(2, "0")}${bban}`;
}

export function isValidBic(value: string): boolean {
  return /^[A-Z0-9]{8}([A-Z0-9]{3})?$/u.test(value.toUpperCase());
}

export function isValidCpf(value: string): boolean {
  if (!/^\d{11}$/u.test(value) || /^(\d)\1{10}$/u.test(value)) return false;
  const digits = [...value].map(Number);
  const check = (length: number) => {
    const total = digits.slice(0, length).reduce((sum, digit, index) => sum + digit * (length + 1 - index), 0);
    const remainder = (total * 10) % 11;
    return remainder === 10 ? 0 : remainder;
  };
  return digits[9] === check(9) && digits[10] === check(10);
}

export function isValidCnpj(value: string): boolean {
  if (!/^[0-9A-Z]{12}\d{2}$/u.test(value) || /^(.)\1{13}$/u.test(value)) return false;
  const values = [...value].map((character) => character.charCodeAt(0) - 48);
  const check = (base: number[]) => {
    const weights = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const remainder = base.reduce((total, digit, index) => total + digit * weights[index]!, 0) % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const first = check(values.slice(0, 12));
  return values[12] === first && values[13] === check([...values.slice(0, 12), first]);
}

/** A CPF (11 digits) or CNPJ (14 characters) without punctuation, or null. */
export function normalizeBrazilianDocument(value: string): string | null {
  const compact = value.trim().toUpperCase().replace(/[.\-/\s]/gu, "");
  if (/^\d{11}$/u.test(compact)) return isValidCpf(compact) ? compact : null;
  if (/^[0-9A-Z]{12}\d{2}$/u.test(compact)) return isValidCnpj(compact) ? compact : null;
  return null;
}

export type PixKeyType = "cpf" | "cnpj" | "email" | "phone" | "evp";

/** The key in its normal form, or null when it is not a valid key of the type. */
export function normalizePixKey(type: PixKeyType, value: string): string | null {
  const trimmed = value.trim();
  switch (type) {
    case "cpf": {
      const digits = trimmed.replace(/[.\-\s]/gu, "");
      return isValidCpf(digits) ? digits : null;
    }
    case "cnpj": {
      const compact = trimmed.toUpperCase().replace(/[.\-/\s]/gu, "");
      return /^[0-9A-Z]{12}\d{2}$/u.test(compact) && isValidCnpj(compact) ? compact : null;
    }
    case "email": {
      const email = trimmed.toLowerCase();
      return email.length <= 77 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : null;
    }
    case "phone": {
      const phone = trimmed.replace(/[\s()-]/gu, "");
      return /^\+55[1-9]\d(?:9\d{8}|\d{8})$/u.test(phone) ? phone : null;
    }
    case "evp": {
      const evp = trimmed.toLowerCase();
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(evp) ? evp : null;
    }
  }
}

export function maskPixKey(type: PixKeyType, key: string): string {
  switch (type) {
    case "cpf":
      return `***.${key.slice(3, 6)}.${key.slice(6, 9)}-**`;
    case "cnpj":
      return `${key.slice(0, 2)}.${key.slice(2, 5)}.${key.slice(5, 8)}/${key.slice(8, 12)}-${key.slice(12)}`;
    case "email": {
      const [local = "", domain = ""] = key.split("@");
      return `${local.slice(0, 2)}•••@${domain}`;
    }
    case "phone":
      return `+55 ${key.slice(3, 5)} •••••-${key.slice(-4)}`;
    case "evp":
      return `••••${key.slice(-4)}`;
  }
}

export function maskEnd(value: string): string {
  const compact = value.replace(/\s/gu, "");
  return `••••${compact.slice(-4)}`;
}

export function isValidStellarAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value);
}

const MAX_MEMO_ID = 18446744073709551615n;

export function isValidMemo(memo: { type: "text" | "id"; value: string }): boolean {
  if (memo.type === "id") {
    return /^(?:0|[1-9]\d{0,19})$/u.test(memo.value) && BigInt(memo.value) <= MAX_MEMO_ID;
  }
  return memo.value.length > 0 && new TextEncoder().encode(memo.value).length <= 28;
}

/** SEPA countries the API pays. */
export const SEPA_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IS", "IE", "IT",
  "LV", "LI", "LT", "LU", "MT", "MC", "NL", "NO", "PL", "PT", "RO", "SM", "SK", "SI", "ES", "SE",
  "CH", "GB", "VA",
]);

/** Countries a SWIFT payout reaches. */
export const SWIFT_COUNTRIES = new Set([...SEPA_COUNTRIES, "AR", "BR", "MX", "US"]);
