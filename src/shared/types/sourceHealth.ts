export interface SourceCapabilities {
  selectableText: boolean;
  textAnchors: boolean;
  rectAnchors: boolean;
  pageNavigation: boolean;
}

export type SourceWarningCode =
  | "low_text_coverage"
  | "large_file"
  | "mixed_page_support"
  | "unusual_text_encoding";

export type SourceErrorCode =
  | "unsupported_type"
  | "parse_failed"
  | "encrypted"
  | "no_text_layer"
  | "anchor_capture_failed";

export interface SourceHealthIssue {
  code: SourceWarningCode | SourceErrorCode;
  message: string;
}

export type SourceHealth =
  | { status: "ok"; capabilities: SourceCapabilities }
  | { status: "warn"; capabilities: SourceCapabilities; warnings: SourceHealthIssue[] }
  | { status: "error"; errors: SourceHealthIssue[] };

export function healthOk(capabilities: SourceCapabilities): SourceHealth {
  return { status: "ok", capabilities };
}

export function healthWarn(
  capabilities: SourceCapabilities,
  warnings: SourceHealthIssue[],
): SourceHealth {
  return { status: "warn", capabilities, warnings };
}

export function healthError(errors: SourceHealthIssue[]): SourceHealth {
  return { status: "error", errors };
}
