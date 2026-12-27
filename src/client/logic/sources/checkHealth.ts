import { sourceKindFor } from "../../../shared/types/sources.ts";
import type { SourceHealth } from "../../../shared/types/sourceHealth.ts";
import { inspectPdf } from "./pdf.ts";
import { inspectionErrorDetail } from "./inspectionError.ts";

export type InspectionProgress = (fraction: number) => void;

export interface SourceMetadata {
  title: string | null;
  author: string | null;
  wordCount: number | null;
  cover: string | null;
}

export interface SourceInspectionResult {
  health: SourceHealth;
  metadata: SourceMetadata;
}

export type SourceInspection =
  | { ok: true; health: SourceHealth; metadata: SourceMetadata }
  | { ok: false; message: string };

export async function inspectSource(
  file: File,
  onProgress?: InspectionProgress,
): Promise<SourceInspection> {
  const kind = sourceKindFor(file.type, file.name);
  if (!kind) {
    return { ok: false, message: "Unsupported file — choose an EPUB or PDF." };
  }
  try {
    const { health, metadata } =
      kind === "epub"
        ? await (await import("./epub.ts")).inspectEpub(file, onProgress)
        : await inspectPdf(file, onProgress);
    return { ok: true, health, metadata };
  } catch (error) {
    const detail = inspectionErrorDetail(error);
    return {
      ok: false,
      message: `Couldn't inspect “${file.name}”. ${detail || "The browser could not read or inspect this file."}`,
    };
  }
}
