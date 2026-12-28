import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DEFAULTS_CONFIG,
  DEFAULT_ENGINE_CONFIG,
  expandTilde,
  getDefaultRunsDir,
  loadConfig,
  loadWorkspaces,
  resolveRunsDir,
  resolveWorkspace,
  resolveWorkspacePaths,
} from "../src/config.ts";
import {
  RepoTargetSchema,
  RunStateSchema,
  TaskSchema,
  TasksFileSchema,
} from "../src/schemas.ts";

let savedLoomRunsDir: string | undefined;
let savedXdgStateHome: string | undefined;

beforeEach(() => {
  savedLoomRunsDir = process.env.LOOM_RUNS_DIR;
  savedXdgStateHome = process.env.XDG_STATE_HOME;
  delete process.env.LOOM_RUNS_DIR;
  delete process.env.XDG_STATE_HOME;
});

afterEach(() => {
  if (savedLoomRunsDir === undefined) {
    delete process.env.LOOM_RUNS_DIR;
  } else {
    process.env.LOOM_RUNS_DIR = savedLoomRunsDir;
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
    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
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

  test("keeps .loom/gates.yaml repo-local", () => {
    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
    writeFileSync(gatesPath, `gates:\n  "src/**":\n    - "bun test"\n`, "utf-8");

    const config = loadConfig({
      globalConfigPath,
      repoRoot,
      warn: () => {},
    });

    expect(config.gates).toEqual({ "src/**": ["bun test"] });
  });
});

describe("expandTilde", () => {
  test("expands ~ and ~/...", () => {
    expect(expandTilde("~")).toBe(homedir());
    expect(expandTilde("~/runs")).toBe(join(homedir(), "runs"));
    expect(expandTilde("~/.local/state/loom/runs")).toBe(
      join(homedir(), ".local", "state", "loom", "runs"),
    );
  });

  test("leaves other paths unchanged", () => {
    expect(expandTilde("/abs/path")).toBe("/abs/path");
    expect(expandTilde("relative/path")).toBe("relative/path");
    expect(expandTilde("~user/runs")).toBe("~user/runs");
  });
});

describe("getDefaultRunsDir", () => {
  test("defaults to ~/.local/state/loom/runs", () => {
    expect(getDefaultRunsDir({})).toBe(
      resolve(join(homedir(), ".local", "state"), "loom", "runs"),
    );
  });

  test("uses custom XDG_STATE_HOME", () => {
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "/custom/state" })).toBe(
      resolve("/custom/state", "loom", "runs"),
    );
  });

  test("treats empty or whitespace XDG_STATE_HOME as unset", () => {
    const expected = resolve(join(homedir(), ".local", "state"), "loom", "runs");
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "" })).toBe(expected);
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "   " })).toBe(expected);
  });

  test("expands tilde in XDG_STATE_HOME", () => {
    expect(getDefaultRunsDir({ XDG_STATE_HOME: "~/custom-state" })).toBe(
      resolve(join(homedir(), "custom-state"), "loom", "runs"),
    );
  });
});

describe("resolveRunsDir", () => {
  let tempDir: string;
  let globalConfigPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "loom-runs-dir-test-"));
    globalConfigPath = join(tempDir, "config.yaml");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("falls back to default XDG state path when nothing is configured", () => {
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "loom", "runs"),
    );
  });

  test("uses XDG_STATE_HOME when nothing else is configured", () => {
    expect(
      resolveRunsDir({ globalConfigPath, env: { XDG_STATE_HOME: "/xdg/state" } }),
    ).toBe(resolve("/xdg/state", "loom", "runs"));
  });

  test("uses engine.runs_dir from config.yaml with tilde expansion", () => {
    writeFileSync(
      globalConfigPath,
      `engine:\n  runs_dir: "~/from-config"\n`,
      "utf-8",
    );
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
    writeFileSync(
      globalConfigPath,
      `engine:\n  runs_dir: "~/from-config"\n`,
      "utf-8",
    );
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "~/from-option",
        env: { XDG_STATE_HOME: "/xdg/state" },
      }),
    ).toBe(resolve(join(homedir(), "from-option")));
  });

  test("LOOM_RUNS_DIR env var takes precedence over everything", () => {
    writeFileSync(
      globalConfigPath,
      `engine:\n  runs_dir: "~/from-config"\n`,
      "utf-8",
    );
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "~/from-option",
        env: {
          LOOM_RUNS_DIR: "~/from-env",
          XDG_STATE_HOME: "/xdg/state",
        },
      }),
    ).toBe(resolve(join(homedir(), "from-env")));
  });

  test("ignores empty/whitespace LOOM_RUNS_DIR and configuredRunsDir", () => {
    expect(
      resolveRunsDir({
        globalConfigPath,
        configuredRunsDir: "   ",
        env: { LOOM_RUNS_DIR: "  ", XDG_STATE_HOME: "/xdg/state" },
      }),
    ).toBe(resolve("/xdg/state", "loom", "runs"));
  });

  test("handles missing and invalid config files gracefully", () => {
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "loom", "runs"),
    );
    writeFileSync(globalConfigPath, `engine:\n  max_concurrent_agents: -1\n`, "utf-8");
    expect(resolveRunsDir({ globalConfigPath, env: {} })).toBe(
      resolve(join(homedir(), ".local", "state"), "loom", "runs"),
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
    expect(
      TasksFileSchema.safeParse({ ...baseTasks, repo_root: "/tmp/repo" }).success,
    ).toBe(true);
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
    expect(
      RunStateSchema.safeParse({ ...baseState, repo_root: "/tmp/repo" }).success,
    ).toBe(true);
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
    tempDir = mkdtempSync(join(tmpdir(), "loom-workspaces-test-"));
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
    expect(() =>
      loadConfig({ globalConfigPath, repoRoot, warn: () => {} }),
    ).toThrow(/Invalid global config/);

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

    expect(RepoTargetSchema.safeParse({ ...repoTarget, path: "relative/api" }).success).toBe(
      false,
    );
    expect(
      RepoTargetSchema.safeParse({ ...repoTarget, path: "relative/api" }).error?.issues[0]
        ?.message,
    ).toContain("absolute path");
    expect(
      RepoTargetSchema.safeParse({ ...repoTarget, base_branch: "" }).success,
    ).toBe(false);
    expect(
      RepoTargetSchema.safeParse({ ...repoTarget, feature_branch: "" }).success,
    ).toBe(false);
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
      tasks: [
        { id: "t1", title: "Mobile", instructions: "Do mobile", repo: "mobile" },
      ],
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
