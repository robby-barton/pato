import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DEFAULTS_CONFIG,
  DEFAULT_ENGINE_CONFIG,
  expandTilde,
  getDefaultGlobalConfigPath,
  getDefaultRunsDir,
  getDefaultStateDir,
  loadConfig,
  loadWorkspaces,
  resolveAutoApprove,
  resolveAutoPr,
  resolveChatConfig,
  resolveChatPromoteConfig,
  resolveGlobalAutoApprove,
  resolveGlobalAutoPr,
  resolveGlobalRepoRoots,
  resolveRepoConfig,
  resolveRunsDir,
  resolveStateDir,
  resolveWorkspace,
  resolveWorkspacePaths,
} from "../src/config.ts";
import { RepoTargetSchema, RunStateSchema, TaskSchema, TasksFileSchema } from "../src/schemas.ts";

let savedPatoRunsDir: string | undefined;
let savedXdgStateHome: string | undefined;

beforeEach(() => {
  savedPatoRunsDir = process.env.PATO_RUNS_DIR;
  savedXdgStateHome = process.env.XDG_STATE_HOME;
  delete process.env.PATO_RUNS_DIR;
  delete process.env.XDG_STATE_HOME;
});

afterEach(() => {
  if (savedPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = savedPatoRunsDir;
  }
  if (savedXdgStateHome === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = savedXdgStateHome;
  }
});

describe("loadConfig", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-config-test-"));
    globalConfigPath = join(tempDir, "global-config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(repoRoot, { recursive: true });
    gatesPath = join(repoRoot, ".pato", "gates.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("repoRoot null loads global config without any repo-local gates", () => {
    writeFileSync(globalConfigPath, "roles:\n  planner:\n    model: test/global-model\n");
    mkdirSync(join(repoRoot, ".pato"));
    writeFileSync(
      gatesPath,
      "roles:\n  planner:\n    model: test/repo-model\ne2e_gates:\n  - bun test\n",
    );
    const warnings: string[] = [];
    const warn = (msg: string) => warnings.push(msg);
    const originalCwd = process.cwd();
    process.chdir(repoRoot);
    try {
      expect(loadConfig({ globalConfigPath, warn }).roles.planner.model).toBe("test/repo-model");

      const config = loadConfig({ globalConfigPath, repoRoot: null, warn });
      expect(config.roles.planner.model).toBe("test/global-model");
      expect(config.engine).toEqual(DEFAULT_ENGINE_CONFIG);
      expect(config.e2e_gates).toEqual([]);
      expect(warnings).toEqual([]);

      const explicit = loadConfig({ globalConfigPath, repoRoot: null, gatesConfigPath: gatesPath });
      expect(explicit.roles.planner.model).toBe("test/repo-model");
    } finally {
      process.chdir(originalCwd);
    }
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
    expect(config.engine.worktree_root).toBe("/tmp/pato-worktrees");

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

  test("loads repo-local .pato/gates.yaml without warning", () => {
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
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

    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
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
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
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

  test("preserves engine.runs_dir from global config YAML", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  runs_dir: "~/custom-runs"
`,
      "utf-8",
    );

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.engine.runs_dir).toBe("~/custom-runs");
  });

  test("ignores engine.runs_dir in repo-local gates.yaml", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  runs_dir: "~/global-runs"
`,
      "utf-8",
    );
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    writeFileSync(
      gatesPath,
      `
engine:
  runs_dir: "~/repo-runs"
`,
      "utf-8",
    );

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.engine.runs_dir).toBe("~/global-runs");
  });

  test("keeps .pato/gates.yaml repo-local", () => {
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    writeFileSync(gatesPath, `gates:\n  "src/**":\n    - "bun test"\n`, "utf-8");

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.gates).toEqual({ "src/**": ["bun test"] });
  });
});

