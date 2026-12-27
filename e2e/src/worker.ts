import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shouldBoot, targetBaseUrl, targetPort } from "./ports.ts";

// Boots the product exactly as a user meets it: the production client bundle
// served by the worker under `wrangler dev` on the e2e-only config
// (wrangler.e2e.jsonc — isolated SQLite exports, never deployed), against a
// throwaway persist dir so every run starts from clean state. Set
// E2E_<TARGET>_URL to attach to an already-running instance instead.

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LOG_DIR = fileURLToPath(new URL("../runs/.wrangler/", import.meta.url));
const BOOT_TIMEOUT_MS = 90_000;
const ATTACH_TIMEOUT_MS = 10_000;

export interface RunningWorker {
  readonly baseUrl: string;
  stop(): void;
}

export async function startWorker(target: string): Promise<RunningWorker> {
  const baseUrl = targetBaseUrl(target);
  if (!shouldBoot(target)) {
    await waitForReady(baseUrl, ATTACH_TIMEOUT_MS);
    return { baseUrl, stop: () => {} };
  }

  const port = targetPort(target);
  if (await isListening(port)) {
    throw new Error(`port ${port} is already in use, so a fresh ${target} worker cannot start`);
  }
  buildClient();
  const persistDir = mkdtempSync(join(tmpdir(), `bookclub-e2e-${target}-`));
  mkdirSync(LOG_DIR, { recursive: true });
  const logPath = join(LOG_DIR, `${target}.log`);
  const log = createWriteStream(logPath);
  const child = spawn(
    "bunx",
    [
      "wrangler",
      "dev",
      "--config",
      "wrangler.e2e.jsonc",
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--persist-to",
      persistDir,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const stop = () => {
    process.off("exit", stop);
    kill(child);
    rmSync(persistDir, { recursive: true, force: true });
  };
  // The worker leads its own process group, so nothing else ends it with this process.
  process.on("exit", stop);

  try {
    await waitForReady(baseUrl, BOOT_TIMEOUT_MS, child);
  } catch (error) {
    stop();
    throw new Error(`${String(error)}\nSee ${logPath} for wrangler output.`, { cause: error });
  }
  return { baseUrl, stop };
}

// The worker serves dist/client, so the bundle must match the checkout under test.
function buildClient(): void {
  const build = spawnSync("bunx", ["vite", "build", "--logLevel", "error"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (build.status !== 0) throw new Error("vite build failed; the e2e worker has nothing to serve");
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "localhost" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitForReady(
  baseUrl: string,
  timeoutMs: number,
  child?: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await responds(baseUrl);
    if (child && hasExited(child)) {
      throw new Error(`wrangler dev exited with ${child.signalCode ?? `code ${child.exitCode}`}`);
    }
    if (ready) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
  }
  throw new Error(`wrangler dev at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

// Any HTTP response (even 401 from /auth/me) means the worker is serving.
async function responds(baseUrl: string): Promise<boolean> {
  try {
    await fetch(`${baseUrl}/auth/me`, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function kill(child: ChildProcess): void {
  // Once the child is gone its pid may belong to another process.
  if (child.pid === undefined || hasExited(child)) return;
  try {
    // Kill the whole process group (wrangler spawns workerd children).
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}
