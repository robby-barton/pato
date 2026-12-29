/** Display helpers for API values; missing or unparseable input renders as `-`. */

function parseDate(value: string | null | undefined): Date | null {
  const date = new Date(value ?? "");
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Local time as `YYYY-MM-DD HH:mm:ss`. */
export function formatTimestamp(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Coarse age such as `5m ago`; future times (clock skew) read as `just now`. */
export function formatRelativeTime(value: string | null | undefined, now = Date.now()): string {
  const date = parseDate(value);
  if (!date) return "-";
  const seconds = Math.floor((now - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** `awaiting_approval` → `Awaiting Approval`. */
export function formatStatusLabel(status: string): string {
  return status
    .split("_")
    .map((word) => (word === "e2e" ? "E2E" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}
