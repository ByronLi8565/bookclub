// The entrypoint loads nothing but this, because Foldkit, Effect and the renderers
// use newer standards than the PWA's Safari floor has while they evaluate.
import "./browserCompatibility.ts";

// The newest standard the bundle calls: a browser with it needs no polyfills.
if (!("getOrInsertComputed" in Map.prototype)) await import("core-js/stable");
await import("./foldkit/entry.ts");
