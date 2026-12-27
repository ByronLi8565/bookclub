import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, type TestContext } from "vitest";
import type { Capability, Target } from "./target.ts";
import { resolveTarget } from "./targets/registry.ts";
import { makeApiSurface, type ApiSurface } from "./surfaces/api.ts";
import { makeNotesSurface, type NotesSurface } from "./surfaces/notes.ts";
import { makeAuthSurface, type AuthSurface } from "./surfaces/auth.ts";

export const RUNS_DIR = fileURLToPath(new URL("../runs/", import.meta.url));

interface SurfaceMap {
  api: ApiSurface;
  notes: NotesSurface;
  auth: AuthSurface;
}

export interface ScenarioContext {
  readonly target: Target;
  readonly runDir: string;
  need<K extends Capability>(capability: K): SurfaceMap[K];
  onCleanup(fn: () => unknown | Promise<unknown>): void;
}

export interface ScenarioOptions {
  readonly timeout?: number;
  readonly skip?: string;
}

class SkipSignal extends Error {
  constructor(readonly capability: Capability) {
    super(`needs ${capability}`);
  }
}

export const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 80);

function makeContext(target: Target, runDir: string, testCtx: TestContext): ScenarioContext {
  const cache = new Map<Capability, unknown>();
  const build = {
    api: () => makeApiSurface(target.baseUrl),
    notes: () => makeNotesSurface(target.baseUrl),
    auth: () => makeAuthSurface(target.baseUrl),
  } satisfies { [K in Capability]: () => SurfaceMap[K] };
  return {
    target,
    runDir,
    need(capability) {
      if (!target.capabilities.has(capability)) throw new SkipSignal(capability);
      if (!cache.has(capability)) cache.set(capability, build[capability]());
      // SAFETY: the preceding cache presence check establishes this capability's surface.
      return cache.get(capability) as SurfaceMap[typeof capability];
    },
    onCleanup(fn) {
      testCtx.onTestFinished(async () => {
        await fn();
      });
    },
  };
}

function writeResult(dir: string, data: Record<string, unknown>): void {
  writeFileSync(join(dir, "result.json"), JSON.stringify(data, null, 1));
}

export function scenario(
  name: string,
  options: ScenarioOptions,
  body: (ctx: ScenarioContext) => Promise<void>,
): void {
  if (options.skip) {
    it.skip(name, () => {});
    return;
  }

  it(name, { timeout: options.timeout ?? 120_000 }, async (testCtx: TestContext) => {
    const target = resolveTarget();
    const dir = join(RUNS_DIR, target.name, slugify(name));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    const ctx = makeContext(target, dir, testCtx);
    const startedAt = Date.now();

    try {
      await body(ctx);
    } catch (error) {
      if (error instanceof SkipSignal) {
        writeFileSync(
          join(dir, "skipped.json"),
          JSON.stringify(
            { scenario: name, target: target.name, missing: error.capability },
            null,
            1,
          ),
        );
        return testCtx.skip(`needs ${error.capability} — not on ${target.name}`);
      }
      writeResult(dir, {
        scenario: name,
        target: target.name,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    writeResult(dir, {
      scenario: name,
      target: target.name,
      ok: true,
      durationMs: Date.now() - startedAt,
    });
  });
}
