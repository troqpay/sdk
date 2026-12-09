// CPU estimate of the clock's heavy paths, in Node (same V8 engine as
// Workers). It bundles the real batch builder with esbuild and times
// building and signing transactions, creating wallets, decrypting wallet
// keys and signing a webhook. The real measurement comes from the Cloudflare
// dashboard after deploy.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, "../.bench");
mkdirSync(outDir, { recursive: true });
await build({
  entryPoints: { batch: resolve(here, "../src/chain/batch.ts"), keys: resolve(here, "../src/chain/keys.ts"), util: resolve(here, "../src/lib/util.ts") },
  bundle: true,
  format: "esm",
  platform: "node",
  // Dependencies load from node_modules as they are: the same library code Workers runs.
  packages: "external",
  outdir: outDir,
  logLevel: "error",
});
const { buildBatchTransaction, warmUpSigning } = await import(pathToFileURL(resolve(outDir, "batch.js")).href);
const { testUsdc, newWalletKeypair } = await import(pathToFileURL(resolve(outDir, "keys.js")).href);
const { encryptSecret, decryptSecret, hmacSha256Hex } = await import(pathToFileURL(resolve(outDir, "util.js")).href);
const { Keypair } = await import("@stellar/stellar-base");

function time(label, runs, fn) {
  for (let index = 0; index < Math.min(20, runs); index += 1) fn();
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return report(label, samples);
}

async function timeAsync(label, runs, fn) {
  for (let index = 0; index < Math.min(20, runs); index += 1) await fn();
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return report(label, samples);
}

const rows = [];
function report(label, samples) {
  samples.sort((a, b) => a - b);
  const at = (q) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];
  const row = { path: label, medianMs: at(0.5).toFixed(2), p95Ms: at(0.95).toFixed(2) };
  rows.push(row);
  return row;
}

const issuer = Keypair.random();
const asset = testUsdc(issuer.publicKey());
const wallets = Array.from({ length: 19 }, () => Keypair.random());
const walletKeys = new Map(wallets.map((wallet) => [wallet.publicKey(), wallet]));

function batch(ops) {
  return buildBatchTransaction({ issuer, sequence: "123456789", asset, ops, walletKeys });
}

// A fresh isolate: the warm-up runs at module load (startup, not request
// CPU), then the first real batch.
{
  let start = performance.now();
  warmUpSigning();
  report("startup: warm-up at module load", [performance.now() - start]);
  start = performance.now();
  batch(wallets.slice(0, 4).map((wallet) => ({ kind: "burn", wallet: wallet.publicKey(), amount: "10" })));
  report("first batch after warm-up, 4 wallets sign", [performance.now() - start]);
}
time("new wallet keypair", 300, () => newWalletKeypair());
time("1 mint (issuer signs)", 300, () => batch([{ kind: "mint", wallet: wallets[0].publicKey(), amount: "89.55" }]));
time("1 burn (issuer + 1 wallet sign)", 300, () => batch([{ kind: "burn", wallet: wallets[0].publicKey(), amount: "89.55" }]));
for (const signers of [2, 4, 8, 12, 19]) {
  time(`${signers} burns (issuer + ${signers} wallets sign)`, 150, () =>
    batch(wallets.slice(0, signers).map((wallet) => ({ kind: "burn", wallet: wallet.publicKey(), amount: "10" }))),
  );
}
time("100 mints (issuer signs)", 100, () =>
  batch(Array.from({ length: 100 }, (_, index) => ({ kind: "mint", wallet: wallets[index % 19].publicKey(), amount: "1" }))),
);
for (const count of [4, 19]) {
  time(`create ${count} wallets (issuer + ${count} sign)`, 100, () =>
    batch(wallets.slice(0, count).map((wallet) => ({ kind: "create_wallet", wallet: wallet.publicKey() }))),
  );
}
// After a testnet reset: each wallet is created again with its USDC, and the issuer's home domain is set.
for (const count of [4, 19]) {
  time(`restore ${count} wallets with USDC (issuer + ${count} sign)`, 100, () =>
    buildBatchTransaction({
      issuer,
      sequence: "123456789",
      asset,
      walletKeys,
      homeDomain: "sandbox.troqpay.com",
      ops: wallets.slice(0, count).flatMap((wallet) => [
        { kind: "create_wallet", wallet: wallet.publicKey() },
        { kind: "mint", wallet: wallet.publicKey(), amount: "63.55" },
      ]),
    }),
  );
}
time("wallet keypair from its secret", 300, () => Keypair.fromSecret(wallets[0].secret()));
const sealed = await encryptSecret(wallets[0].secret(), Buffer.from(new Uint8Array(32).fill(7)).toString("base64"), false);
await timeAsync("decrypt 1 wallet key (AES-GCM)", 300, () => decryptSecret(sealed, Buffer.from(new Uint8Array(32).fill(7)).toString("base64"), false));
const body = JSON.stringify({ id: "evt_1", type: "deposit.completed", data: { deposit: { id: "dep_1", amount: "500.00" } } });
await timeAsync("sign 1 webhook (HMAC-SHA256)", 300, () => hmacSha256Hex(`whsec_${"a".repeat(48)}`, `1796817610.${body}`));

rmSync(outDir, { recursive: true, force: true });
console.log(`Node ${process.version}, ${process.arch}. CPU per path (wall time of synchronous work):`);
console.table(rows);