describe("resolveRepoConfig", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let baseRepoRoot: string;
  let targetRepoRoot: string;
  let baseGatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-resolve-repo-config-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    baseRepoRoot = join(tempDir, "base-repo");
    targetRepoRoot = join(tempDir, "target-repo");
    mkdirSync(baseRepoRoot, { recursive: true });
    mkdirSync(targetRepoRoot, { recursive: true });

    writeFileSync(
      globalConfigPath,
      `
engine:
  worktree_root: "/tmp/custom-worktrees"
  max_concurrent_agents: 7
defaults:
  harness: "claude"
workspaces:
  acme:
    api: repos/api
`,
      "utf-8",
    );

    baseGatesPath = join(baseRepoRoot, ".pato", "gates.yaml");
    mkdirSync(join(baseRepoRoot, ".pato"), { recursive: true });
    writeFileSync(
      baseGatesPath,
      `
worktree_setup:
  - "base setup"
gates:
  "base/**":
    - "base-gate"
e2e_gates:
  - "base-e2e"
`,
      "utf-8",
    );
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeBaseConfig() {
    return loadConfig({
      globalConfigPath,
      repoRoot: baseRepoRoot,
      warn: () => {},
    });
  }

  function writeTargetGates(contents: string) {
    mkdirSync(join(targetRepoRoot, ".pato"), { recursive: true });
    writeFileSync(join(targetRepoRoot, ".pato", "gates.yaml"), contents, "utf-8");
  }

  test("loads per-repo .pato/gates.yaml onto baseConfig and preserves worktree_root", () => {
    const baseConfig = makeBaseConfig();
    expect(baseConfig.engine.worktree_root).toBe("/tmp/custom-worktrees");
    expect(baseConfig.gates).toEqual({ "base/**": ["base-gate"] });

    writeTargetGates(`
worktree_setup:
  - "bun install --frozen-lockfile"
gates:
  "src/**":
    - "bun test"
e2e_gates:
  - "bun run test:e2e"
engine:
  max_concurrent_agents: 3
defaults:
  harness: "pi"
  max_turns: 30
  idle_timeout_sec: 240
roles:
  builder:
    model: "openrouter/anthropic/claude-sonnet-4"
    max_retries: 4
  reviewer:
    harness: "codex"
`);

    const warnings: string[] = [];
    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      warn: (msg) => warnings.push(msg),
    });

    expect(warnings).toEqual([]);
    expect(resolved.engine.worktree_root).toBe("/tmp/custom-worktrees");
    expect(resolved.engine.max_concurrent_agents).toBe(3);
    expect(resolved.engine.max_concurrent_gates).toBe(4);
    expect(resolved.worktree_setup).toEqual(["bun install --frozen-lockfile"]);
    expect(resolved.gates).toEqual({ "src/**": ["bun test"] });
    expect(resolved.e2e_gates).toEqual(["bun run test:e2e"]);
    expect(resolved.defaults.harness).toBe("pi");
    expect(resolved.defaults.max_turns).toBe(30);
    expect(resolved.defaults.idle_timeout_sec).toBe(240);
    expect(resolved.roles.builder.model).toBe("openrouter/anthropic/claude-sonnet-4");
    expect(resolved.roles.builder.max_retries).toBe(4);
    expect(resolved.roles.builder.tools).toEqual(["read", "write", "edit", "bash"]);
    expect(resolved.roles.builder.mcp_tools).toEqual([]);

    // Roles that inherited baseConfig defaults pick up the merged defaults
    expect(resolved.roles.builder.harness).toBe("pi");
    expect(resolved.roles.builder.max_turns).toBe(30);
    expect(resolved.roles.builder.idle_timeout_sec).toBe(240);
    expect(resolved.roles.planner.harness).toBe("pi");
    expect(resolved.roles.planner.idle_timeout_sec).toBe(240);
    expect(resolved.roles.investigator.harness).toBe("pi");
    expect(resolved.roles.investigator.idle_timeout_sec).toBe(240);

    // Explicit role overrides are preserved over merged defaults
    expect(resolved.roles.planner.max_turns).toBe(20);
    expect(resolved.roles.investigator.max_turns).toBe(15);
    expect(resolved.roles.reviewer.max_turns).toBe(10);
    expect(resolved.roles.reviewer.harness).toBe("codex");
    expect(resolved.roles.reviewer.idle_timeout_sec).toBe(240);
    expect(resolved.workspaces).toEqual(baseConfig.workspaces);
  });

  test("preserves explicit role overrides that match the base default when repo defaults change", () => {
    writeFileSync(
      globalConfigPath,
      `
defaults:
  harness: "claude"
  max_turns: 25
  idle_timeout_sec: 180
roles:
  reviewer:
    harness: "claude"
    max_turns: 25
`,
      "utf-8",
    );

    const baseConfig = makeBaseConfig();
    expect(baseConfig.defaults.harness).toBe("claude");
    expect(baseConfig.roles.reviewer.harness).toBe("claude");
    expect(baseConfig.roles.reviewer.max_turns).toBe(25);

    writeTargetGates(`
defaults:
  harness: "pi"
  max_turns: 30
  idle_timeout_sec: 240
`);

    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      warn: () => {},
    });

    // Explicit reviewer overrides remain intact even though they matched the
    // base default values before the repo-local defaults changed.
    expect(resolved.defaults.harness).toBe("pi");
    expect(resolved.defaults.max_turns).toBe(30);
    expect(resolved.roles.reviewer.harness).toBe("claude");
    expect(resolved.roles.reviewer.max_turns).toBe(25);

    // Roles that inherited from defaults follow the repo-local defaults.
    expect(resolved.roles.planner.harness).toBe("pi");
    expect(resolved.roles.planner.idle_timeout_sec).toBe(240);
    expect(resolved.roles.builder.harness).toBe("pi");
    expect(resolved.roles.builder.max_turns).toBe(30);
    expect(resolved.roles.investigator.harness).toBe("pi");
    expect(resolved.roles.reviewer.idle_timeout_sec).toBe(240);
  });

  test("preserves explicit role overrides after caller shallow-copies baseConfig", () => {
    writeFileSync(
      globalConfigPath,
      `
defaults:
  harness: "claude"
  max_turns: 25
  idle_timeout_sec: 180
roles:
  reviewer:
    harness: "claude"
    max_turns: 25
`,
      "utf-8",
    );

    const loaded = makeBaseConfig();
    // Callers commonly customize engine.worktree_root via a shallow copy, which
    // must not lose role-inheritance provenance metadata.
    const baseConfig = {
      ...loaded,
      engine: { ...loaded.engine, worktree_root: "/tmp/caller-worktrees" },
    };

    writeTargetGates(`
defaults:
  harness: "pi"
  max_turns: 30
  idle_timeout_sec: 240
`);

    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      warn: () => {},
    });

    expect(resolved.engine.worktree_root).toBe("/tmp/caller-worktrees");
    // Explicit reviewer overrides matching the base defaults stay intact.
    expect(resolved.roles.reviewer.harness).toBe("claude");
    expect(resolved.roles.reviewer.max_turns).toBe(25);
    // Truly inherited role fields pick up repo-local defaults.
    expect(resolved.roles.reviewer.idle_timeout_sec).toBe(240);
    expect(resolved.roles.planner.harness).toBe("pi");
    expect(resolved.roles.planner.max_turns).toBe(20);
    expect(resolved.roles.builder.harness).toBe("pi");
    expect(resolved.roles.builder.max_turns).toBe(30);
    expect(resolved.roles.investigator.harness).toBe("pi");
  });

  test("uses an explicit gatesConfigPath instead of the repo default", () => {
    const baseConfig = makeBaseConfig();
    const customPath = join(tempDir, "custom-gates.yaml");
    writeFileSync(customPath, `gates:\n  "custom/**":\n    - "custom-gate"\n`, "utf-8");

    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      gatesConfigPath: customPath,
      warn: () => {},
    });

    expect(resolved.gates).toEqual({ "custom/**": ["custom-gate"] });
    expect(resolved.worktree_setup).toEqual([]);
    expect(resolved.e2e_gates).toEqual([]);
  });

  test("keeps cliOverrides higher precedence than repo-local engine overrides", () => {
    const baseConfig = makeBaseConfig();
    writeTargetGates(`
engine:
  max_concurrent_agents: 3
  max_concurrent_gates: 2
  worktree_root: "/repo/worktrees"
`);

    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      cliOverrides: { maxAgents: 1, maxGates: 5 },
      warn: () => {},
    });

    expect(resolved.engine.max_concurrent_agents).toBe(1);
    expect(resolved.engine.max_concurrent_gates).toBe(5);
    // Repo-local override still applies when not overridden by CLI
    expect(resolved.engine.worktree_root).toBe("/repo/worktrees");
  });

  test("clears gates when .pato/gates.yaml is missing and inheritBaseGatesIfMissing is false", () => {
    const baseConfig = makeBaseConfig();
    expect(baseConfig.gates).toEqual({ "base/**": ["base-gate"] });
    expect(baseConfig.e2e_gates).toEqual(["base-e2e"]);
    expect(baseConfig.worktree_setup).toEqual(["base setup"]);

    const warnings: string[] = [];
    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      warn: (msg) => warnings.push(msg),
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gates.yaml");
    expect(resolved.worktree_setup).toEqual([]);
    expect(resolved.gates).toEqual({});
    expect(resolved.e2e_gates).toEqual([]);
    // Non-gate config from baseConfig is preserved
    expect(resolved.engine).toEqual(baseConfig.engine);
    expect(resolved.defaults).toEqual(baseConfig.defaults);
    expect(resolved.roles).toEqual(baseConfig.roles);
    expect(resolved.workspaces).toEqual(baseConfig.workspaces);
  });

  test("preserves baseConfig gates when .pato/gates.yaml is missing and inheritBaseGatesIfMissing is true", () => {
    const baseConfig = makeBaseConfig();
    const warnings: string[] = [];
    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot, {
      warn: (msg) => warnings.push(msg),
      inheritBaseGatesIfMissing: true,
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gates.yaml");
    expect(resolved).toEqual(baseConfig);
    expect(resolved.worktree_setup).toEqual(["base setup"]);
    expect(resolved.gates).toEqual({ "base/**": ["base-gate"] });
    expect(resolved.e2e_gates).toEqual(["base-e2e"]);
  });

  test("does not warn when warn is not provided and gates file exists", () => {
    const baseConfig = makeBaseConfig();
    writeTargetGates(`gates:\n  "src/**":\n    - "bun test"\n`);

    const resolved = resolveRepoConfig(baseConfig, targetRepoRoot);
    expect(resolved.gates).toEqual({ "src/**": ["bun test"] });
  });

  test("throws a clear error for invalid repo-local gates config", () => {
    const baseConfig = makeBaseConfig();
    writeTargetGates(`engine:\n  max_concurrent_agents: -5\n`);

    expect(() => resolveRepoConfig(baseConfig, targetRepoRoot, { warn: () => {} })).toThrow(
      /Invalid repo gates config/,
    );
  });
});

