import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  computeRunHash,
  formatShortIds,
  MIN_PREFIX_LENGTH,
  MIN_SHORT_ID_LENGTH,
  type RunIdCandidateInfo,
  RunIdError,
  resolveRunId,
} from "../src/engine/run-id.ts";

/** Pads a hash prefix to a full 64-char lowercase hex string. */
function fakeHash(prefix: string): string {
  return prefix.padEnd(64, "0");
}

function expectRunIdError(fn: () => unknown, code: RunIdError["code"]): RunIdError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RunIdError);
    expect((error as RunIdError).code).toBe(code);
    return error as RunIdError;
  }
  throw new Error(`expected RunIdError with code ${code}`);
}

describe("computeRunHash", () => {
  test("returns the full 64-char lowercase SHA-256 hex digest", () => {
    const hash = computeRunHash("run-abc");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash("sha256").update("run-abc").digest("hex"));
  });

  test("matches known SHA-256 test vectors", () => {
    expect(computeRunHash("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(computeRunHash("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("is deterministic across calls", () => {
    expect(computeRunHash("same-run")).toBe(computeRunHash("same-run"));
    expect(computeRunHash("run-1")).not.toBe(computeRunHash("run-2"));
  });
});

describe("formatShortIds", () => {
  test("defaults to 7-char lowercase hex prefixes of sha256(run_id)", () => {
    const runIds = ["run-alpha", "run-beta", "run-gamma"];
    const shortIds = formatShortIds(runIds);

    expect(MIN_SHORT_ID_LENGTH).toBe(7);
    expect(shortIds.size).toBe(3);
    for (const runId of runIds) {
      const short = shortIds.get(runId);
      expect(short).toBeDefined();
      expect(short).toMatch(/^[0-9a-f]{7}$/);
      expect(computeRunHash(runId).startsWith(short ?? "")).toBe(true);
    }
  });

  test("is deterministic and ignores input order", () => {
    const a = formatShortIds(["run-1", "run-2", "run-3"]);
    const b = formatShortIds(["run-3", "run-1", "run-2"]);
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
  });

  test("deduplicates repeated run IDs", () => {
    const shortIds = formatShortIds(["run-1", "run-1", "run-2"]);
    expect(shortIds.size).toBe(2);
  });

  test("returns an empty map for no run IDs", () => {
    expect(formatShortIds([]).size).toBe(0);
  });

  test("keeps non-colliding runs at 7 chars while extending colliding runs", () => {
    const hashes = new Map([
      ["run-a", fakeHash("abcdef12")],
      ["run-b", fakeHash("abcdef13")],
      ["run-c", fakeHash("fedcba98")],
    ]);
    const shortIds = formatShortIds([...hashes.keys()], 7, hashes);

    // run-a and run-b share "abcdef1" (7 chars) and diverge at char 8.
    expect(shortIds.get("run-a")).toBe("abcdef12");
    expect(shortIds.get("run-b")).toBe("abcdef13");
    // run-c has no collision, so it stays at the 7-char minimum.
    expect(shortIds.get("run-c")).toBe("fedcba9");
  });

  test("extends colliding runs to 9 chars when they share 8 chars", () => {
    const hashes = new Map([
      ["run-a", fakeHash("abcdef120")],
      ["run-b", fakeHash("abcdef121")],
      ["run-c", fakeHash("abcdef1")],
    ]);
    const shortIds = formatShortIds([...hashes.keys()], 7, hashes);

    expect(shortIds.get("run-a")).toBe("abcdef120");
    expect(shortIds.get("run-b")).toBe("abcdef121");
    // run-c shares 7 and 8 chars ("abcdef1", "abcdef10") only with run-a/run-b's
    // prefixes up to "abcdef12"; "abcdef10" is unique, so it extends to 8.
    expect(shortIds.get("run-c")).toBe("abcdef10");
  });

  test("extends to 8 chars for a 7-char collision among three runs", () => {
    const hashes = new Map([
      ["run-a", fakeHash("1234567a")],
      ["run-b", fakeHash("1234567b")],
      ["run-c", fakeHash("1234567c")],
      ["run-d", fakeHash("9999999d")],
    ]);
    const shortIds = formatShortIds([...hashes.keys()], 7, hashes);

    expect(shortIds.get("run-a")).toBe("1234567a");
    expect(shortIds.get("run-b")).toBe("1234567b");
    expect(shortIds.get("run-c")).toBe("1234567c");
    expect(shortIds.get("run-d")).toBe("9999999");
  });

  test("respects a custom minLength", () => {
    const hashes = new Map([
      ["run-a", fakeHash("abcd1")],
      ["run-b", fakeHash("abcd2")],
      ["run-c", fakeHash("ef0123")],
    ]);
    const shortIds = formatShortIds([...hashes.keys()], 4, hashes);

    expect(shortIds.get("run-a")).toBe("abcd1");
    expect(shortIds.get("run-b")).toBe("abcd2");
    expect(shortIds.get("run-c")).toBe("ef01");
  });

  test("custom minLength with default hashes keeps non-colliding runs at that length", () => {
    const runIds = ["run-1", "run-2"];
    const shortIds = formatShortIds(runIds, 12);
    for (const runId of runIds) {
      expect(shortIds.get(runId)).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  test("clamps minLength to at least 1", () => {
    const hashes = new Map([["run-a", fakeHash("ab")]]);
    expect(formatShortIds(["run-a"], 0, hashes).get("run-a")).toBe("a");
    expect(formatShortIds(["run-a"], -5, hashes).get("run-a")).toBe("a");
  });

  test("uses a hash function when supplied", () => {
    const shortIds = formatShortIds(["x", "y"], 3, (runId) =>
      runId === "x" ? fakeHash("aaa111") : fakeHash("bbb222"),
    );
    expect(shortIds.get("x")).toBe("aaa");
    expect(shortIds.get("y")).toBe("bbb");
  });

  test("never exceeds the full 64-char hash even when fully colliding", () => {
    const sameHash = fakeHash("abc");
    const hashes = new Map([
      ["run-a", sameHash],
      ["run-b", sameHash],
    ]);
    const shortIds = formatShortIds(["run-a", "run-b"], 7, hashes);
    expect(shortIds.get("run-a")).toBe(sameHash);
    expect(shortIds.get("run-b")).toBe(sameHash);
  });
});

describe("resolveRunId", () => {
  const runIds = ["20261228-run-one", "20261228-run-two", "20261228-run-three"];

  test("exact full run_id match wins", () => {
    expect(resolveRunId("20261228-run-one", runIds)).toBe("20261228-run-one");
  });

  test("exact match is returned even when it is shorter than the prefix minimum", () => {
    expect(resolveRunId("ab", ["ab", "cdef12"])).toBe("ab");
  });

  test("exact match is returned for a non-hex run_id", () => {
    expect(resolveRunId("my_run", ["my_run"])).toBe("my_run");
  });

  test("resolves a 7-char short hash to its run_id", () => {
    const target = runIds[1] ?? "";
    const short = formatShortIds(runIds).get(target) ?? "";
    expect(short).toMatch(/^[0-9a-f]{7}$/);
    expect(resolveRunId(short, runIds)).toBe(target);
  });

  test("resolves a 4-char unambiguous prefix", () => {
    const target = runIds[0] ?? "";
    const prefix = computeRunHash(target).slice(0, MIN_PREFIX_LENGTH);
    expect(resolveRunId(prefix, runIds)).toBe(target);
  });

  test("hex prefix matching is case-insensitive", () => {
    const target = runIds[2] ?? "";
    const prefix = computeRunHash(target).slice(0, 8);
    expect(resolveRunId(prefix.toUpperCase(), runIds)).toBe(target);
    const mixed = prefix
      .split("")
      .map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c))
      .join("");
    expect(resolveRunId(mixed, runIds)).toBe(target);
  });

  test("deduplicates runIds before matching", () => {
    const target = runIds[0] ?? "";
    expect(resolveRunId(target, [...runIds, target])).toBe(target);
    const prefix = computeRunHash(target).slice(0, 7);
    expect(resolveRunId(prefix, [target, target])).toBe(target);
  });

  test("resolves against a custom hash map", () => {
    const hashes = new Map([
      ["run-a", fakeHash("abcd1234")],
      ["run-b", fakeHash("ef567890")],
    ]);
    expect(resolveRunId("ABCD", ["run-a", "run-b"], { hashLookup: hashes })).toBe("run-a");
  });

  test("rejects hex prefixes shorter than 4 chars with PREFIX_TOO_SHORT", () => {
    for (const input of ["a", "ab", "abc"]) {
      const error = expectRunIdError(() => resolveRunId(input, runIds), "PREFIX_TOO_SHORT");
      expect(error.message).toContain("at least 4 hex characters");
    }
  });

  test("honors a custom minPrefixLength", () => {
    const target = runIds[0] ?? "";
    const prefix = computeRunHash(target).slice(0, 3);
    expectRunIdError(
      () => resolveRunId(prefix, runIds, { minPrefixLength: 5 }),
      "PREFIX_TOO_SHORT",
    );
    expect(resolveRunId(prefix, runIds, { minPrefixLength: 3 })).toBe(target);
  });

  test("throws NOT_FOUND when no run matches", () => {
    const error = expectRunIdError(() => resolveRunId("ffffffff", runIds), "NOT_FOUND");
    expect(error.message).toBe('Run "ffffffff" not found');
  });

  test("throws NOT_FOUND for non-hex input", () => {
    const error = expectRunIdError(() => resolveRunId("not-a-run", runIds), "NOT_FOUND");
    expect(error.message).toBe('Run "not-a-run" not found');
  });

  test("throws NOT_FOUND for empty input and for hex input longer than 64 chars", () => {
    expectRunIdError(() => resolveRunId("", runIds), "NOT_FOUND");
    expectRunIdError(() => resolveRunId("a".repeat(65), runIds), "NOT_FOUND");
  });

  test("throws NOT_FOUND when runIds is empty", () => {
    expectRunIdError(() => resolveRunId("abcdef12", []), "NOT_FOUND");
  });

  describe("ambiguity", () => {
    // run-a and run-b share the first 7 chars ("abcdef1") and diverge at char 8,
    // so their displayed short IDs must extend to 8 chars ("abcdef12" / "abcdef13").
    const ambiguousHashes = new Map([
      ["run-a", fakeHash("abcdef12")],
      ["run-b", fakeHash("abcdef13")],
      ["run-c", fakeHash("beef0000")],
    ]);

    /** Returns the table row whose short ID column starts with `shortId`. */
    function rowFor(message: string, shortId: string): string {
      const row = message.split("\n").find((line) => line.startsWith(`  ${shortId}  `));
      expect(row).toBeDefined();
      return row ?? "";
    }
    const candidates = new Map<string, RunIdCandidateInfo>([
      ["run-a", { run_id: "run-a", status: "merged", started_at: "2026-12-28T18:23:09.000Z" }],
      ["run-b", { run_id: "run-b", status: "running", started_at: "2026-07-04T16:00:00.000Z" }],
    ]);

    test("throws AMBIGUOUS with matches when 2+ runs share a prefix", () => {
      const error = expectRunIdError(
        () => resolveRunId("abcd", ["run-a", "run-b", "run-c"], { hashLookup: ambiguousHashes }),
        "AMBIGUOUS",
      );
      expect(error.matches).toEqual(["run-a", "run-b"]);
    });

    test("message lists extended unique short hashes, status, local time, and full run_id", () => {
      const error = expectRunIdError(
        () =>
          resolveRunId("abcd", ["run-a", "run-b", "run-c"], {
            hashLookup: ambiguousHashes,
            candidates,
            timeZone: "America/New_York",
          }),
        "AMBIGUOUS",
      );
      const message = error.message;

      expect(message).toContain('"abcd"');
      expect(message).not.toContain("beef000");

      // Both collide through 7 chars, so the displayed short IDs extend to 8 chars.
      const rowA = rowFor(message, "abcdef12");
      const rowB = rowFor(message, "abcdef13");

      // run-a: merged, 18:23:09 UTC is 13:23:09 EST.
      expect(rowA).toContain("merged");
      expect(rowA).toContain("2026-12-28 13:23:09 EST");
      expect(rowA).toContain("run-a");
      expect(rowA.endsWith("  run-a")).toBe(true);

      // run-b: running, 16:00 UTC on July 4 is 12:00 EDT.
      expect(rowB).toContain("running");
      expect(rowB).toContain("2026-07-04 12:00:00 EDT");
      expect(rowB).toContain("run-b");
      expect(rowB.endsWith("  run-b")).toBe(true);
    });

    test("uses the system local time zone when timeZone is omitted", () => {
      const error = expectRunIdError(
        () =>
          resolveRunId("abcd", ["run-a", "run-b"], {
            hashLookup: ambiguousHashes,
            candidates,
          }),
        "AMBIGUOUS",
      );
      // Expected local rendering is derived from the Date getters (system local zone),
      // independent of formatLocalTimestamp, so this passes under any TZ.
      const started = new Date("2026-12-28T18:23:09.000Z");
      const pad = (n: number) => String(n).padStart(2, "0");
      const localDate = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())}`;
      const localTime = `${pad(started.getHours())}:${pad(started.getMinutes())}:${pad(started.getSeconds())}`;
      const row = rowFor(error.message, "abcdef12");
      expect(row).toContain(`${localDate} ${localTime}`);
      expect(row).toContain("run-a");
    });

    test("respects minShortLength for displayed short IDs", () => {
      const error = expectRunIdError(
        () =>
          resolveRunId("abcd", ["run-a", "run-b"], {
            hashLookup: new Map([
              ["run-a", fakeHash("abcd1111")],
              ["run-b", fakeHash("abcd2222")],
            ]),
            minShortLength: 4,
          }),
        "AMBIGUOUS",
      );
      expect(error.message).toContain("abcd1 ");
      expect(error.message).toContain("abcd2 ");
    });

    test("ambiguity with real SHA-256 hashes is reported with all matching run_ids", () => {
      // Use a hash lookup that forces every run to share the same 4-char prefix.
      const forced = (runId: string) => `beef${computeRunHash(runId).slice(4)}`;
      const ids = ["alpha", "beta", "gamma"];
      const error = expectRunIdError(
        () => resolveRunId("beef", ids, { hashLookup: forced }),
        "AMBIGUOUS",
      );
      expect(error.matches?.slice().sort()).toEqual([...ids].sort());
      const shortIds = formatShortIds(ids, MIN_SHORT_ID_LENGTH, forced);
      for (const id of ids) {
        expect(error.message).toContain(shortIds.get(id) ?? "<missing>");
        expect(error.message).toContain(id);
      }
    });
  });
});

describe("RunIdError", () => {
  test("is an Error with a code and optional matches", () => {
    const error = new RunIdError("NOT_FOUND", "nope");
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe("nope");
    expect(error.matches).toBeUndefined();

    const ambiguous = new RunIdError("AMBIGUOUS", "many", ["a", "b"]);
    expect(ambiguous.code).toBe("AMBIGUOUS");
    expect(ambiguous.matches).toEqual(["a", "b"]);
  });
});
