/**
 * Formats an ISO-8601 timestamp for human-readable display in a local (or explicit) time zone.
 *
 * Output shape: `YYYY-MM-DD HH:mm:ss TZ` (e.g. `2026-12-28 13:23:09 EST`).
 *
 * - When `timeZone` is omitted, the system's local time zone is used.
 * - Empty or unparseable input is returned unchanged instead of throwing.
 * - The time zone name never contains runs of whitespace, so the result is safe
 *   for column-based splitting on `\s{2,}`.
 *
 * Stored timestamps (state.json, `--json` output) remain UTC ISO-8601; this helper
 * is for display only.
 */
export function formatLocalTimestamp(iso: string, timeZone?: string): string {
  if (iso.trim().length === 0) {
    return iso;
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
    timeZoneName: "short",
  });

  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    parts[part.type] = part.value;
  }

  const year = parts.year ?? "";
  const month = parts.month ?? "";
  const day = parts.day ?? "";
  // Some engines render midnight as "24" under hour12:false; normalize to "00".
  const hour = parts.hour === "24" ? "00" : (parts.hour ?? "");
  const minute = parts.minute ?? "";
  const second = parts.second ?? "";
  const tz = (parts.timeZoneName ?? "").replace(/\s+/g, " ").trim();

  return `${year}-${month}-${day} ${hour}:${minute}:${second}${tz ? ` ${tz}` : ""}`;
}