describe("expandTilde", () => {
  test("expands ~ and ~/...", () => {
    expect(expandTilde("~")).toBe(homedir());
    expect(expandTilde("~/runs")).toBe(join(homedir(), "runs"));
    expect(expandTilde("~/.local/state/pato/runs")).toBe(
      join(homedir(), ".local", "state", "pato", "runs"),
    );
  });

  test("leaves other paths unchanged", () => {
    expect(expandTilde("/abs/path")).toBe("/abs/path");
    expect(expandTilde("relative/path")).toBe("relative/path");
    expect(expandTilde("~user/runs")).toBe("~user/runs");
  });
});

describe("getDefaultRunsDir", () => {
  test("defaults to ~/.local/state/pato/runs", () => {
    expect(getDefaultRunsDir({})).toBe(resolve(join(homedir(), ".local", "state"), "pato", "runs"));
  });

  test("uses custom XDG_STATE_HOME", () => {
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "/custom/state" })).toBe(
      resolve("/custom/state", "pato", "runs"),
    );
  });

  test("treats empty or whitespace XDG_STATE_HOME as unset", () => {
    const expected = resolve(join(homedir(), ".local", "state"), "pato", "runs");
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "" })).toBe(expected);
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "   " })).toBe(expected);
  });

  test("expands tilde in XDG_STATE_HOME", () => {
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "~/custom-state" })).toBe(
      resolve(join(homedir(), "custom-state"), "pato", "runs"),
    );
  });
});

describe("getDefaultStateDir", () => {
  test("defaults to ~/.local/state/pato, ignoring a blank XDG_STATE_HOME", () => {
    const expected = join(homedir(), ".local", "state", "pato");
    expect(getDefaultStateDir({})).toBe(expected);
    expect(getDefaultStateDir({ XDG_STATE_HOME: "   " })).toBe(expected);
  });

  test("uses XDG_STATE_HOME with tilde expansion", () => {
    expect(getDefaultStateDir({ XDG_STATE_HOME: "/xdg/state" })).toBe("/xdg/state/pato");
    expect(getDefaultStateDir({ XDG_STATE_HOME: "~/custom-state" })).toBe(
      join(homedir(), "custom-state", "pato"),
    );
  });
});

describe("resolveStateDir", () => {
  const env = { PATO_STATE_DIR: "~/from-env", XDG_STATE_HOME: "/xdg/state" };

  test("prefers the stateDir option over PATO_STATE_DIR and XDG_STATE_HOME", () => {
    expect(resolveStateDir({ stateDir: "~/from-option", env })).toBe(
      join(homedir(), "from-option"),
    );
  });

  test("prefers PATO_STATE_DIR over XDG_STATE_HOME", () => {
    expect(resolveStateDir({ env })).toBe(join(homedir(), "from-env"));
  });

  test("falls back to the XDG path when the option and PATO_STATE_DIR are blank", () => {
    expect(
      resolveStateDir({
        stateDir: "  ",
        env: { PATO_STATE_DIR: "", XDG_STATE_HOME: "/xdg/state" },
      }),
    ).toBe("/xdg/state/pato");
    expect(resolveStateDir({ env: {} })).toBe(join(homedir(), ".local", "state", "pato"));
  });
});

describe("resolveRunsDir", () => {
  let tempDir: string;
  let globalConfigPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-runs-dir-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("falls back to default XDG state path when nothing is configured", () => {
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "pato", "runs"),
    );
  });

  test("uses XDG_STATE_HOME when nothing else is configured", () => {
    expect(resolveRunsDir({ globalConfigPath, env: { XDG_STATE_HOME: "/xdg/state" } })).toBe(
      resolve("/xdg/state", "pato", "runs"),
    );
  });

  test("uses engine.runs_dir from config.yaml with tilde expansion", () => {
    writeFileSync(globalConfigPath, `engine:\n  runs_dir: "~/from-config"\n`, "utf-8");
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), "from-config")),
    );
  });

  test("resolves a relative engine.runs_dir against the config directory across working directories", () => {
    writeFileSync(globalConfigPath, "engine:\n  runs_dir: state/runs\n", "utf-8");
    const otherCwd = join(tempDir, "other-cwd");
    mkdirSync(otherCwd);
    const expected = join(tempDir, "state", "runs");
    const originalCwd = process.cwd();

    try {
      expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(expected);
      process.chdir(otherCwd);
      expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(expected);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("configuredRunsDir takes precedence over config.yaml and expands tilde", () => {
    writeFileSync(globalConfigPath, `engine:\n  runs_dir: "~/from-config"\n`, "utf-8");
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "~/from-option",
        env: { XDG_STATE_HOME: "/xdg/state" },
      }),
    ).toBe(resolve(join(homedir(), "from-option")));
  });

  test("PATO_RUNS_DIR env var takes precedence over everything", () => {
    writeFileSync(globalConfigPath, `engine:\n  runs_dir: "~/from-config"\n`, "utf-8");
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "~/from-option",
        env: {
          PATO_RUNS_DIR: "~/from-env",
          XDG_STATE_HOME: "/xdg/state",
        },
      }),
    ).toBe(resolve(join(homedir(), "from-env")));
  });

  test("ignores empty/whitespace PATO_RUNS_DIR and configuredRunsDir", () => {
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "   ",
        env: { PATO_RUNS_DIR: "  ", XDG_STATE_HOME: "/xdg/state" },
      }),
    ).toBe(resolve("/xdg/state", "pato", "runs"));
  });

  test("handles missing and invalid config files gracefully", () => {
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "pato", "runs"),
    );
    writeFileSync(globalConfigPath, `engine:\n  max_concurrent_agents: -1\n`, "utf-8");
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "pato", "runs"),
    );
  });

  test("keeps valid engine.runs_dir even when unrelated settings are invalid", () => {
    writeFileSync(
      globalConfigPath,
      `
engine:
  runs_dir: "~/valid-runs"
roles:
  builder:
    max_turns: -5
`,
      "utf-8",
    );
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), "valid-runs")),
    );
  });
});

