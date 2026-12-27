import { it } from "vitest";
import { targetBaseUrl } from "./ports.ts";
import { makeApiSurface, type ApiSurface } from "./surfaces/api.ts";
import { makeNotesSurface, type NotesSurface } from "./surfaces/notes.ts";
import { makeAuthSurface, type AuthSurface } from "./surfaces/auth.ts";

interface SurfaceMap {
  api: ApiSurface;
  notes: NotesSurface;
  auth: AuthSurface;
}

interface ScenarioContext {
  readonly target: { readonly baseUrl: string };
  need<K extends keyof SurfaceMap>(surface: K): SurfaceMap[K];
  onCleanup(fn: () => unknown): void;
}

export function scenario(
  name: string,
  options: { readonly timeout?: number },
  body: (ctx: ScenarioContext) => Promise<void>,
): void {
  it(name, { timeout: options.timeout ?? 120_000 }, async (testCtx) => {
    const baseUrl = targetBaseUrl("wrangler");
    const surfaces: SurfaceMap = {
      api: makeApiSurface(baseUrl),
      notes: makeNotesSurface(baseUrl),
      auth: makeAuthSurface(baseUrl),
    };
    await body({
      target: { baseUrl },
      need: (surface) => surfaces[surface],
      onCleanup: (fn) => {
        testCtx.onTestFinished(async () => {
          await fn();
        });
      },
    });
  });
}
