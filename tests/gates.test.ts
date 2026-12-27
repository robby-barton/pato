import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatGateFailures,
  matchGates,
  runCommands,
  runGates,
} from "../src/engine/gates.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("matchGates", () => {
  const sampleGates: Record<string, string[]> = {
    "backend/**": ["golangci-lint run ./...", "go test ./..."],
    "frontend/**": ["npm run typecheck", "npm test -- --run"],
    "shared/**/*.ts": ["npm run typecheck", "bun test shared"],
  };

  test("matches only glob patterns covering changed files", () => {
    const matched = matchGates(["backend/auth/oauth.go", "backend/auth/oauth_test.go"], sampleGates);
    expect(matched.matchedGroups).toHaveLength(1);
    expect(matched.matchedGroups[0]?.pattern).toBe("backend/**");
    expect(matched.matchedGroups[0]?.matchedFiles).toEqual([
      "backend/auth/oauth.go",
      "backend/auth/oauth_test.go",
    ]);
    expect(matched.commands).toEqual(["golangci-lint run ./...", "go test ./..."]);
  });

  test("deduplicates shared commands across multiple matched patterns while preserving order", () => {
    const matched = matchGates(
      ["frontend/src/App.tsx", "shared/utils/date.ts"],
      sampleGates,
    );
    expect(matched.matchedGroups.map((g) => g.pattern)).toEqual([
      "frontend/**",
      "shared/**/*.ts",
    ]);
    expect(matched.commands).toEqual([
      "npm run typecheck",
      "npm test -- --run",
      "bun test shared",
    ]);
  });

  test("normalizes backslashes and leading ./ and matches dotfiles", () => {
    const matched = matchGates(
      ["./backend\\api\\handler.go", "frontend/.eslintrc.json"],
      sampleGates,
    );
    expect(matched.matchedGroups.map((g) => g.pattern)).toEqual([
      "backend/**",
      "frontend/**",
    ]);
  });

  test("returns empty matches when no files match or changedFiles is empty", () => {
    expect(matchGates(["README.md"], sampleGates)).toEqual({
      matchedGroups: [],
      commands: [],
    });
    expect(matchGates([], sampleGates)).toEqual({
      matchedGroups: [],
      commands: [],
    });
  });
});

describe("runGates & runCommands", () => {
  test("executes only matching commands and does not run unmatched gates", async () => {
    const cwd = makeTempDir("loom-gates-test-");
    const gates: Record<string, string[]> = {
      "backend/**": [
        "echo 'backend-ok' && touch backend.ran",
      ],
      "frontend/**": [
        "echo 'frontend-should-not-run' && touch frontend.ran",
      ],
    };

    const result = await runGates({
      cwd,
      changedFiles: ["backend/main.go"],
      gates,
    });

    expect(result.passed).toBe(true);
    expect(result.matchedGroups.map((g) => g.pattern)).toEqual(["backend/**"]);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.exitCode).toBe(0);
    expect(result.results[0]?.stdout.trim()).toBe("backend-ok");
    expect(result.results[0]?.stderr).toBe("");
    expect(result.results[0]?.passed).toBe(true);
    expect(existsSync(join(cwd, "backend.ran"))).toBe(true);
    expect(existsSync(join(cwd, "frontend.ran"))).toBe(false);
  });

  test("captures stdout, stderr, and non-zero exit codes on failing gates", async () => {
    const cwd = makeTempDir("loom-gates-fail-");
    const gates: Record<string, string[]> = {
      "src/**": [
        "echo 'out-1' && echo 'err-1' >&2 && exit 2",
        "echo 'out-2' && exit 0",
      ],
    };

    const result = await runGates({
      cwd,
      changedFiles: ["src/index.ts"],
      gates,
    });

    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]?.passed).toBe(false);
    expect(result.results[0]?.exitCode).toBe(2);
    expect(result.results[0]?.stdout.trim()).toBe("out-1");
    expect(result.results[0]?.stderr.trim()).toBe("err-1");
    expect(result.results[1]?.passed).toBe(true);
    expect(result.results[1]?.exitCode).toBe(0);
  });

  test("supports failFast to stop after the first failing gate", async () => {
    const cwd = makeTempDir("loom-gates-fast-");
    const gates: Record<string, string[]> = {
      "src/**": [
        "echo 'first-fail' >&2 && exit 1",
        "touch second.ran",
      ],
    };

    const result = await runGates({
      cwd,
      changedFiles: ["src/app.ts"],
      gates,
      failFast: true,
    });

    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(1);
    expect(existsSync(join(cwd, "second.ran"))).toBe(false);
  });

  test("returns passed: true with empty results when no globs match", async () => {
    const cwd = makeTempDir("loom-gates-empty-");
    const result = await runGates({
      cwd,
      changedFiles: ["docs/README.md"],
      gates: { "src/**": ["exit 1"] },
    });

    expect(result.passed).toBe(true);
    expect(result.matchedGroups).toEqual([]);
    expect(result.results).toEqual([]);
  });

  test("runCommands executes sequential e2e_gates commands in cwd", async () => {
    const cwd = makeTempDir("loom-gates-e2e-");
    const result = await runCommands(
      ["echo 'step1' > log.txt", "echo 'step2' >> log.txt"],
      { cwd },
    );

    expect(result.passed).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(readFileSync(join(cwd, "log.txt"), "utf-8")).toBe("step1\nstep2\n");
  });

  test("enforces timeoutMs on hanging commands", async () => {
    const cwd = makeTempDir("loom-gates-timeout-");
    const result = await runCommands(["sleep 10"], { cwd, timeoutMs: 100 });

    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.timedOut).toBe(true);
    expect(result.results[0]?.passed).toBe(false);
  });
});

describe("formatGateFailures", () => {
  test("formats failing commands and truncates when exceeding maxChars", async () => {
    const cwd = makeTempDir("loom-gates-format-");
    const result = await runCommands(
      ["echo 'passing'", "echo 'failure-stdout' && echo 'failure-stderr' >&2 && exit 3"],
      { cwd },
    );

    const formatted = formatGateFailures(result);
    expect(formatted).not.toContain("passing");
    expect(formatted).toContain("Exit Code: 3");
    expect(formatted).toContain("failure-stdout");
    expect(formatted).toContain("failure-stderr");

    const truncated = formatGateFailures(result, 40);
    expect(truncated.length).toBeLessThanOrEqual(40);
    expect(truncated.endsWith("...[truncated]")).toBe(true);
  });
});
