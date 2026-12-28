import { describe, expect, test } from "bun:test";
import { formatLocalTimestamp } from "../src/engine/time.ts";

const SAMPLE_UTC = "2026-12-28T18:23:09.000Z";

describe("formatLocalTimestamp", () => {
  test("renders UTC ISO input in UTC", () => {
    expect(formatLocalTimestamp(SAMPLE_UTC, "UTC")).toBe("2026-12-28 18:23:09 UTC");
  });

  test("renders UTC ISO input in America/New_York (standard time, EST)", () => {
    expect(formatLocalTimestamp(SAMPLE_UTC, "America/New_York")).toBe(
      "2026-12-28 13:23:09 EST",
    );
  });

  test("renders daylight-saving time in America/New_York (EDT)", () => {
    expect(formatLocalTimestamp("2026-07-04T16:00:00.000Z", "America/New_York")).toBe(
      "2026-07-04 12:00:00 EDT",
    );
  });

  test("renders America/Los_Angeles standard (PST) and daylight (PDT) time", () => {
    expect(formatLocalTimestamp(SAMPLE_UTC, "America/Los_Angeles")).toBe(
      "2026-12-28 10:23:09 PST",
    );
    expect(formatLocalTimestamp("2026-07-04T16:00:00.000Z", "America/Los_Angeles")).toBe(
      "2026-07-04 09:00:00 PDT",
    );
  });

  test("renders Asia/Tokyo (no DST)", () => {
    expect(formatLocalTimestamp(SAMPLE_UTC, "Asia/Tokyo")).toBe(
      "2026-12-29 03:23:09 GMT+9",
    );
  });

  test("renders midnight as 00:00:00 (not 24:00:00)", () => {
    expect(formatLocalTimestamp("2026-12-28T00:00:00.000Z", "UTC")).toBe(
      "2026-12-28 00:00:00 UTC",
    );
    expect(formatLocalTimestamp("2026-12-28T05:00:00.000Z", "America/New_York")).toBe(
      "2026-12-28 00:00:00 EST",
    );
  });

  test("uses the system local time zone when timeZone is omitted", () => {
    const date = new Date(SAMPLE_UTC);
    const expectedParts = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      hourCycle: "h23",
      timeZoneName: "short",
    }).formatToParts(date);
    const get = (type: string) =>
      expectedParts.find((p) => p.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    const expected = `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}:${get("second")} ${get("timeZoneName")}`;

    expect(formatLocalTimestamp(SAMPLE_UTC)).toBe(expected);
    expect(formatLocalTimestamp(SAMPLE_UTC, undefined)).toBe(expected);
  });

  test("returns empty and whitespace-only input unchanged", () => {
    expect(formatLocalTimestamp("")).toBe("");
    expect(formatLocalTimestamp("   ")).toBe("   ");
  });

  test("returns unparseable input unchanged without throwing", () => {
    for (const bad of ["not-a-date", "2026-13-45T99:99:99Z", "abc123"]) {
      expect(() => formatLocalTimestamp(bad, "UTC")).not.toThrow();
      expect(formatLocalTimestamp(bad, "UTC")).toBe(bad);
      expect(formatLocalTimestamp(bad)).toBe(bad);
    }
  });

  test("output never contains two or more consecutive spaces", () => {
    const inputs = [
      SAMPLE_UTC,
      "2026-07-04T16:00:00.000Z",
      "2026-12-28T00:00:00.000Z",
      "1970-01-01T00:00:00.000Z",
    ];
    const zones = [
      undefined,
      "UTC",
      "America/New_York",
      "America/Los_Angeles",
      "Asia/Tokyo",
    ];
    for (const iso of inputs) {
      for (const zone of zones) {
        expect(formatLocalTimestamp(iso, zone)).not.toMatch(/ {2,}/);
        expect(formatLocalTimestamp(iso, zone)).not.toMatch(/\s{2,}/);
      }
    }
  });
});