describe("run repo_root schema", () => {
  const baseState = {
    run_id: "run-1",
    status: "running" as const,
    pid: null,
    started_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    tasks: {},
  };
  const baseTasks = {
    run_id: "run-1",
    base_branch: "main",
    feature_branch: "feature/x",
    tasks: [],
  };

  test("TasksFileSchema accepts omitted or absolute repo_root", () => {
    expect(TasksFileSchema.safeParse(baseTasks).success).toBe(true);
    expect(TasksFileSchema.safeParse({ ...baseTasks, repo_root: "/tmp/repo" }).success).toBe(true);
  });

  test("TasksFileSchema rejects relative repo_root", () => {
    const result = TasksFileSchema.safeParse({ ...baseTasks, repo_root: "relative/repo" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("absolute path");
    }
  });

  test("RunStateSchema accepts omitted or absolute repo_root", () => {
    expect(RunStateSchema.safeParse(baseState).success).toBe(true);
    expect(RunStateSchema.safeParse({ ...baseState, repo_root: "/tmp/repo" }).success).toBe(true);
  });

  test("RunStateSchema rejects relative repo_root", () => {
    const result = RunStateSchema.safeParse({ ...baseState, repo_root: "./repo" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("absolute path");
    }
  });

  test("RunStateSchema defaults omitted merged_at and merge_commit to null", () => {
    const parsed = RunStateSchema.parse(baseState);
    expect(parsed.merged_at).toBeNull();
    expect(parsed.merge_commit).toBeNull();
  });

  test("RunStateSchema accepts explicit null merged_at and merge_commit", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      merged_at: null,
      merge_commit: null,
    });
    expect(parsed.merged_at).toBeNull();
    expect(parsed.merge_commit).toBeNull();
  });

  test("RunStateSchema preserves merged_at and merge_commit values", () => {
    const mergedAt = "2026-02-03T04:05:06.000Z";
    const mergeCommit = "0123456789abcdef0123456789abcdef01234567";
    const parsed = RunStateSchema.parse({
      ...baseState,
      merged_at: mergedAt,
      merge_commit: mergeCommit,
    });
    expect(parsed.merged_at).toBe(mergedAt);
    expect(parsed.merge_commit).toBe(mergeCommit);
  });
});

