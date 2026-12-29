/** Turns the unified patch text of `GET /api/runs/:id/diff` into `@pierre/diffs` file metadata. */
import { type FileDiffMetadata, parsePatchFiles } from "@pierre/diffs";

export type ParsedUnifiedDiff =
  | { status: "empty"; files: [] }
  | { status: "ok"; files: FileDiffMetadata[] }
  | { status: "fallback"; files: []; rawDiff: string };

export function parseUnifiedDiff(diff: string): ParsedUnifiedDiff {
  if (diff.trim() === "") return { status: "empty", files: [] };
  try {
    // Without `throwOnError` the parser only logs malformed hunks and returns partial files.
    const files = parsePatchFiles(diff, { throwOnError: true }).flatMap((patch) => patch.files);
    if (files.length > 0) return { status: "ok", files };
  } catch {
    // Unparseable patches are shown as raw text.
  }
  return { status: "fallback", files: [], rawDiff: diff };
}
