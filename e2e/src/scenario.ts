import { it } from "vitest";
import { targetBaseUrl } from "./ports.ts";
import { makeApiSurface } from "./surfaces/api.ts";
import { makeNotesSurface } from "./surfaces/notes.ts";
import { makeAuthSurface } from "./surfaces/auth.ts";

const baseUrl = targetBaseUrl("wrangler");
const surfaces = {
  api: makeApiSurface(baseUrl),
  notes: makeNotesSurface(baseUrl),
  auth: makeAuthSurface(baseUrl),
};

interface ScenarioContext {
  readonly target: { readonly baseUrl: string };
  need<K extends keyof typeof surfaces>(surface: K): (typeof surfaces)[K];
  onCleanup(fn: () => unknown): void;
}

export function scenario(
  name: string,
  options: { readonly timeout?: number },
  body: (ctx: ScenarioContext) => Promise<void>,
): void {
  it(name, options, (testCtx) =>
    body({
      target: { baseUrl },
      need: (surface) => surfaces[surface],
      onCleanup: (fn) => testCtx.onTestFinished(async () => void (await fn())),
    }),
  );
}