describe("named workspaces", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-workspaces-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(repoRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("loadConfig and loadWorkspaces resolve named workspaces", () => {
    writeFileSync(
      globalConfigPath,
      `
workspaces:
  acme:
    api: repos/api
    web: ../web
`,
      "utf-8",
    );

    const expected = {
      acme: {
        api: resolve(tempDir, "repos/api"),
        web: resolve(tempDir, "../web"),
      },
    };

    const config = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
    expect(config.workspaces).toEqual(expected);
    expect(loadWorkspaces(globalConfigPath)).toEqual(expected);
    expect(resolveWorkspace("acme", { globalConfigPath })).toEqual(expected.acme);
  });

  test("returns empty workspaces when config file or workspaces are absent", () => {
    expect(loadWorkspaces(globalConfigPath)).toEqual({});
    expect(resolveWorkspacePaths(undefined, globalConfigPath)).toEqual({});

    writeFileSync(globalConfigPath, "defaults:\n  harness: pi\n", "utf-8");
    expect(loadWorkspaces(globalConfigPath)).toEqual({});
  });

  test("expands ~ and ~/... in workspace repo paths", () => {
    writeFileSync(
      globalConfigPath,
      `
workspaces:
  personal:
    home: "~"
    project: "~/projects/app"
    trimmed: "  ~/trimmed  "
`,
      "utf-8",
    );

    expect(loadWorkspaces(globalConfigPath)).toEqual({
      personal: {
        home: homedir(),
        project: join(homedir(), "projects/app"),
        trimmed: join(homedir(), "trimmed"),
      },
    });
  });

  test("resolves relative workspace paths against the config directory regardless of cwd", () => {
    writeFileSync(
      globalConfigPath,
      `
workspaces:
  acme:
    api: repos/api
`,
      "utf-8",
    );
    const expected = {
      acme: { api: resolve(tempDir, "repos/api") },
    };
    const otherCwd = join(tempDir, "elsewhere");
    mkdirSync(otherCwd, { recursive: true });
    const originalCwd = process.cwd();

    try {
      expect(loadWorkspaces(globalConfigPath)).toEqual(expected);
      process.chdir(otherCwd);
      expect(loadWorkspaces(globalConfigPath)).toEqual(expected);
      expect(resolveWorkspace("acme", { globalConfigPath })).toEqual(expected.acme);
      const config = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
      expect(config.workspaces).toEqual(expected);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("resolveWorkspace throws a clear error for unknown workspace names", () => {
    writeFileSync(
      globalConfigPath,
      `
workspaces:
  alpha:
    api: /tmp/alpha
  beta:
    web: /tmp/beta
`,
      "utf-8",
    );

    expect(() => resolveWorkspace("missing", { globalConfigPath })).toThrow(
      /Unknown workspace "missing"/,
    );
    expect(() => resolveWorkspace("missing", { globalConfigPath })).toThrow(/alpha/);
    expect(() => resolveWorkspace("missing", { globalConfigPath })).toThrow(/beta/);
  });

  test("resolveWorkspace reports when no workspaces are configured", () => {
    expect(() => resolveWorkspace("missing", { globalConfigPath })).toThrow(
      /No workspaces are configured/,
    );
  });

  test("throws a clear error on invalid workspace config", () => {
    writeFileSync(
      globalConfigPath,
      `
workspaces:
  acme:
    api: ""
`,
      "utf-8",
    );

    expect(() => loadWorkspaces(globalConfigPath)).toThrow(/Invalid global config/);
    expect(() => loadConfig({ globalConfigPath, repoRoot, warn: () => {} })).toThrow(
      /Invalid global config/,
    );

    writeFileSync(globalConfigPath, "workspaces:\n  - not-a-map\n", "utf-8");
    expect(() => loadWorkspaces(globalConfigPath)).toThrow(/Invalid global config/);
  });
});

describe("N-repo schema validation", () => {
  const repoTarget = {
    path: "/tmp/api",
    base_branch: "main",
    feature_branch: "feat/run-1",
  };
  const repos = {
    api: repoTarget,
    web: {
      path: "/tmp/web",
      base_branch: "main",
      feature_branch: "feat/run-1",
    },
  };
  const baseTasks = {
    run_id: "run-1",
    base_branch: "main",
    feature_branch: "feat/run-1",
    tasks: [] as Array<Record<string, unknown>>,
  };

  test("RepoTargetSchema accepts valid targets and rejects invalid ones", () => {
    expect(RepoTargetSchema.safeParse(repoTarget).success).toBe(true);

    expect(RepoTargetSchema.safeParse({ ...repoTarget, path: "relative/api" }).success).toBe(false);
    expect(
      RepoTargetSchema.safeParse({ ...repoTarget, path: "relative/api" }).error?.issues[0]?.message,
    ).toContain("absolute path");
    expect(RepoTargetSchema.safeParse({ ...repoTarget, base_branch: "" }).success).toBe(false);
    expect(RepoTargetSchema.safeParse({ ...repoTarget, feature_branch: "" }).success).toBe(false);
  });

  test("TaskSchema defaults repo to default", () => {
    const parsed = TaskSchema.parse({
      id: "t1",
      title: "Do the thing",
      instructions: "Change the code",
    });
    expect(parsed.repo).toBe("default");
  });

  test("TasksFileSchema accepts a valid multi-repo tasks file", () => {
    const result = TasksFileSchema.safeParse({
      ...baseTasks,
      repos,
      tasks: [
        { id: "t1", title: "API", instructions: "Do API", repo: "api" },
        { id: "t2", title: "Web", instructions: "Do Web", repo: "web" },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.repos).toEqual(repos);
      expect(result.data.tasks.map((task) => task.repo)).toEqual(["api", "web"]);
    }
  });

  test("TasksFileSchema rejects tasks referencing unknown repo aliases when repos is present", () => {
    const result = TasksFileSchema.safeParse({
      ...baseTasks,
      repos,
      tasks: [{ id: "t1", title: "Mobile", instructions: "Do mobile", repo: "mobile" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("mobile");
      expect(result.error.issues[0]?.message).toContain("not defined in repos");
    }
  });

  test("TasksFileSchema rejects tasks using default when default is not in repos", () => {
    const result = TasksFileSchema.safeParse({
      ...baseTasks,
      repos,
      tasks: [{ id: "t1", title: "Implicit", instructions: "No repo field" }],
    });
    expect(result.success).toBe(false);
  });

  test("TasksFileSchema remains compatible with legacy single-repo files without repos", () => {
    const result = TasksFileSchema.safeParse({
      ...baseTasks,
      repo_root: "/tmp/legacy",
      tasks: [{ id: "t1", title: "Legacy", instructions: "Do legacy work" }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.repos).toBeUndefined();
      expect(result.data.tasks[0]?.repo).toBe("default");
    }
  });

  test("RunStateSchema preserves optional repos", () => {
    const baseState = {
      run_id: "run-1",
      status: "running" as const,
      pid: null,
      started_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      tasks: {},
    };
    const withRepos = RunStateSchema.parse({ ...baseState, repos });
    expect(withRepos.repos).toEqual(repos);
    expect(RunStateSchema.parse(baseState).repos).toBeUndefined();
  });
});

describe("per-role thinking config", () => {
  const ROLE_KEYS = ["planner", "builder", "investigator", "reviewer"] as const;

  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-thinking-config-test-"));
    globalConfigPath = join(tempDir, "global-config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    gatesPath = join(repoRoot, ".pato", "gates.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeGlobal(contents: string) {
    writeFileSync(globalConfigPath, contents, "utf-8");
  }

  function writeGates(contents: string) {
    writeFileSync(gatesPath, contents, "utf-8");
  }

  test("parses all seven valid thinking levels per role and leaves omitted roles undefined", () => {
    writeGlobal(`
roles:
  planner:
    thinking: off
  builder:
    thinking: minimal
  reviewer:
    thinking: xhigh
`);
    const config = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
    expect(config.roles.planner.thinking).toBe("off");
    expect(config.roles.builder.thinking).toBe("minimal");
    expect(config.roles.reviewer.thinking).toBe("xhigh");
    expect(config.roles.investigator.thinking).toBeUndefined();

    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    for (const level of levels) {
      writeGlobal(`
roles:
  planner:
    thinking: ${level}
`);
      const parsed = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
      expect(parsed.roles.planner.thinking).toBe(level);
    }
  });

  test("rejects an invalid thinking level in global config with a Zod validation error", () => {
    writeGlobal(`
roles:
  builder:
    thinking: extreme
`);
    expect(() => loadConfig({ globalConfigPath, repoRoot, warn: () => {} })).toThrow(
      /Invalid global config .*roles\.builder\.thinking/,
    );
  });

  test("rejects an invalid thinking level in repo-local gates.yaml with a Zod validation error", () => {
    writeGates(`
roles:
  reviewer:
    thinking: extreme
`);
    expect(() => loadConfig({ globalConfigPath, repoRoot, warn: () => {} })).toThrow(
      /Invalid repo gates config .*roles\.reviewer\.thinking/,
    );
  });

  test("repo-local thinking overrides a role's global thinking while preserving other roles (loadConfig)", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
  builder:
    thinking: medium
  reviewer:
    thinking: low
`);
    writeGates(`
roles:
  builder:
    thinking: xhigh
`);
    const config = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
    expect(config.roles.builder.thinking).toBe("xhigh");
    expect(config.roles.planner.thinking).toBe("high");
    expect(config.roles.reviewer.thinking).toBe("low");
    expect(config.roles.investigator.thinking).toBeUndefined();
  });

  test("repo-local thinking overrides a role's base thinking while preserving other roles (resolveRepoConfig)", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
  builder:
    thinking: medium
  reviewer:
    thinking: low
`);
    const baseConfig = loadConfig({
      globalConfigPath,
      repoRoot: join(tempDir, "unused"),
      warn: () => {},
    });
    writeGates(`
roles:
  builder:
    thinking: xhigh
`);
    const resolved = resolveRepoConfig(baseConfig, repoRoot, { warn: () => {} });
    expect(resolved.roles.builder.thinking).toBe("xhigh");
    expect(resolved.roles.planner.thinking).toBe("high");
    expect(resolved.roles.reviewer.thinking).toBe("low");
    expect(resolved.roles.investigator.thinking).toBeUndefined();
    // Base config is not mutated
    expect(baseConfig.roles.builder.thinking).toBe("medium");
  });

  test("cliOverrides.thinking overrides global and repo-local per-role thinking in loadConfig", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
  builder:
    thinking: medium
`);
    writeGates(`
roles:
  builder:
    thinking: low
`);
    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
      cliOverrides: { thinking: "minimal" },
    });
    for (const role of ROLE_KEYS) {
      expect(config.roles[role].thinking).toBe("minimal");
    }
  });

  test("omitted cliOverrides.thinking leaves global and repo-local per-role values intact in loadConfig", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
`);
    writeGates(`
roles:
  builder:
    thinking: low
`);
    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
      cliOverrides: { maxAgents: 3 },
    });
    expect(config.roles.planner.thinking).toBe("high");
    expect(config.roles.builder.thinking).toBe("low");
    expect(config.roles.reviewer.thinking).toBeUndefined();
  });

  test("cliOverrides.thinking overrides base and repo-local per-role thinking in resolveRepoConfig", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
  builder:
    thinking: medium
`);
    const baseConfig = loadConfig({
      globalConfigPath,
      repoRoot: join(tempDir, "unused"),
      warn: () => {},
    });
    writeGates(`
roles:
  builder:
    thinking: low
`);
    const resolved = resolveRepoConfig(baseConfig, repoRoot, {
      warn: () => {},
      cliOverrides: { thinking: "xhigh" },
    });
    for (const role of ROLE_KEYS) {
      expect(resolved.roles[role].thinking).toBe("xhigh");
    }
  });

  test("cliOverrides.thinking applies when the repo gates file is missing", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
`);
    const baseConfig = loadConfig({
      globalConfigPath,
      repoRoot: join(tempDir, "unused"),
      warn: () => {},
    });
    const missingRepo = join(tempDir, "missing-repo");
    mkdirSync(missingRepo, { recursive: true });

    const cleared = resolveRepoConfig(baseConfig, missingRepo, {
      warn: () => {},
      cliOverrides: { thinking: "low" },
    });
    for (const role of ROLE_KEYS) {
      expect(cleared.roles[role].thinking).toBe("low");
    }
    expect(baseConfig.roles.planner.thinking).toBe("high");

    const inherited = resolveRepoConfig(baseConfig, missingRepo, {
      warn: () => {},
      inheritBaseGatesIfMissing: true,
      cliOverrides: { thinking: "low" },
    });
    for (const role of ROLE_KEYS) {
      expect(inherited.roles[role].thinking).toBe("low");
    }
  });

  test("missing gates file without CLI thinking returns base roles unchanged", () => {
    writeGlobal(`
roles:
  planner:
    thinking: high
`);
    const baseConfig = loadConfig({
      globalConfigPath,
      repoRoot: join(tempDir, "unused"),
      warn: () => {},
    });
    const missingRepo = join(tempDir, "missing-repo");
    mkdirSync(missingRepo, { recursive: true });
    const inherited = resolveRepoConfig(baseConfig, missingRepo, {
      warn: () => {},
      inheritBaseGatesIfMissing: true,
    });
    expect(inherited.roles).toBe(baseConfig.roles);
    expect(inherited.roles.planner.thinking).toBe("high");
  });

  test("CLI thinking override keeps per-role inherited-default tracking intact", () => {
    writeGlobal(`
defaults:
  max_turns: 30
`);
    const baseConfig = loadConfig({
      globalConfigPath,
      repoRoot: join(tempDir, "unused"),
      warn: () => {},
    });
    const missingRepo = join(tempDir, "missing-repo");
    mkdirSync(missingRepo, { recursive: true });

    // Apply CLI thinking on a missing gates file, then resolve a repo whose
    // gates change defaults.max_turns. Inherited role max_turns should follow.
    const withCli = resolveRepoConfig(baseConfig, missingRepo, {
      warn: () => {},
      inheritBaseGatesIfMissing: true,
      cliOverrides: { thinking: "medium" },
    });
    const repoWithDefaults = join(tempDir, "defaults-repo");
    mkdirSync(join(repoWithDefaults, ".pato"), { recursive: true });
    writeFileSync(
      join(repoWithDefaults, ".pato", "gates.yaml"),
      "defaults:\n  max_turns: 40\n",
      "utf-8",
    );
    const resolved = resolveRepoConfig(withCli, repoWithDefaults, { warn: () => {} });
    // builder has no built-in max_turns, so it inherits defaults.max_turns
    expect(resolved.roles.builder.max_turns).toBe(40);
    expect(resolved.roles.builder.thinking).toBe("medium");
  });
});

describe("engine.auto_approve", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-auto-approve-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    gatesPath = join(repoRoot, ".pato", "gates.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeGlobal(value: string) {
    writeFileSync(globalConfigPath, `engine:\n  auto_approve: ${value}\n`, "utf-8");
  }

  function writeGates(value: string) {
    writeFileSync(gatesPath, `engine:\n  auto_approve: ${value}\n`, "utf-8");
  }

  const load = (autoApprove?: boolean) =>
    loadConfig({ globalConfigPath, repoRoot, cliOverrides: { autoApprove }, warn: () => {} }).engine
      .auto_approve;

  const resolveSingle = (autoApprove?: boolean) =>
    resolveAutoApprove({ globalConfigPath, repoRoot, cliOverrides: { autoApprove } });

  test("defaults to false when neither config file sets it", () => {
    expect(load()).toBe(false);
    expect(resolveSingle()).toBe(false);
    expect(resolveGlobalAutoApprove({ globalConfigPath })).toBe(false);
  });

  test("applies global, then repo-local, then CLI override", () => {
    writeGlobal("true");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);

    writeGates("false");
    expect(load()).toBe(false);
    expect(resolveSingle()).toBe(false);
    expect(load(true)).toBe(true);
    expect(resolveSingle(true)).toBe(true);

    writeGlobal("false");
    writeGates("true");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);
    expect(load(false)).toBe(false);
    expect(resolveSingle(false)).toBe(false);
  });

  test("repo-local engine block without auto_approve keeps the global value", () => {
    writeGlobal("true");
    writeFileSync(gatesPath, "engine:\n  max_concurrent_agents: 3\n", "utf-8");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);
  });

  test("resolveRepoConfig layers repo-local and CLI values over the base config", () => {
    writeGlobal("true");
    const baseConfig = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
    const resolveRepo = (autoApprove?: boolean) =>
      resolveRepoConfig(baseConfig, repoRoot, { cliOverrides: { autoApprove } }).engine
        .auto_approve;

    writeGates("false");
    expect(resolveRepo()).toBe(false);
    expect(resolveRepo(true)).toBe(true);
  });

  test("resolveAutoApprove ignores repo-local config for multi-repo runs", () => {
    writeGlobal("true");
    writeGates("false");
    expect(resolveAutoApprove({ globalConfigPath, repoRoot, isMultiRepo: true })).toBe(true);

    writeGlobal("false");
    writeGates("true");
    expect(resolveAutoApprove({ globalConfigPath, repoRoot, isMultiRepo: true })).toBe(false);
  });

  test("resolveAutoApprove does not warn about a missing gates file", () => {
    writeGlobal("true");
    const originalWarn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      expect(resolveSingle()).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toEqual([]);
  });

  test("rejects non-boolean values from either config file", () => {
    writeGlobal('"yes"');
    expect(() => load()).toThrow(/Invalid global config .*engine\.auto_approve/);
    expect(() => resolveSingle()).toThrow(/Invalid global config .*engine\.auto_approve/);
    expect(resolveGlobalAutoApprove({ globalConfigPath })).toBe(false);

    writeGlobal("false");
    writeGates("1");
    expect(() => load()).toThrow(/Invalid repo gates config .*engine\.auto_approve/);
    expect(() => resolveSingle()).toThrow(/Invalid repo gates config .*engine\.auto_approve/);
  });

  test("resolveGlobalAutoApprove ignores unrelated invalid fields and unparsable YAML", () => {
    writeFileSync(
      globalConfigPath,
      "engine:\n  auto_approve: true\n  max_concurrent_agents: -1\n",
      "utf-8",
    );
    expect(resolveGlobalAutoApprove({ globalConfigPath })).toBe(true);

    writeFileSync(globalConfigPath, "roles:\n  builder:\n    max_turns: -5\n", "utf-8");
    expect(resolveGlobalAutoApprove({ globalConfigPath })).toBe(false);

    writeFileSync(globalConfigPath, "engine: [unclosed\n", "utf-8");
    expect(resolveGlobalAutoApprove({ globalConfigPath })).toBe(false);
  });
});

