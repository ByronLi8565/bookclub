import { healthError, type SourceErrorCode } from "../../../shared/types/sourceHealth.ts";
import type { SourceInspectionResult, SourceMetadata } from "./checkHealth.ts";

const EMPTY_METADATA: SourceMetadata = { title: null, author: null, wordCount: null, cover: null };

/** Reader exceptions often contain the only clue to a failing file or browser asset. */
export function inspectionErrorDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return detail.trim().slice(0, 300);
}

/** A file the reader cannot use, with whatever it did say about itself. */
export const unreadable = (
  code: SourceErrorCode,
  message: string,
  metadata = EMPTY_METADATA,
): SourceInspectionResult => ({ health: healthError([{ code, message }]), metadata });
