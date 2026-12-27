/**
 * The registry's Durable Object name, apart from `GroupRegistry.ts` because the
 * HTTP layer reads it and that module's `agents` runtime does not load outside a Worker.
 */
export const REGISTRY_ID = "global";