describe("engine.auto_pr", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-auto-pr-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    gatesPath = join(repoRoot, ".pato", "gates.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeGlobal(value: string) {
    writeFileSync(globalConfigPath, `engine:\n  auto_pr: ${value}\n`, "utf-8");
  }

  function writeGates(value: string) {
    writeFileSync(gatesPath, `engine:\n  auto_pr: ${value}\n`, "utf-8");
  }

  const load = (autoPr?: boolean) =>
    loadConfig({ globalConfigPath, repoRoot, cliOverrides: { autoPr }, warn: () => {} }).engine
      .auto_pr;

  const resolveSingle = (autoPr?: boolean) =>
    resolveAutoPr({ globalConfigPath, repoRoot, cliOverrides: { autoPr } });

  test("defaults to false when neither config file sets it", () => {
    expect(load()).toBe(false);
    expect(resolveSingle()).toBe(false);
    expect(resolveGlobalAutoPr({ globalConfigPath })).toBe(false);
  });

  test("applies global, then repo-local, then CLI override", () => {
    writeGlobal("true");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);

    writeGates("false");
    expect(load()).toBe(false);
    expect(resolveSingle()).toBe(false);
    expect(load(true)).toBe(true);
    expect(resolveSingle(true)).toBe(true);

    writeGlobal("false");
    writeGates("true");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);
    expect(load(false)).toBe(false);
    expect(resolveSingle(false)).toBe(false);
  });

  test("repo-local engine block without auto_pr keeps the global value", () => {
    writeGlobal("true");
    writeFileSync(gatesPath, "engine:\n  auto_approve: false\n", "utf-8");
    expect(load()).toBe(true);
    expect(resolveSingle()).toBe(true);
  });

  test("resolveRepoConfig layers repo-local and CLI values over the base config", () => {
    writeGlobal("true");
    const baseConfig = loadConfig({ globalConfigPath, repoRoot, warn: () => {} });
    const resolveRepo = (autoPr?: boolean) =>
      resolveRepoConfig(baseConfig, repoRoot, { cliOverrides: { autoPr }, warn: () => {} }).engine
        .auto_pr;

    // No gates file: base value is kept, CLI still wins.
    expect(resolveRepo()).toBe(true);
    expect(resolveRepo(false)).toBe(false);

    writeGates("false");
    expect(resolveRepo()).toBe(false);
    expect(resolveRepo(true)).toBe(true);
  });

  test("resolveAutoPr ignores repo-local config for multi-repo runs", () => {
    writeGlobal("true");
    writeGates("false");
    expect(resolveAutoPr({ globalConfigPath, repoRoot, isMultiRepo: true })).toBe(true);

    writeGlobal("false");
    writeGates("true");
    expect(resolveAutoPr({ globalConfigPath, repoRoot, isMultiRepo: true })).toBe(false);
  });

  test("resolveGlobalAutoPr ignores unrelated invalid fields", () => {
    writeFileSync(
      globalConfigPath,
      "engine:\n  auto_pr: true\n  max_concurrent_agents: -1\n",
      "utf-8",
    );
    expect(resolveGlobalAutoPr({ globalConfigPath })).toBe(true);
  });

  test("resolveGlobalAutoPr returns false for invalid values and unparsable YAML", () => {
    writeGlobal('"yes"');
    expect(resolveGlobalAutoPr({ globalConfigPath })).toBe(false);

    writeFileSync(globalConfigPath, "engine: [unclosed\n", "utf-8");
    expect(resolveGlobalAutoPr({ globalConfigPath })).toBe(false);
  });
});

