/**
 * Starts the sandbox of this repository in offline mode (simulated chain),
 * like `npm run sandbox:offline`, but on free ports and with its own local
 * database in a temporary folder. Simulated payments settle after 1 second
 * instead of 10, so the tests run quickly; nothing else changes.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const SANDBOX_DIR = fileURLToPath(new URL("../../sandbox/", import.meta.url));
// wrangler's own entry point: its bin script runs it in a child process that a signal would not reach.
const WRANGLER = join(SANDBOX_DIR, "node_modules", "wrangler", "wrangler-dist", "cli.js");
const READY_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;

export type OfflineSandbox = { url: string; stop: () => Promise<void> };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("No port"))));
    });
  });
}

async function waitUntilReady(url: string, exited: () => boolean, output: () => string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited()) throw new Error(`The offline sandbox stopped while starting:\n${output()}`);
    try {
      const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(2_000) });
      const body = (await response.json()) as { mode?: string };
      if (response.ok && body.mode === "offline") return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The offline sandbox did not start within ${READY_TIMEOUT_MS} ms:\n${output()}`);
}

export async function startOfflineSandbox(): Promise<OfflineSandbox> {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) throw new Error("The offline sandbox runs on wrangler, which needs Node.js 22 or later.");
  if (!existsSync(WRANGLER)) throw new Error("The sandbox dependencies are missing. Run npm run sandbox:deps.");

  const state = await mkdtemp(join(tmpdir(), "troqpay-sdk-e2e-"));
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true", NO_COLOR: "1" };
  try {
    await promisify(execFile)(
      process.execPath,
      [WRANGLER, "d1", "migrations", "apply", "DB", "--local", "--env", "offline", "--persist-to", state],
      { cwd: SANDBOX_DIR, env, maxBuffer: 10 * 1024 * 1024 },
    );
  } catch (error) {
    await rm(state, { recursive: true, force: true });
    throw new Error(`Could not prepare the offline sandbox database: ${(error as Error).message}`);
  }

  const [port, inspectorPort] = [await freePort(), await freePort()];
  const child = spawn(
    process.execPath,
    [
      "--no-warnings",
      WRANGLER,
      "dev",
      "--env",
      "offline",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      state,
      "--var",
      "SIMULATION_DELAY_SECONDS:1",
      "--show-interactive-dev-session=false",
      "--log-level",
      "warn",
    ],
    { cwd: SANDBOX_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-20_000);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const exited = () => child.exitCode !== null || child.signalCode !== null;

  const stop = async () => {
    if (!exited()) {
      const done = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS))]);
      if (!exited()) child.kill("SIGKILL");
    }
    await rm(state, { recursive: true, force: true });
  };

  const url = `http://127.0.0.1:${port}`;
  try {
    await waitUntilReady(url, exited, () => output);
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, stop };
}
