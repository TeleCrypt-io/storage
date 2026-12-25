import { formatDiagnosticError } from "@telecrypt-io/storage/core";

/**
 * The SDK owns its user-facing StorageError messages, including whether a mutation may
 * have completed. Other failures retain their error message, name, and cause details after
 * credential redaction and control-character escaping, omitting raw JS stack traces from
 * user-facing banners.
 */
export function formatOperationError(err: unknown): string {
  const detail = formatDiagnosticError(err, { includeStack: false });
  return detail === "undefined" || detail === "null" || detail === "" ? "Operation failed" : detail;
}
