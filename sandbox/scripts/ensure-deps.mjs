// Installs the sandbox's dependencies when they are missing or older than its
// lockfile, so the root `npm run lint` and `npm test` (and CI, which only runs
// `npm ci` at the root) also check the sandbox.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = createHash("sha256").update(readFileSync(resolve(root, "package-lock.json"))).digest("hex");
const marker = resolve(root, "node_modules/.deps-hash");

if (existsSync(marker) && readFileSync(marker, "utf8") === hash) process.exit(0);
execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund"], {
  cwd: root,
  stdio: "inherit",
});
writeFileSync(marker, hash);
