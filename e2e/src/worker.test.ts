import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startWorker } from "./worker.ts";

const SERVE = `exec node -e 'require("node:http").createServer((_, res) => res.end()).listen(process.env.E2E_STUB_PORT, "127.0.0.1")'`;

let bin: string;
let server: Server;
let port: number;

const listen = (on: number) =>
  new Promise<void>((resolve) => {
    server.listen(on, "127.0.0.1", resolve);
  });
const close = () =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

/** Stands in for `bunx`: the client build succeeds, and `wrangler dev` runs `script`. */
function stubWrangler(script: string): void {
  writeFileSync(join(bin, "bunx"), `#!/bin/sh\n[ "$1" = wrangler ] || exit 0\n${script}\n`, {
    mode: 0o755,
  });
}

beforeEach(async () => {
  bin = mkdtempSync(join(tmpdir(), "bookclub-e2e-bin-"));
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  server = createServer((_, response) => response.end());
  await listen(0);
  // SAFETY: a server listening on a TCP port has an AddressInfo address.
  port = (server.address() as AddressInfo).port;
  vi.stubEnv("E2E_STUB_PORT", String(port));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (server.listening) await close();
  rmSync(bin, { recursive: true, force: true });
});

it("refuses a port that another process already serves", async () => {
  stubWrangler("exec sleep 30");
  await expect(startWorker("stub")).rejects.toThrow(`port ${port} is already in use`);
});

it("fails as soon as wrangler exits instead of waiting out the boot", async () => {
  await close();
  stubWrangler("exit 3");
  await expect(startWorker("stub")).rejects.toThrow("exited with code 3");
});

it("serves until it is stopped", async () => {
  await close();
  stubWrangler(SERVE);
  const worker = await startWorker("stub");
  expect((await fetch(worker.baseUrl)).status).toBe(200);
  worker.stop();
  await expect.poll(() => fetch(worker.baseUrl).catch(() => "stopped")).toBe("stopped");
});

it("reports the wait it actually allowed when attaching", async () => {
  vi.useFakeTimers();
  vi.stubEnv("E2E_STUB_URL", "http://stub.invalid");
  vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
  const failure = expect(startWorker("stub")).rejects.toThrow("within 10000ms");
  await vi.advanceTimersByTimeAsync(11_000);
  await failure;
});
