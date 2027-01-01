import * as Effect from "effect/Effect";
import { sourceKindFor } from "../../../shared/types/sources.ts";
import { inspectionErrorDetail, UnreadableSource, type InspectionProgress } from "./inspection.ts";
import { inspectPdf } from "./pdf.ts";

export const inspectSource = Effect.fn("inspectSource")(function* (
  file: File,
  onProgress?: InspectionProgress,
) {
  const kind = sourceKindFor(file.type, file.name);
  if (!kind) {
    return yield* new UnreadableSource({ message: "Unsupported file — choose an EPUB or PDF." });
  }
  return yield* Effect.tryPromise({
    try: async () =>
      kind === "epub"
        ? (await import("./epub.ts")).inspectEpub(file, onProgress)
        : inspectPdf(file, onProgress),
    catch: (cause) =>
      cause instanceof UnreadableSource
        ? cause
        : new UnreadableSource({
            message: `Couldn't inspect “${file.name}”. ${inspectionErrorDetail(cause) || "The browser could not read or inspect this file."}`,
          }),
  });
});
