import * as Data from "effect/Data";

export type InspectionProgress = (fraction: number) => void;

/** What a file said about itself, and what will not work in it. */
export interface SourceInspection {
  readonly title: string | null;
  readonly author: string | null;
  readonly wordCount: number | null;
  readonly warnings: readonly string[];
}

/** A file that cannot be read as a book, with the reason the reader is shown. */
export class UnreadableSource extends Data.TaggedError("UnreadableSource")<{
  readonly message: string;
}> {}

/** Reader exceptions often contain the only clue to a failing file or browser asset. */
export function inspectionErrorDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return detail.trim().slice(0, 300);
}