describe("getDefaultGlobalConfigPath", () => {
  test("uses XDG_CONFIG_HOME when set, expanding a leading tilde", () => {
    expect(getDefaultGlobalConfigPath({ XDG_CONFIG_HOME: "/xdg/config" })).toBe(
      "/xdg/config/pato/config.yaml",
    );
    expect(getDefaultGlobalConfigPath({ XDG_CONFIG_HOME: "~/cfg" })).toBe(
      join(homedir(), "cfg", "pato", "config.yaml"),
    );
  });

  test("falls back to ~/.config when XDG_CONFIG_HOME is unset or blank", () => {
    const expected = join(homedir(), ".config", "pato", "config.yaml");
    expect(getDefaultGlobalConfigPath({})).toBe(expected);
    expect(getDefaultGlobalConfigPath({ XDG_CONFIG_HOME: "   " })).toBe(expected);
  });
});

describe("resolveGlobalRepoRoots", () => {
  let tempDir: string;
  let globalConfigPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-repo-roots-"));
    mkdirSync(join(tempDir, "pato"));
    globalConfigPath = join(tempDir, "pato", "config.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("expands tildes, resolves relative entries, and drops blanks", () => {
    writeFileSync(
      globalConfigPath,
      'repo_roots: ["~", " ~/src ", "  ", "../code", "/abs/repos"]\nengine: { max_concurrent_agents: nope }\n',
    );
    expect(resolveGlobalRepoRoots({ globalConfigPath, homeDir: "/home/duck" })).toEqual([
      "/home/duck",
      "/home/duck/src",
      join(tempDir, "code"),
      "/abs/repos",
    ]);
  });

  test("locates the config via XDG_CONFIG_HOME", () => {
    writeFileSync(globalConfigPath, "repo_roots: [/from/xdg]\n");
    expect(resolveGlobalRepoRoots({ env: { XDG_CONFIG_HOME: tempDir } })).toEqual(["/from/xdg"]);
  });

  test("returns [] for a missing file", () => {
    expect(resolveGlobalRepoRoots({ globalConfigPath })).toEqual([]);
  });

  test.each([
    ["an empty file", ""],
    ["no repo_roots", "engine: {}\n"],
    ["a non-array repo_roots", "repo_roots: /src\n"],
    ["non-string entries", "repo_roots: [1, 2]\n"],
    ["malformed YAML", "repo_roots: [unclosed\n"],
  ])("returns [] for %s", (_label, yaml) => {
    writeFileSync(globalConfigPath, yaml);
    expect(resolveGlobalRepoRoots({ globalConfigPath })).toEqual([]);
  });

  test("loadConfig accepts repo_roots", () => {
    writeFileSync(globalConfigPath, "repo_roots: [~/src]\n");
    expect(() => loadConfig({ globalConfigPath, repoRoot: tempDir, warn: () => {} })).not.toThrow();
  });
});

