/** IDs, time, hashing and secrets. All crypto uses Web Crypto (native, cheap on CPU). */

const encoder = new TextEncoder();

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function newId(prefix: string): string {
  return `${prefix}_${toHex(randomBytes(8))}`;
}

const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 40 base62 characters from rejection sampling, so every character is uniform. */
export function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

/** ISO 8601 in UTC, without milliseconds, like the contract examples. */
export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

export function isoOrNull(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : iso(ms);
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const data = typeof value === "string" ? encoder.encode(value) : value;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/** HMAC-SHA256 in lowercase hex, keyed with the whole secret text. */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The AES-GCM key for wallet secrets: WALLET_KEY (base64, 32 bytes) on
 * testnet; a fixed key derived from text in offline mode, where nothing has
 * value.
 */
async function walletKeyBytes(walletKeyBase64: string | undefined, offline: boolean): Promise<Uint8Array> {
  let raw: Uint8Array;
  if (walletKeyBase64) raw = fromBase64(walletKeyBase64);
  else if (offline) raw = await sha256Bytes("troqpay-sandbox-offline-wallet-key");
  else throw new Error("WALLET_KEY is not set");
  if (raw.length !== 32) throw new Error("WALLET_KEY must be 32 bytes in base64");
  return raw;
}

async function walletKey(walletKeyBase64: string | undefined, offline: boolean): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await walletKeyBytes(walletKeyBase64, offline), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * An IP address as a keyed hash (HMAC-SHA256), so a stored count cannot be
 * traced back to the address by hashing every IPv4 address. The HMAC key is
 * derived from WALLET_KEY with HKDF, apart from the key that encrypts wallets.
 */
export async function addressHash(walletKeyBase64: string | undefined, offline: boolean, address: string): Promise<string> {
  const base = await crypto.subtle.importKey("raw", await walletKeyBytes(walletKeyBase64, offline), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("troqpay-sandbox/address-hash") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(address))));
}

export async function encryptSecret(
  secret: string,
  walletKeyBase64: string | undefined,
  offline: boolean,
): Promise<string> {
  const key = await walletKey(walletKeyBase64, offline);
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(secret)),
  );
  return `${base64(iv)}.${base64(sealed)}`;
}

export async function decryptSecret(
  value: string,
  walletKeyBase64: string | undefined,
  offline: boolean,
): Promise<string> {
  const [iv, sealed] = value.split(".");
  if (!iv || !sealed) throw new Error("Malformed wallet secret");
  const key = await walletKey(walletKeyBase64, offline);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(iv) },
    key,
    fromBase64(sealed),
  );
  return new TextDecoder().decode(plain);
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  return JSON.parse(value) as T;
}
