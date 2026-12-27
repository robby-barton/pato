import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_DEFAULTS_CONFIG,
  DEFAULT_ENGINE_CONFIG,
  loadConfig,
} from "../src/config.ts";

describe("loadConfig", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "loom-config-test-"));
    globalConfigPath = join(tempDir, "global-config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(repoRoot, { recursive: true });
    gatesPath = join(repoRoot, ".loom", "gates.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("applies sensible defaults and warns when both config files are missing", () => {
    const warnings: string[] = [];
    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: (msg) => warnings.push(msg),
    });

    expect(config.engine).toEqual(DEFAULT_ENGINE_CONFIG);
    expect(config.defaults).toEqual(DEFAULT_DEFAULTS_CONFIG);
    expect(config.roles.planner.harness).toBe("pi");
    expect(config.roles.builder.harness).toBe("pi");
    expect(config.roles.investigator.harness).toBe("pi");
    expect(config.roles.reviewer.harness).toBe("pi");
    expect(config.roles.builder.max_retries).toBe(2);
    expect(config.roles.investigator.max_steered_attempts).toBe(1);
    expect(config.worktree_setup).toEqual([]);
    expect(config.gates).toEqual({});
    expect(config.e2e_gates).toEqual([]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("gates.yaml");
  });

  test("merges global config and resolves per-role harness and timeout fallbacks", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  max_concurrent_agents: 6
defaults:
  harness: "codex"
  idle_timeout_sec: 300
  max_turns: 30
roles:
  builder:
    harness: "pi"
    model: "openrouter/anthropic/claude-sonnet-4"
    max_retries: 3
  reviewer:
    model: "openrouter/openai/gpt-4.1"
`,
      "utf-8",
    );

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    // Engine deep merge
    expect(config.engine.max_concurrent_agents).toBe(6);
    expect(config.engine.max_concurrent_gates).toBe(4);
    expect(config.engine.worktree_root).toBe("/tmp/loom-worktrees");

    // Defaults fallback
    expect(config.roles.planner.harness).toBe("codex");
    expect(config.roles.investigator.harness).toBe("codex");
    expect(config.roles.reviewer.harness).toBe("codex");
    // Explicit role override wins
    expect(config.roles.builder.harness).toBe("pi");

    // Idle timeout inherited from defaults
    expect(config.roles.planner.idle_timeout_sec).toBe(300);
    expect(config.roles.builder.idle_timeout_sec).toBe(300);

    // Builder inherits defaults.max_turns when not explicitly set
    expect(config.roles.builder.max_turns).toBe(30);
    // Planner preserves built-in role max_turns (20)
    expect(config.roles.planner.max_turns).toBe(20);

    // Deep merge preserves untouched fields on overridden roles
    expect(config.roles.builder.tools).toEqual(["read", "write", "edit", "bash"]);
    expect(config.roles.builder.max_retries).toBe(3);
    expect(config.roles.reviewer.model).toBe("openrouter/openai/gpt-4.1");
    expect(config.roles.reviewer.tools).toEqual(["read", "grep"]);
  });

  test("loads repo-local .loom/gates.yaml without warning", () => {
    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
    writeFileSync(
      gatesPath,
      `
worktree_setup:
  - "bun install --frozen-lockfile"
gates:
  "backend/**":
    - "golangci-lint run ./..."
    - "go test ./..."
  "frontend/**":
    - "npm run typecheck"
e2e_gates:
  - "npm run test:e2e"
`,
      "utf-8",
    );

    const warnings: string[] = [];
    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: (msg) => warnings.push(msg),
    });

    expect(warnings).toEqual([]);
    expect(config.worktree_setup).toEqual(["bun install --frozen-lockfile"]);
    expect(config.gates).toEqual({
      "backend/**": ["golangci-lint run ./...", "go test ./..."],
      "frontend/**": ["npm run typecheck"],
    });
    expect(config.e2e_gates).toEqual(["npm run test:e2e"]);
  });

  test("applies precedence: global -> repo-local -> CLI flags", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  max_concurrent_agents: 8
  max_concurrent_gates: 3
defaults:
  harness: "claude"
`,
      "utf-8",
    );

    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
    writeFileSync(
      gatesPath,
      `
engine:
  max_concurrent_agents: 5
  max_concurrent_gates: 2
defaults:
  harness: "pi"
gates:
  "src/**":
    - "bun test"
`,
      "utf-8",
    );

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      cliOverrides: {
        maxAgents: 2,
        maxGates: 1,
      },
      warn: () => {},
    });

    // CLI flags win over repo-local and global
    expect(config.engine.max_concurrent_agents).toBe(2);
    expect(config.engine.max_concurrent_gates).toBe(1);
    // Repo-local wins over global
    expect(config.defaults.harness).toBe("pi");
    expect(config.roles.planner.harness).toBe("pi");
    expect(config.gates).toEqual({ "src/**": ["bun test"] });
  });

  test("handles empty YAML files gracefully", () => {
    writeFileSync(globalConfigPath, "", "utf-8");
    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
    writeFileSync(gatesPath, "# comments only\n", "utf-8");

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.engine).toEqual(DEFAULT_ENGINE_CONFIG);
    expect(config.gates).toEqual({});
  });

  test("throws a clear error on invalid global or repo config", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  max_concurrent_agents: -5
`,
      "utf-8",
    );

    expect(() =>
      loadConfig({
        globalConfigPath,
        repoRoot,
        warn: () => {},
      }),
    ).toThrow(/Invalid global config/);
  });

  test("defaults per-role mcp_tools to [] and preserves configured allowlists", () => {
    writeFileSync(
      globalConfigPath,
      `
roles:
  planner:
    mcp_tools:
      - "mcp__linear__list_issues"
  reviewer:
    mcp_tools:
      - "mcp__github__get_pr"
`,
      "utf-8",
    );

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.roles.planner.mcp_tools).toEqual(["mcp__linear__list_issues"]);
    expect(config.roles.reviewer.mcp_tools).toEqual(["mcp__github__get_pr"]);
    expect(config.roles.builder.mcp_tools).toEqual([]);
    expect(config.roles.investigator.mcp_tools).toEqual([]);
  });
});