describe("engine.e2e_auto_heal", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoA: string;
  let repoB: string;
  let missingRepo: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-e2e-auto-heal-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    repoA = join(tempDir, "repo-a");
    repoB = join(tempDir, "repo-b");
    missingRepo = join(tempDir, "missing");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeGlobal(value: boolean) {
    writeFileSync(globalConfigPath, `engine:\n  e2e_auto_heal: ${value}\n`, "utf-8");
  }

  function writeGates(repoRoot: string, contents: string) {
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    writeFileSync(join(repoRoot, ".pato", "gates.yaml"), contents, "utf-8");
  }

  function writeRepo(repoRoot: string, value: boolean) {
    writeGates(repoRoot, `engine:\n  e2e_auto_heal: ${value}\n`);
  }

  const load = (repoRoot: string, e2eAutoHeal?: boolean) =>
    loadConfig({ globalConfigPath, repoRoot, cliOverrides: { e2eAutoHeal }, warn: () => {} });

  test("defaults to true when omitted from global and repo-local configs", () => {
    expect(load(missingRepo).engine.e2e_auto_heal).toBe(true);

    // Legacy files with engine blocks that predate the setting
    writeFileSync(globalConfigPath, "engine:\n  max_concurrent_agents: 3\n", "utf-8");
    writeGates(repoA, "engine:\n  max_concurrent_gates: 2\ne2e_gates:\n  - bun test\n");
    expect(load(repoA).engine.e2e_auto_heal).toBe(true);
    expect(resolveRepoConfig(load(missingRepo), repoA).engine.e2e_auto_heal).toBe(true);
  });

  test("applies global, then repo-local, in both directions", () => {
    writeGlobal(false);
    writeGates(repoA, "engine:\n  max_concurrent_agents: 3\n");
    expect(load(missingRepo).engine.e2e_auto_heal).toBe(false);
    expect(load(repoA).engine.e2e_auto_heal).toBe(false);
    writeRepo(repoB, true);
    expect(load(repoB).engine.e2e_auto_heal).toBe(true);

    writeGlobal(true);
    writeRepo(repoB, false);
    expect(load(repoB).engine.e2e_auto_heal).toBe(false);
  });

  test.each([true, false])("resolveRepoConfig isolates repos over global %p", (globalValue) => {
    writeGlobal(globalValue);
    writeRepo(repoA, !globalValue);
    writeGates(repoB, "e2e_gates:\n  - bun test\n");
    const baseConfig = load(missingRepo);

    const resolveRepo = (repoRoot: string) =>
      resolveRepoConfig(baseConfig, repoRoot, { warn: () => {} }).engine.e2e_auto_heal;

    expect(resolveRepo(repoA)).toBe(!globalValue);
    expect(resolveRepo(repoB)).toBe(globalValue);
    expect(resolveRepo(missingRepo)).toBe(globalValue);
    expect(baseConfig.engine.e2e_auto_heal).toBe(globalValue);
  });

  test.each([true, false])("CLI override %p beats global and repo-local values", (cliValue) => {
    writeGlobal(!cliValue);
    writeRepo(repoA, !cliValue);
    const baseConfig = load(missingRepo);
    expect(load(repoA, cliValue).engine.e2e_auto_heal).toBe(cliValue);

    const cliOverrides = { e2eAutoHeal: cliValue };
    expect(resolveRepoConfig(baseConfig, repoA, { cliOverrides }).engine.e2e_auto_heal).toBe(
      cliValue,
    );
    for (const inheritBaseGatesIfMissing of [true, false]) {
      for (const thinking of [undefined, "high" as const]) {
        const resolved = resolveRepoConfig(baseConfig, missingRepo, {
          cliOverrides: { ...cliOverrides, thinking },
          inheritBaseGatesIfMissing,
        });
        expect(resolved.engine.e2e_auto_heal).toBe(cliValue);
        expect(resolved.roles.builder.thinking).toBe(thinking);
      }
    }
    expect(baseConfig.engine.e2e_auto_heal).toBe(!cliValue);
  });
});

describe("chats config", () => {
  let tempDir: string;
  let globalConfigPath: string;
  let repoRoot: string;
  let gatesPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pato-chats-config-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
    repoRoot = join(tempDir, "repo");
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    gatesPath = join(repoRoot, ".pato", "gates.yaml");
    writeFileSync(
      globalConfigPath,
      `
roles:
  planner:
    model: test/planner
    thinking: high
    idle_timeout_sec: 100
`,
    );
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const addGlobalChats = () =>
    appendFileSync(
      globalConfigPath,
      `
chats:
  model: test/global-chat
  idle_timeout_sec: 200
  promote:
    model: test/global-promote
    thinking: low
`,
    );

  const writeRepoChats = () =>
    writeFileSync(
      gatesPath,
      `
chats:
  thinking: "off"
  promote:
    idle_timeout_sec: 400
`,
    );

  const load = (root: string | null = repoRoot) =>
    loadConfig({ globalConfigPath, repoRoot: root, warn: () => {} });

  const merged = {
    model: "test/global-chat",
    thinking: "off" as const,
    idle_timeout_sec: 200,
    promote: { model: "test/global-promote", thinking: "low" as const, idle_timeout_sec: 400 },
  };

  test("stays undefined and resolves to the planner when not configured", () => {
    const planner = { model: "test/planner", thinking: "high" as const, idleTimeoutSec: 100 };
    for (const config of [load(), resolveRepoConfig(load(null), repoRoot, { warn: () => {} })]) {
      expect(config.chats).toBeUndefined();
      expect(resolveChatConfig(config)).toEqual(planner);
      expect(resolveChatPromoteConfig(config)).toEqual(planner);
    }
  });

  test("loadConfig deep-merges global and repo-local chats", () => {
    addGlobalChats();
    writeRepoChats();
    expect(load().chats).toEqual(merged);
  });

  test("resolveRepoConfig deep-merges base and repo-local chats", () => {
    addGlobalChats();
    const base = load(null);
    const baseChats = structuredClone(base.chats);
    writeRepoChats();
    expect(resolveRepoConfig(base, repoRoot, { warn: () => {} }).chats).toEqual(merged);
    expect(base.chats).toEqual(baseChats);
  });

  test("resolveRepoConfig keeps base chats without repo-local chats", () => {
    addGlobalChats();
    const base = load(null);
    const resolve = () => resolveRepoConfig(base, repoRoot, { warn: () => {} }).chats;
    expect(resolve()).toEqual(base.chats);
    writeFileSync(gatesPath, "e2e_gates:\n  - bun test\n");
    expect(resolve()).toEqual(base.chats);
  });

  test("falls back chats.promote -> chats -> planner, field by field", () => {
    appendFileSync(
      globalConfigPath,
      "chats:\n  model: test/chat\n  promote:\n    idle_timeout_sec: 300\n",
    );
    const config = load();
    expect(resolveChatConfig(config)).toEqual({
      model: "test/chat",
      thinking: "high",
      idleTimeoutSec: 100,
    });
    expect(resolveChatPromoteConfig(config)).toEqual({
      model: "test/chat",
      thinking: "high",
      idleTimeoutSec: 300,
    });
  });

  test('explicit thinking "off" overrides higher fallback levels', () => {
    writeFileSync(gatesPath, 'chats:\n  thinking: "off"\n');
    expect(resolveChatConfig(load()).thinking).toBe("off");
    expect(resolveChatPromoteConfig(load()).thinking).toBe("off");

    writeFileSync(gatesPath, 'chats:\n  thinking: medium\n  promote:\n    thinking: "off"\n');
    expect(resolveChatConfig(load()).thinking).toBe("medium");
    expect(resolveChatPromoteConfig(load()).thinking).toBe("off");
  });

  test("rejects invalid chats settings", () => {
    writeFileSync(gatesPath, "chats:\n  promote:\n    idle_timeout_sec: 0\n");
    expect(() => load()).toThrow(/Invalid repo gates config .*chats\.promote\.idle_timeout_sec/);
  });
});
