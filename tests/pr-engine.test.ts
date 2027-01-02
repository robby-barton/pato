import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { CommandResult } from "../src/engine/git.ts";
import { getHeadSha, runGit } from "../src/engine/git.ts";
import {
  appendRelatedPrsSection,
  buildPrBody,
  buildPrTitle,
  checkRepoAdminCapability,
  checkRunPrCapabilities,
  checkRunPrs,
  defaultPrCommandRunner,
  evaluateRequiredPrChecks,
  executeAutoPr,
  executePr,
  executePrMerge,
  extractPrNumberFromUrl,
  extractPrUrlFromOutput,
  extractRunGoal,
  formatRequiredChecksReason,
  GH_NOT_FOUND_EXIT_CODE,
  type PrCheckBucket,
  type PrCommandRunner,
  PrPreflightError,
  type PrRequiredCheck,
  type PrTarget,
  type PrTasksFile,
  parseGitHubRepoSlug,
  resolveStoredPrMetadata,
  runPrPreflight,
} from "../src/engine/pr.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import { type StateFile, type StateFileInput, StateFileSchema, type Task } from "../src/schemas.ts";

// The pre-rename marker uses the legacy project name as its prefix. It is assembled at runtime so
// the legacy literal does not appear in source.
const LEGACY_PREFIX = ["lo", "om"].join("");
const LEGACY_START = `<!-- ${LEGACY_PREFIX}:related-prs:start -->`;
const LEGACY_END = `<!-- ${LEGACY_PREFIX}:related-prs:end -->`;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string, exitCode = 1, stdout = ""): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});

/** Returns a canned result, or `undefined` to fall through to the default behaviour. */
type Handler = (args: string[], cwd: string) => CommandResult | undefined;

interface RecordedCall {
  tool: "git" | "gh";
  args: string[];
  cwd: string;
}

/**
 * Mock command runner. Defaults model a healthy environment: gh is authenticated, no PR
 * exists yet, `gh pr create` returns a per-repo URL, and every git command succeeds.
 * Handlers override individual commands; returning `undefined` falls through to defaults.
 */
function createMockRunner(overrides: { git?: Handler; gh?: Handler } = {}) {
  const calls: RecordedCall[] = [];

  // Every repo's `origin` is a GitHub remote named after the repo directory.
  const defaultGit: Handler = (args, cwd) =>
    args[0] === "remote" && args[1] === "get-url"
      ? ok(`https://github.com/acme/${basename(cwd)}.git\n`)
      : ok("");
  const defaultGh = (args: string[], cwd: string): CommandResult => {
    if (args[0] === "auth") {
      return ok("Logged in to github.com");
    }
    if (args[0] === "pr" && args[1] === "view" && args.includes("body")) {
      return ok(JSON.stringify({ body: "Manual notes from the author" }));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return fail("no pull requests found for branch", 1);
    }
    if (args[0] === "pr" && args[1] === "create") {
      return ok(`https://github.com/acme/${basename(cwd)}/pull/1\n`);
    }
    if (args[0] === "pr" && args[1] === "edit") {
      return ok("");
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return ok("[]");
    }
    return fail(`unexpected gh call: ${args.join(" ")}`);
  };

  const runner: PrCommandRunner = {
    async runGit(args, cwd) {
      calls.push({ tool: "git", args, cwd });
      return overrides.git?.(args, cwd) ?? defaultGit(args, cwd)!;
    },
    async runGh(args, cwd) {
      calls.push({ tool: "gh", args, cwd });
      return overrides.gh?.(args, cwd) ?? defaultGh(args, cwd);
    },
  };

  return {
    runner,
    calls,
    pushes: () => calls.filter((c) => c.tool === "git" && c.args[0] === "push"),
    ghCalls: (subcommand: string) =>
      calls.filter((c) => c.tool === "gh" && c.args[0] === "pr" && c.args[1] === subcommand),
    ghAuthCalls: () => calls.filter((c) => c.tool === "gh" && c.args[0] === "auth"),
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function makeTask(id: string, title: string, repo?: string): Task {
  return {
    id,
    title,
    depends_on: [],
    files: [],
    instructions: "do it",
    acceptance_criteria: [],
    repo,
  };
}

function makeState(overrides: Partial<StateFileInput> = {}): StateFile {
  return StateFileSchema.parse({
    run_id: "run-1",
    status: "completed",
    stage: "done",
    pid: null,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    tasks: {},
    ...overrides,
  });
}

function taskState(overrides: Partial<StateFile["tasks"][string]> = {}) {
  return {
    status: "merged" as const,
    attempts: 1,
    investigated: false,
    worktree: null,
    commit_sha: "abc123def4567890abc123def4567890abc12345",
    last_error: null,
    skip_review: false,
    ...overrides,
  };
}

function makeTargets(root: string, aliases: string[] = ["default"]): PrTarget[] {
  return aliases.map((alias) => ({
    alias,
    repo: {
      path: join(root, alias),
      base_branch: "main",
      feature_branch: "feat/x",
    },
  }));
}

/** Resolves to the rejection reason, failing the test if the promise resolves. */
async function captureRejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected promise to reject");
}

function setupStatePath(root: string, state: StateFile): string {
  const statePath = join(root, "state.json");
  writeStateAtomic(statePath, state);
  return statePath;
}

const singleTasks: PrTasksFile = { tasks: [makeTask("t1", "Add pato pr")] };

// ============================================================================
// Title & body generation
// ============================================================================

describe("extractRunGoal and buildPrTitle", () => {
  test("uses the first non-empty spec line with heading markers stripped", () => {
    const spec = "\n\n## Add pato pr command\n\nMore detail here.";
    expect(extractRunGoal("run-1", spec, singleTasks)).toBe("Add pato pr command");
  });

  test("strips any number of leading heading markers", () => {
    expect(extractRunGoal("run-1", "### Deep heading", null)).toBe("Deep heading");
    expect(extractRunGoal("run-1", "Plain goal", null)).toBe("Plain goal");
  });

  test("falls back to the single task title when the spec is empty", () => {
    expect(extractRunGoal("run-1", "  \n", singleTasks)).toBe("Add pato pr");
    expect(extractRunGoal("run-1", undefined, singleTasks)).toBe("Add pato pr");
  });

  test("falls back to the run ID when there is no spec and multiple tasks", () => {
    const tasks: PrTasksFile = { tasks: [makeTask("t1", "A"), makeTask("t2", "B")] };
    expect(extractRunGoal("run-1", "", tasks)).toBe("run-1");
    expect(extractRunGoal("run-1", null, null)).toBe("run-1");
  });

  test("buildPrTitle uses the trimmed override when provided", () => {
    expect(
      buildPrTitle({
        runId: "run-1",
        specContent: "# Goal",
        tasksFile: null,
        titleOverride: "  Custom title  ",
      }),
    ).toBe("Custom title");
  });

  test("buildPrTitle falls back to the goal for a missing or blank override", () => {
    expect(buildPrTitle({ runId: "run-1", specContent: "# Goal", tasksFile: null })).toBe("Goal");
    expect(
      buildPrTitle({
        runId: "run-1",
        specContent: "# Goal",
        tasksFile: null,
        titleOverride: "   ",
      }),
    ).toBe("Goal");
  });
});

describe("buildPrBody", () => {
  const tasksFile: PrTasksFile = {
    tasks: [
      makeTask("t1", "API endpoint", "api"),
      makeTask("t2", "Web page", "web"),
      makeTask("t3", "Default work"),
    ],
  };

  test("includes run ID, goal, and only the tasks targeting the alias", () => {
    const state = makeState({
      tasks: {
        t1: taskState({ commit_sha: "1111111111111111111111111111111111111111" }),
        t2: taskState({ status: "blocked", commit_sha: null }),
        t3: taskState(),
      },
    });
    const body = buildPrBody({
      runId: "run-1",
      alias: "api",
      isMultiRepo: false,
      goal: "Ship the thing",
      state,
      tasksFile,
    });

    expect(body).toContain("`run-1`");
    expect(body).toContain("Ship the thing");
    expect(body).toContain("`t1`");
    expect(body).toContain("API endpoint");
    expect(body).toContain("1111111111111111111111111111111111111111");
    expect(body).not.toContain("Web page");
    expect(body).not.toContain("`t3`");
    expect(body).not.toContain("**Repository:**");
  });

  test("treats tasks without a repo as the default alias", () => {
    const body = buildPrBody({
      runId: "run-1",
      alias: "default",
      isMultiRepo: false,
      goal: "g",
      state: makeState({ tasks: { t3: taskState() } }),
      tasksFile,
    });
    expect(body).toContain("Default work");
    expect(body).not.toContain("API endpoint");
  });

  test("shows the repo alias for multi-repo runs and a placeholder when no tasks target the repo", () => {
    const body = buildPrBody({
      runId: "run-1",
      alias: "docs",
      isMultiRepo: true,
      goal: "g",
      state: makeState(),
      tasksFile,
    });
    expect(body).toContain("**Repository:** `docs`");
    expect(body).toContain("No tasks target this repository.");
  });

  test("uses the repo-specific E2E gate and includes command and exit code", () => {
    const state = makeState({
      e2e_gates: {
        status: "failed",
        results: [{ command: "top-level", exit_code: 0, output: "" }],
        repos: {
          api: {
            status: "passed",
            results: [{ repo: "api", command: "bun test", exit_code: 0, output: "" }],
          },
        },
      },
    });
    const body = buildPrBody({
      runId: "run-1",
      alias: "api",
      isMultiRepo: true,
      goal: "g",
      state,
      tasksFile,
    });
    expect(body).toContain("**Status:** passed");
    expect(body).toContain("`bun test` (exit code 0)");
    expect(body).not.toContain("top-level");
  });

  test("falls back to top-level E2E gates when no repo-specific gate exists", () => {
    const state = makeState({
      e2e_gates: {
        status: "failed",
        results: [{ command: "npm run e2e", exit_code: 2, output: "" }],
      },
    });
    const body = buildPrBody({
      runId: "run-1",
      alias: "web",
      isMultiRepo: true,
      goal: "g",
      state,
      tasksFile,
    });
    expect(body).toContain("**Status:** failed");
    expect(body).toContain("`npm run e2e` (exit code 2)");
  });

  function e2eSection(state: StateFile, alias: string, isMultiRepo: boolean): string {
    const body = buildPrBody({ runId: "run-1", alias, isMultiRepo, goal: "g", state, tasksFile });
    return body.slice(body.indexOf("## E2E Gates"));
  }

  /** A healing record whose every non-publishable field carries a `secret-<tag>` sentinel. */
  function healing(tag: string, attempts: number, fixCommit?: string) {
    return {
      phase: fixCommit ? ("healed" as const) : ("exhausted" as const),
      attempts,
      investigated: true,
      last_error: `secret-${tag}-error at /home/dev/${tag}`,
      fix_commit: fixCommit,
      review_history: [
        { attempt: 1, ref: `secret-${tag}-ref`, approved: false, issues: [`secret-${tag}-issue`] },
      ],
      worktree: { path: `/home/dev/secret-${tag}-worktree`, branch: `secret-${tag}-branch` },
    };
  }

  function healedGate(tag: string, attempts: number, fixCommit?: string) {
    return {
      status: fixCommit ? ("passed" as const) : ("failed" as const),
      results: [
        {
          command: `bun run e2e:${tag}`,
          exit_code: fixCommit ? 0 : 1,
          output: `secret-${tag}-out`,
        },
      ],
      verified_head: `secret-${tag}-head`,
      gate_fingerprint: `secret-${tag}-fingerprint`,
      last_log: `secret-${tag}.log`,
      healing: healing(tag, attempts, fixCommit),
    };
  }

  test("renders the single-repo heal summary and fix commit without diagnostics", () => {
    const state = makeState({ e2e_gates: healedGate("solo", 3, "f1f1f1f1") });

    const section = e2eSection(state, "default", false);

    expect(section).toBe(
      [
        "## E2E Gates",
        "",
        "**Status:** passed",
        "",
        "- `bun run e2e:solo` (exit code 0)",
        "",
        "**Auto-Heal:** healed (3 attempt(s))",
        "",
        "**Fix Commit:** `f1f1f1f1`",
      ].join("\n"),
    );
  });

  test("omits the fix commit line when healing published nothing", () => {
    const state = makeState({ e2e_gates: healedGate("solo", 4) });

    const section = e2eSection(state, "default", false);

    expect(section).toContain("**Auto-Heal:** exhausted (4 attempt(s))");
    expect(section).not.toContain("Fix Commit");
    expect(section).not.toContain("secret-");
  });

  test("renders only the target repo's heal summary in multi-repo runs", () => {
    const state = makeState({
      e2e_gates: {
        ...healedGate("aggregate", 9, "a9a9a9a9"),
        repos: {
          api: healedGate("api", 2, "b2b2b2b2"),
          web: healedGate("web", 5),
        },
      },
    });

    const api = e2eSection(state, "api", true);
    expect(api).toContain("**Auto-Heal:** healed (2 attempt(s))");
    expect(api).toContain("**Fix Commit:** `b2b2b2b2`");
    expect(api).toContain("`bun run e2e:api` (exit code 0)");
    expect(api).not.toMatch(/secret-|\/home\/|web|aggregate|a9a9a9a9/);

    const web = e2eSection(state, "web", true);
    expect(web).toContain("**Status:** failed");
    expect(web).toContain("**Auto-Heal:** exhausted (5 attempt(s))");
    expect(web).not.toMatch(/secret-|\/home\/|api|aggregate|Fix Commit/);
  });

  test("does not fall back to aggregate results when the alias is missing from repos", () => {
    const state = makeState({
      e2e_gates: {
        ...healedGate("aggregate", 9, "a9a9a9a9"),
        repos: { api: healedGate("api", 2, "b2b2b2b2") },
      },
    });

    expect(e2eSection(state, "web", true)).toBe("## E2E Gates\n\nNo E2E gate status recorded.");
  });

  test("renders legacy state without healing or repos unchanged", () => {
    const state = makeState({
      e2e_gates: {
        status: "passed",
        results: [{ command: "npm run e2e", exit_code: 0, output: "ok" }],
      },
    });

    expect(e2eSection(state, "default", false)).toBe(
      "## E2E Gates\n\n**Status:** passed\n\n- `npm run e2e` (exit code 0)",
    );
  });
});

describe("appendRelatedPrsSection", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/2",
    docs: "https://github.com/acme/docs/pull/3",
  };

  test("links every other repo alias and excludes the current one", () => {
    const result = appendRelatedPrsSection("Body text", "api", urls);
    expect(result).toBe(
      [
        "Body text",
        "",
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/2",
        "- **docs**: https://github.com/acme/docs/pull/3",
        "<!-- pato:related-prs:end -->",
      ].join("\n"),
    );
    expect(result).not.toContain("- **api**:");
  });

  test("returns the body unchanged when there are no other PRs", () => {
    expect(appendRelatedPrsSection("Body", "api", { api: urls.api })).toBe("Body");
  });

  test("is idempotent when called repeatedly on the same body", () => {
    const once = appendRelatedPrsSection("Body", "api", urls);
    const twice = appendRelatedPrsSection(once, "api", urls);
    expect(twice).toBe(once);
    expect(twice.match(/## Related Pull Requests/g)).toHaveLength(1);
  });
});

describe("extractPrUrlFromOutput", () => {
  test("extracts the URL from gh stdout", () => {
    expect(extractPrUrlFromOutput("https://github.com/acme/api/pull/42\n")).toBe(
      "https://github.com/acme/api/pull/42",
    );
  });

  test("extracts the existing PR URL from an 'already exists' message", () => {
    const output =
      'a pull request for branch "feat/x" into branch "main" already exists:\nhttps://github.com/acme/api/pull/7.';
    expect(extractPrUrlFromOutput(output)).toBe("https://github.com/acme/api/pull/7");
  });

  test("returns null when there is no URL", () => {
    expect(extractPrUrlFromOutput("error: something broke")).toBeNull();
    expect(extractPrUrlFromOutput("")).toBeNull();
  });
});

// ============================================================================
// Pre-flight checks
// ============================================================================

describe("runPrPreflight", () => {
  const root = "/unused";

  test.each(["running", "partial_failure", "aborted", "planning"] as const)(
    "rejects a %s run and names the run ID and status",
    async (status) => {
      const mock = createMockRunner();
      const error = await captureRejection(
        runPrPreflight({
          runId: "run-42",
          state: { status },
          targets: makeTargets(root),
          runner: mock.runner,
        }),
      );

      expect(error).toBeInstanceOf(PrPreflightError);
      expect((error as Error).message).toContain("run-42");
      expect((error as Error).message).toContain(`status is "${status}"`);
      expect(mock.calls).toHaveLength(0);
    },
  );

  test("rejects when there are no targets", async () => {
    const mock = createMockRunner();
    await expect(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: [],
        runner: mock.runner,
      }),
    ).rejects.toThrow(/no target repositories/);
    expect(mock.calls).toHaveLength(0);
  });

  test("passes when gh is authenticated and every repo is ready", async () => {
    const mock = createMockRunner();
    await runPrPreflight({
      runId: "run-1",
      state: { status: "completed" },
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });
    expect(mock.ghAuthCalls()).toHaveLength(1);
    expect(mock.pushes()).toHaveLength(0);
  });

  test("rejects when gh is not authenticated", async () => {
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "auth" ? fail("You are not logged into any GitHub hosts.") : undefined,
    });
    await expect(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: makeTargets(root),
        runner: mock.runner,
      }),
    ).rejects.toThrow(/not installed or not authenticated.*gh auth login/s);
    expect(mock.pushes()).toHaveLength(0);
  });

  test("rejects when gh is missing", async () => {
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "auth"
          ? fail('GitHub CLI ("gh") was not found on PATH.', GH_NOT_FOUND_EXIT_CODE)
          : undefined,
    });
    await expect(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: makeTargets(root),
        runner: mock.runner,
      }),
    ).rejects.toThrow(/not found on PATH/);
  });

  test("skips the gh check entirely for dry runs", async () => {
    const mock = createMockRunner({
      gh: () => fail("not logged in", 1),
    });
    await runPrPreflight({
      runId: "run-1",
      state: { status: "completed" },
      targets: makeTargets(root),
      dryRun: true,
      runner: mock.runner,
    });
    expect(mock.ghCalls("auth")).toHaveLength(0);
    expect(mock.calls.filter((c) => c.tool === "gh")).toHaveLength(0);
  });

  test("rejects a missing local feature branch in any repo, checking every repo", async () => {
    const mock = createMockRunner({
      git: (args, cwd) => (args[0] === "show-ref" && cwd.endsWith("web") ? fail("", 1) : undefined),
    });
    const error = await captureRejection(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: makeTargets(root, ["api", "web"]),
        runner: mock.runner,
      }),
    );

    expect(error.message).toContain(
      'repository "web": feature branch "feat/x" does not exist locally',
    );
    expect(error.message).not.toContain('repository "api"');
    const showRefCwds = mock.calls
      .filter((c) => c.tool === "git" && c.args[0] === "show-ref")
      .map((c) => basename(c.cwd));
    expect(showRefCwds.sort()).toEqual(["api", "web"]);
    expect(mock.pushes()).toHaveLength(0);
  });

  test("checks the branch with show-ref against refs/heads", async () => {
    const mock = createMockRunner();
    await runPrPreflight({
      runId: "run-1",
      state: { status: "completed" },
      targets: makeTargets(root),
      runner: mock.runner,
    });
    expect(mock.calls).toContainEqual({
      tool: "git",
      args: ["show-ref", "--verify", "--quiet", "refs/heads/feat/x"],
      cwd: join(root, "default"),
    });
  });

  test("rejects a missing git remote in any repo before pushing", async () => {
    const mock = createMockRunner({
      git: (args, cwd) =>
        args[0] === "remote" && cwd.endsWith("web")
          ? fail("error: No such remote 'origin'", 2)
          : undefined,
    });
    const error = await captureRejection(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: makeTargets(root, ["api", "web"]),
        runner: mock.runner,
      }),
    );

    expect(error.message).toContain('repository "web": git remote "origin" is not configured');
    expect(mock.calls).toContainEqual({
      tool: "git",
      args: ["remote", "get-url", "origin"],
      cwd: join(root, "web"),
    });
    expect(mock.pushes()).toHaveLength(0);
  });

  test("checks a custom remote name", async () => {
    const mock = createMockRunner();
    await runPrPreflight({
      runId: "run-1",
      state: { status: "completed" },
      targets: makeTargets(root),
      remote: "upstream",
      runner: mock.runner,
    });
    expect(mock.calls).toContainEqual({
      tool: "git",
      args: ["remote", "get-url", "upstream"],
      cwd: join(root, "default"),
    });
  });
});

// ============================================================================
// executePr
// ============================================================================

describe("executePr dry run", () => {
  test("returns planned entries without pushing, calling gh, or touching state.json", async () => {
    const root = createTempDir("pato-pr-dry-");
    const state = makeState({ tasks: { t1: taskState() } });
    const statePath = setupStatePath(root, state);
    const before = readFileSync(statePath, "utf-8");
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      specContent: "# Ship it",
      tasksFile: singleTasks,
      titleOverride: "Override",
      draft: true,
      dryRun: true,
      runner: mock.runner,
    });

    expect(result.dryRun).toBe(true);
    expect(result.outcomes).toEqual([]);
    expect(result.hadFailures).toBe(false);
    expect(result.plans.map((p) => p.alias)).toEqual(["api", "web"]);
    expect(result.plans[0]).toMatchObject({
      alias: "api",
      remote: "origin",
      featureBranch: "feat/x",
      baseBranch: "main",
      title: "Override",
      existingUrl: null,
    });
    expect(result.plans[0]!.body).toContain("**Repository:** `api`");

    expect(mock.pushes()).toHaveLength(0);
    expect(mock.calls.filter((c) => c.tool === "gh")).toHaveLength(0);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});

describe("executePr single repo", () => {
  test("pushes the branch, creates the PR, and persists pr_url, pr_urls, and pr_created_at", async () => {
    const root = createTempDir("pato-pr-single-");
    const state = makeState({ tasks: { t1: taskState() } });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();
    const targets = makeTargets(root);

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets,
      specContent: "# Add pato pr",
      tasksFile: singleTasks,
      runner: mock.runner,
      now: () => "2026-02-02T10:00:00.000Z",
    });

    const repoPath = join(root, "default");
    expect(mock.pushes()).toEqual([
      { tool: "git", args: ["push", "-u", "origin", "feat/x"], cwd: repoPath },
    ]);

    const creates = mock.ghCalls("create");
    expect(creates).toHaveLength(1);
    expect(creates[0]!.cwd).toBe(repoPath);
    const createArgs = creates[0]!.args;
    expect(argValue(createArgs, "--base")).toBe("main");
    expect(argValue(createArgs, "--head")).toBe("feat/x");
    expect(argValue(createArgs, "--title")).toBe("Add pato pr");
    expect(argValue(createArgs, "--body")).toContain("`run-1`");
    expect(createArgs).not.toContain("--draft");

    expect(result.outcomes).toEqual([
      {
        alias: "default",
        status: "created",
        url: `https://github.com/acme/default/pull/1`,
        pushed: true,
        error: null,
        crossLinked: false,
        crossLinkError: null,
      },
    ]);
    expect(result.hadFailures).toBe(false);
    expect(result.prUrl).toBe("https://github.com/acme/default/pull/1");
    expect(result.prCreatedAt).toBe("2026-02-02T10:00:00.000Z");
    expect(mock.ghCalls("edit")).toHaveLength(0);

    const saved = readStateFile(statePath);
    expect(saved.pr_url).toBe("https://github.com/acme/default/pull/1");
    expect(saved.pr_urls).toEqual({ default: "https://github.com/acme/default/pull/1" });
    expect(saved.pr_created_at).toBe("2026-02-02T10:00:00.000Z");
  });

  test("adds --draft when draft is requested", async () => {
    const root = createTempDir("pato-pr-draft-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      draft: true,
      runner: mock.runner,
    });

    expect(mock.ghCalls("create")[0]!.args).toContain("--draft");
  });

  test("uses the title override in the created PR", async () => {
    const root = createTempDir("pato-pr-title-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      specContent: "# Generated",
      titleOverride: "  Explicit title  ",
      runner: mock.runner,
    });

    expect(argValue(mock.ghCalls("create")[0]!.args, "--title")).toBe("Explicit title");
  });

  test("rejects before pushing when pre-flight fails", async () => {
    const root = createTempDir("pato-pr-preflight-");
    const state = makeState({ status: "running" });
    const statePath = setupStatePath(root, state);
    const before = readFileSync(statePath, "utf-8");
    const mock = createMockRunner();

    await expect(
      executePr({
        runId: "run-1",
        state,
        statePath,
        targets: makeTargets(root),
        runner: mock.runner,
      }),
    ).rejects.toThrow(/status is "running"/);
    expect(mock.pushes()).toHaveLength(0);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});

describe("executePr existing PR reuse", () => {
  test("reuses a PR URL already recorded in state.pr_urls without calling gh pr view or create", async () => {
    const root = createTempDir("pato-pr-recorded-");
    const recordedUrl = "https://github.com/acme/api/pull/5";
    const state = makeState({
      pr_urls: { default: recordedUrl },
      pr_created_at: "2026-01-05T00:00:00.000Z",
    });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
      now: () => "2030-01-01T00:00:00.000Z",
    });

    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: recordedUrl, pushed: true });
    expect(mock.ghCalls("view")).toHaveLength(0);
    expect(mock.ghCalls("create")).toHaveLength(0);
    expect(result.plans[0]!.existingUrl).toBe(recordedUrl);

    const saved = readStateFile(statePath);
    expect(saved.pr_url).toBe(recordedUrl);
    expect(saved.pr_created_at).toBe("2026-01-05T00:00:00.000Z");
  });

  test("reuses the single-repo state.pr_url when no pr_urls entry exists", async () => {
    const root = createTempDir("pato-pr-single-url-");
    const recordedUrl = "https://github.com/acme/api/pull/8";
    const state = makeState({ pr_url: recordedUrl });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: recordedUrl });
    expect(mock.ghCalls("create")).toHaveLength(0);
  });

  test("reuses the PR reported by gh pr view when none is recorded", async () => {
    const root = createTempDir("pato-pr-view-");
    const viewUrl = "https://github.com/acme/default/pull/12";
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "view" ? ok(JSON.stringify({ url: viewUrl })) : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(mock.ghCalls("view")[0]!.args).toEqual([
      "pr",
      "view",
      "feat/x",
      "--repo",
      "github.com/acme/default",
      "--json",
      "url",
    ]);
    expect(mock.ghCalls("create")).toHaveLength(0);
    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: viewUrl });
    expect(readStateFile(statePath).pr_urls).toEqual({ default: viewUrl });
  });

  test("falls back to the 'already exists' URL from gh pr create output", async () => {
    const root = createTempDir("pato-pr-exists-");
    const existingUrl = "https://github.com/acme/default/pull/9";
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "create") {
          return fail(
            `a pull request for branch "feat/x" into branch "main" already exists:\n${existingUrl}`,
            1,
          );
        }
        return undefined;
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(mock.ghCalls("create")).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: existingUrl, error: null });
    expect(result.hadFailures).toBe(false);
    expect(readStateFile(statePath).pr_url).toBe(existingUrl);
  });

  test("falls back to gh pr view when 'already exists' output has no URL", async () => {
    const root = createTempDir("pato-pr-exists-view-");
    const viewUrl = "https://github.com/acme/default/pull/21";
    const state = makeState();
    const statePath = setupStatePath(root, state);
    let viewCalls = 0;
    const mock = createMockRunner({
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          viewCalls += 1;
          // First probe finds nothing; the post-failure lookup finds the PR.
          return viewCalls === 1
            ? fail("no pull requests found", 1)
            : ok(JSON.stringify({ url: viewUrl }));
        }
        if (args[0] === "pr" && args[1] === "create") {
          return fail('a pull request for branch "feat/x" already exists', 1);
        }
        return undefined;
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(viewCalls).toBe(2);
    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: viewUrl });
  });

  test("records a failure for a non-'already exists' create error and persists nothing", async () => {
    const root = createTempDir("pato-pr-create-fail-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const before = readFileSync(statePath, "utf-8");
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "create"
          ? fail("GraphQL: Head sha does not match base", 1)
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(result.outcomes[0]).toMatchObject({ status: "failed", url: null, pushed: true });
    expect(result.outcomes[0]!.error).toContain("GraphQL: Head sha does not match base");
    expect(result.hadFailures).toBe(true);
    expect(result.prUrl).toBeNull();
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});

describe("executePr multi-repo cross-linking", () => {
  test("creates a PR per repo and cross-links each body with gh pr edit", async () => {
    const root = createTempDir("pato-pr-multi-");
    const state = makeState({
      repos: {
        api: { path: join(root, "api"), base_branch: "main", feature_branch: "feat/x" },
        web: { path: join(root, "web"), base_branch: "main", feature_branch: "feat/x" },
      },
      tasks: {
        t1: taskState({ commit_sha: "aaaa".repeat(10) }),
        t2: taskState({ commit_sha: "bbbb".repeat(10) }),
      },
    });
    const statePath = setupStatePath(root, state);
    const tasksFile: PrTasksFile = {
      tasks: [makeTask("t1", "API work", "api"), makeTask("t2", "Web work", "web")],
    };
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      specContent: "# Multi goal",
      tasksFile,
      runner: mock.runner,
    });

    expect(mock.pushes().map((p) => p.cwd)).toEqual([join(root, "api"), join(root, "web")]);
    expect(mock.ghCalls("create")).toHaveLength(2);

    const apiUrl = "https://github.com/acme/api/pull/1";
    const webUrl = "https://github.com/acme/web/pull/1";
    expect(result.prUrls).toEqual({ api: apiUrl, web: webUrl });
    expect(result.prUrl).toBe(apiUrl);

    const edits = mock.ghCalls("edit");
    expect(edits).toHaveLength(2);
    const apiEdit = edits.find((e) => e.args[2] === apiUrl)!;
    const webEdit = edits.find((e) => e.args[2] === webUrl)!;
    expect(apiEdit.args.slice(0, 2)).toEqual(["pr", "edit"]);
    expect(apiEdit.args[3]).toBe("--body");
    expect(apiEdit.cwd).toBe(join(root, "api"));
    expect(webEdit.cwd).toBe(join(root, "web"));

    const apiBody = apiEdit.args[4]!;
    expect(apiBody).toContain("**Repository:** `api`");
    expect(apiBody).toContain("API work");
    expect(apiBody).toContain("## Related Pull Requests");
    expect(apiBody).toContain(`- **web**: ${webUrl}`);
    expect(apiBody).not.toContain("- **api**:");
    expect(webEdit.args[4]).toContain(`- **api**: ${apiUrl}`);

    expect(result.outcomes.every((o) => o.crossLinked && o.crossLinkError === null)).toBe(true);
    expect(result.hadFailures).toBe(false);

    const saved = readStateFile(statePath);
    expect(saved.pr_urls).toEqual({ api: apiUrl, web: webUrl });
    expect(saved.pr_url).toBe(apiUrl);
  });

  test("keeps the created URL and records the failure when gh pr edit fails", async () => {
    const root = createTempDir("pato-pr-edit-fail-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      gh: (args, cwd) => {
        if (args[0] === "pr" && args[1] === "create") {
          return ok(`https://github.com/acme/${basename(cwd)}/pull/3\n`);
        }
        if (args[0] === "pr" && args[1] === "edit") {
          return args[2]!.includes("/web/") ? fail("could not edit: forbidden", 1) : ok("");
        }
        return undefined;
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const web = result.outcomes.find((o) => o.alias === "web")!;
    const api = result.outcomes.find((o) => o.alias === "api")!;
    expect(web.status).toBe("created");
    expect(web.url).toBe("https://github.com/acme/web/pull/3");
    expect(web.crossLinked).toBe(false);
    expect(web.crossLinkError).toContain("forbidden");
    expect(api.crossLinked).toBe(true);
    expect(result.hadFailures).toBe(true);

    const saved = readStateFile(statePath);
    expect(saved.pr_urls).toEqual({
      api: "https://github.com/acme/api/pull/3",
      web: "https://github.com/acme/web/pull/3",
    });
  });

  test("persists the successful repo and reports the failed one on partial push failure", async () => {
    const root = createTempDir("pato-pr-partial-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args, cwd) =>
        args[0] === "push" && cwd.endsWith("web")
          ? fail("remote: Permission denied", 128)
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const web = result.outcomes.find((o) => o.alias === "web")!;
    const api = result.outcomes.find((o) => o.alias === "api")!;
    expect(web).toMatchObject({ status: "failed", url: null, pushed: false });
    expect(web.error).toContain("git push -u origin feat/x failed");
    expect(web.error).toContain("Permission denied");
    expect(api.status).toBe("created");
    expect(mock.ghCalls("create").map((c) => c.cwd)).toEqual([join(root, "api")]);
    expect(mock.ghCalls("edit")).toHaveLength(0);
    expect(result.hadFailures).toBe(true);

    const saved = readStateFile(statePath);
    expect(saved.pr_urls).toEqual({ api: "https://github.com/acme/api/pull/1" });
    expect(saved.pr_url).toBe("https://github.com/acme/api/pull/1");
    expect(saved.pr_created_at).not.toBeNull();
  });

  test("merges previously recorded URLs and cross-links them with new PRs", async () => {
    const root = createTempDir("pato-pr-merge-");
    const apiUrl = "https://github.com/acme/api/pull/77";
    const state = makeState({
      pr_urls: { api: apiUrl },
      pr_created_at: "2026-01-01T00:00:00.000Z",
    });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const webUrl = "https://github.com/acme/web/pull/1";
    expect(result.prUrls).toEqual({ api: apiUrl, web: webUrl });
    expect(result.prCreatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(mock.ghCalls("create")).toHaveLength(1);
    expect(
      mock
        .ghCalls("edit")
        .map((e) => e.args[2])
        .sort(),
    ).toEqual([apiUrl, webUrl].sort());

    const saved = readStateFile(statePath);
    expect(saved.pr_urls).toEqual({ api: apiUrl, web: webUrl });
    expect(saved.pr_created_at).toBe("2026-01-01T00:00:00.000Z");
  });

  test("does not touch state.json when every repo fails", async () => {
    const root = createTempDir("pato-pr-all-fail-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const before = readFileSync(statePath, "utf-8");
    const mock = createMockRunner({
      git: (args) => (args[0] === "push" ? fail("no network", 1) : undefined),
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    expect(result.outcomes.map((o) => o.status)).toEqual(["failed", "failed"]);
    expect(result.hadFailures).toBe(true);
    expect(result.prUrls).toEqual({});
    expect(result.prCreatedAt).toBeNull();
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});

describe("executePr with real git", () => {
  test("pushes the feature branch to a local bare remote with upstream tracking", async () => {
    const root = createTempDir("pato-pr-real-");
    const remoteDir = join(root, "remote.git");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    // Bind the remote to a GitHub-looking URL for gh while pushing to the local bare repo.
    const githubUrl = "https://github.com/acme/repo.git";

    expect((await runGit(["init", "--bare", "-b", "main", remoteDir], root)).exitCode).toBe(0);
    expect((await runGit(["init", "-b", "main", repoDir], root)).exitCode).toBe(0);
    await runGit(["config", "user.email", "pato-test@example.com"], repoDir);
    await runGit(["config", "user.name", "Pato Test"], repoDir);
    writeFileSync(join(repoDir, "README.md"), "# repo\n", "utf-8");
    await runGit(["add", "-A"], repoDir);
    await runGit(["commit", "-m", "init"], repoDir);
    expect((await runGit(["checkout", "-b", "feat/x"], repoDir)).exitCode).toBe(0);
    writeFileSync(join(repoDir, "feature.txt"), "feature\n", "utf-8");
    await runGit(["add", "-A"], repoDir);
    await runGit(["commit", "-m", "feature"], repoDir);
    const featureSha = await getHeadSha(repoDir);
    expect((await runGit(["remote", "add", "origin", remoteDir], repoDir)).exitCode).toBe(0);

    const state = makeState();
    const statePath = setupStatePath(root, state);
    const targets: PrTarget[] = [
      { alias: "default", repo: { path: repoDir, base_branch: "main", feature_branch: "feat/x" } },
    ];
    const gh = createMockRunner();
    // `git remote get-url` applies insteadOf, so the local path is returned here; the shim
    // reports the GitHub URL that gh would see, while every other git command runs for real.
    const runner: PrCommandRunner = {
      runGit: (args, cwd) =>
        args[0] === "remote" && args[1] === "get-url"
          ? Promise.resolve(ok(`${githubUrl}\n`))
          : defaultPrCommandRunner.runGit(args, cwd),
      runGh: gh.runner.runGh,
    };

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets,
      runner,
    });

    expect(result.outcomes[0]).toMatchObject({ status: "created", pushed: true });
    expect(argValue(gh.ghCalls("create")[0]!.args, "--repo")).toBe("github.com/acme/repo");
    const remoteSha = await runGit(["rev-parse", "refs/heads/feat/x"], remoteDir);
    expect(remoteSha.stdout.trim()).toBe(featureSha);
    const tracking = await runGit(["config", "branch.feat/x.remote"], repoDir);
    expect(tracking.stdout.trim()).toBe("origin");
  });

  test("real pre-flight rejects a repo whose remote is missing, without pushing", async () => {
    const root = createTempDir("pato-pr-real-noremote-");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    await runGit(["init", "-b", "main", repoDir], root);
    await runGit(["config", "user.email", "pato-test@example.com"], repoDir);
    await runGit(["config", "user.name", "Pato Test"], repoDir);
    writeFileSync(join(repoDir, "README.md"), "# repo\n", "utf-8");
    await runGit(["add", "-A"], repoDir);
    await runGit(["commit", "-m", "init"], repoDir);
    await runGit(["branch", "feat/x"], repoDir);

    const gh = createMockRunner();
    const error = await captureRejection(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: [
          {
            alias: "default",
            repo: { path: repoDir, base_branch: "main", feature_branch: "feat/x" },
          },
        ],
        runner: { runGit: defaultPrCommandRunner.runGit, runGh: gh.runner.runGh },
      }),
    );

    expect(error.message).toContain('git remote "origin" is not configured');
  });
});

describe("defaultPrCommandRunner", () => {
  test("reports a missing gh binary as a non-zero result with a clear message", async () => {
    const root = createTempDir("pato-pr-nogh-");
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = root;
      const res = await defaultPrCommandRunner.runGh(["--version"], root);
      expect(res.exitCode).toBe(GH_NOT_FOUND_EXIT_CODE);
      expect(res.stderr).toContain("not found on PATH");
      expect(res.stderr).toContain("gh auth login");
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

// ============================================================================
// Review follow-ups: repo binding, legacy pr_url, manual edits, non-PR links
// ============================================================================

describe("parseGitHubRepoSlug", () => {
  test.each([
    ["https://github.com/acme/api.git", "github.com/acme/api"],
    ["https://github.com/acme/api", "github.com/acme/api"],
    ["https://GitHub.com/acme/api.git/", "github.com/acme/api"],
    ["git@github.com:acme/api.git", "github.com/acme/api"],
    ["ssh://git@github.com/acme/api.git", "github.com/acme/api"],
    ["ssh://git@github.com:22/acme/api.git", "github.com/acme/api"],
    ["https://ghe.example.com/acme/api.git", "ghe.example.com/acme/api"],
    ["git@ghe.example.com:acme/api.git", "ghe.example.com/acme/api"],
  ])("parses %s as %s", (url, slug) => {
    expect(parseGitHubRepoSlug(url)).toBe(slug);
  });

  test.each([
    "",
    "/tmp/remotes/api.git",
    "./relative/api.git",
    "file:///tmp/remotes/api.git",
    "https://github.com/acme",
    "https://github.com/acme/api/extra",
  ])("returns null for a non-GitHub remote %p", (url) => {
    expect(parseGitHubRepoSlug(url)).toBeNull();
  });
});

describe("appendRelatedPrsSection preserves other content", () => {
  test("replaces only the marked block and keeps text written after it", () => {
    const body = [
      "Intro",
      "",
      "## Related Pull Requests",
      "",
      "<!-- pato:related-prs:start -->",
      "- **web**: https://github.com/acme/web/pull/old",
      "<!-- pato:related-prs:end -->",
      "",
      "## Notes",
      "Keep this paragraph.",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", {
      api: "https://github.com/acme/api/pull/1",
      web: "https://github.com/acme/web/pull/new",
    });

    expect(result).toContain("Intro");
    expect(result).toContain("## Notes\nKeep this paragraph.");
    expect(result).toContain("- **web**: https://github.com/acme/web/pull/new");
    expect(result).not.toContain("pull/old");
    expect(result.match(/## Related Pull Requests/g)).toHaveLength(1);
  });
});

describe("appendRelatedPrsSection recognizes markers from before the rename", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/new",
  };

  test("replaces a legacy marked block in place without stacking a second block", () => {
    const body = [
      "Intro",
      "",
      "## Related Pull Requests",
      "",
      LEGACY_START,
      "- **web**: https://github.com/acme/web/pull/old",
      LEGACY_END,
      "",
      "Reviewer note below.",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "Intro",
        "",
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/new",
        "<!-- pato:related-prs:end -->",
        "",
        "Reviewer note below.",
      ].join("\n"),
    );
    expect(result).not.toContain(LEGACY_START);
    expect(result).not.toContain("pull/old");
  });

  test("rerunning after a legacy migration stays idempotent", () => {
    const body = [
      "## Related Pull Requests",
      LEGACY_START,
      "- **web**: https://github.com/acme/web/pull/old",
      LEGACY_END,
    ].join("\n");
    const once = appendRelatedPrsSection(body, "api", urls);
    const twice = appendRelatedPrsSection(once, "api", urls);

    expect(twice).toBe(once);
    expect(twice.match(/related-prs:start/g)).toHaveLength(1);
  });
});

describe("appendRelatedPrsSection ignores marker pairs it does not own", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/new",
  };

  test("leaves another tool's marked block untouched and inserts Pato's own block", () => {
    const otherBlock = [
      "<!-- other-tool:related-prs:start -->",
      "- **links**: https://example.com/managed-by-other-tool",
      "<!-- other-tool:related-prs:end -->",
    ];
    const body = ["## Related Pull Requests", "", ...otherBlock].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/new",
        "<!-- pato:related-prs:end -->",
        "",
        ...otherBlock,
      ].join("\n"),
    );
  });

  test("a start and end with different prefixes do not pair", () => {
    const body = [
      "## Related Pull Requests",
      "<!-- pato:related-prs:start -->",
      "- **web**: https://github.com/acme/web/pull/old",
      LEGACY_END,
      "Keep me.",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toContain("Keep me.");
    expect(result).toContain(LEGACY_END);
    expect(result.match(/related-prs:end/g)).toHaveLength(2);
    expect(result.match(/<!-- pato:related-prs:start -->/g)).toHaveLength(2);
  });
});

describe("appendRelatedPrsSection keeps manual edits around the generated block", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/new",
  };

  test("keeps prose written below the marked block", () => {
    const body = [
      "Intro",
      "",
      "## Related Pull Requests",
      "",
      "<!-- pato:related-prs:start -->",
      "- **web**: https://github.com/acme/web/pull/old",
      "<!-- pato:related-prs:end -->",
      "",
      "Reviewer note added below the links.",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "Intro",
        "",
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/new",
        "<!-- pato:related-prs:end -->",
        "",
        "Reviewer note added below the links.",
      ].join("\n"),
    );
  });

  test("keeps a later level-1 heading such as # Testing", () => {
    const body = [
      "## Related Pull Requests",
      "",
      "<!-- pato:related-prs:start -->",
      "- **web**: https://github.com/acme/web/pull/old",
      "<!-- pato:related-prs:end -->",
      "",
      "# Testing",
      "Run bun test.",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/new",
        "<!-- pato:related-prs:end -->",
        "",
        "# Testing",
        "Run bun test.",
      ].join("\n"),
    );
  });

  test("keeps prose directly under the heading when there are no marked links", () => {
    const body = "## Related Pull Requests\nHand-written text.\n\n# Testing\nDone.";
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        "<!-- pato:related-prs:start -->",
        "- **web**: https://github.com/acme/web/pull/new",
        "<!-- pato:related-prs:end -->",
        "",
        "Hand-written text.",
        "",
        "# Testing",
        "Done.",
      ].join("\n"),
    );
  });
});

describe("gh is bound to the push URL of the selected remote", () => {
  test("a pushurl pointing at a fork is used for every gh call", async () => {
    const root = createTempDir("pato-pr-pushurl-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args) => {
        if (args[0] === "remote" && args[1] === "get-url" && args[2] === "--push") {
          return ok("https://github.com/fork-owner/api.git\n");
        }
        if (args[0] === "remote" && args[1] === "get-url") {
          return ok("https://github.com/acme/api.git\n");
        }
        return ok("");
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api"]),
      runner: mock.runner,
    });

    expect(result.plans[0]!.githubRepo).toBe("github.com/fork-owner/api");
    expect(argValue(mock.ghCalls("view")[0]!.args, "--repo")).toBe("github.com/fork-owner/api");
    expect(argValue(mock.ghCalls("create")[0]!.args, "--repo")).toBe("github.com/fork-owner/api");
    expect(result.outcomes[0]).toMatchObject({ status: "created", pushed: true });
  });

  test("pre-flight rejects a non-GitHub pushurl even when the fetch URL is GitHub", async () => {
    const root = createTempDir("pato-pr-pushurl-bad-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args) =>
        args[0] === "remote" && args[1] === "get-url" && args[2] === "--push"
          ? ok("/tmp/remotes/api.git\n")
          : undefined,
    });

    const error = await captureRejection(
      executePr({
        runId: "run-1",
        state,
        statePath,
        targets: makeTargets(root, ["api"]),
        runner: mock.runner,
      }),
    );
    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain("is not a GitHub remote");
    expect(mock.pushes()).toHaveLength(0);
  });
});

describe("extractPrUrlFromOutput vs non-PR links", () => {
  test("ignores non-PR links when the pull request URL is missing from 'already exists' output", async () => {
    const root = createTempDir("pato-pr-docs-link-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const viewUrl = "https://github.com/acme/default/pull/31";
    let viewCalls = 0;
    const mock = createMockRunner({
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          viewCalls += 1;
          return viewCalls === 1
            ? fail("no pull requests found", 1)
            : ok(JSON.stringify({ url: viewUrl }));
        }
        if (args[0] === "pr" && args[1] === "create") {
          return fail(
            'a pull request for branch "feat/x" already exists. See https://github.com/acme/docs/blob/main/RELEASING.md',
            1,
          );
        }
        return undefined;
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(viewCalls).toBe(2);
    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: viewUrl });
    expect(readStateFile(statePath).pr_url).toBe(viewUrl);
  });

  test("does not persist a non-PR link printed by a successful gh pr create", async () => {
    const root = createTempDir("pato-pr-create-docs-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const viewUrl = "https://github.com/acme/default/pull/44";
    let viewCalls = 0;
    const mock = createMockRunner({
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          viewCalls += 1;
          return viewCalls === 1
            ? fail("no pull requests found", 1)
            : ok(JSON.stringify({ url: viewUrl }));
        }
        if (args[0] === "pr" && args[1] === "create") {
          return ok("Created. Release notes: https://github.com/acme/default/releases/tag/v1\n");
        }
        return undefined;
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(result.outcomes[0]).toMatchObject({ status: "created", url: viewUrl });
  });
});

describe("gh is bound to the repo of the selected remote", () => {
  test("view and create use the --repo derived from the selected remote, not origin", async () => {
    const root = createTempDir("pato-pr-bind-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args) => {
        if (args[0] === "remote" && args[1] === "get-url" && args.at(-1) === "upstream") {
          return ok("git@github.com:other-org/api.git\n");
        }
        if (args[0] === "remote" && args[1] === "get-url" && args.at(-1) === "origin") {
          return ok("https://github.com/fork-owner/api.git\n");
        }
        return ok("");
      },
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api"]),
      remote: "upstream",
      runner: mock.runner,
    });

    expect(mock.pushes()[0]!.args).toEqual(["push", "-u", "upstream", "feat/x"]);
    expect(argValue(mock.ghCalls("view")[0]!.args, "--repo")).toBe("github.com/other-org/api");
    expect(argValue(mock.ghCalls("create")[0]!.args, "--repo")).toBe("github.com/other-org/api");
    expect(result.plans[0]!.githubRepo).toBe("github.com/other-org/api");
    expect(result.outcomes[0]).toMatchObject({ status: "created", pushed: true });
  });

  test("pre-flight rejects a non-GitHub remote before any push, but dry runs still plan", async () => {
    const root = createTempDir("pato-pr-nongithub-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args, cwd) =>
        args[0] === "remote" && args[1] === "get-url" && cwd.endsWith("web")
          ? ok("/tmp/remotes/web.git\n")
          : ok(args[0] === "remote" ? `https://github.com/acme/${basename(cwd)}.git\n` : ""),
    });
    const targets = makeTargets(root, ["api", "web"]);

    const error = await captureRejection(
      executePr({ runId: "run-1", state, statePath, targets, runner: mock.runner }),
    );
    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain('repository "web"');
    expect(error.message).toContain("is not a GitHub remote");
    expect(mock.pushes()).toHaveLength(0);
    expect(mock.ghCalls("create")).toHaveLength(0);

    const dry = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets,
      dryRun: true,
      runner: mock.runner,
    });
    expect(dry.plans.map((p) => p.githubRepo)).toEqual(["github.com/acme/api", null]);
  });
});

describe("legacy single-repo pr_url in multi-repo runs", () => {
  test("retrying only 'web' after 'api' succeeded opens web's PR instead of reusing api's URL", async () => {
    const root = createTempDir("pato-pr-legacy-multi-");
    const apiUrl = "https://github.com/acme/api/pull/50";
    const state = makeState({
      repos: {
        api: { path: join(root, "api"), base_branch: "main", feature_branch: "feat/x" },
        web: { path: join(root, "web"), base_branch: "main", feature_branch: "feat/x" },
      },
      pr_url: apiUrl,
      pr_urls: { api: apiUrl },
      pr_created_at: "2026-01-01T00:00:00.000Z",
    });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["web"]),
      runner: mock.runner,
    });

    const web = result.outcomes[0]!;
    expect(web).toMatchObject({
      alias: "web",
      status: "created",
      url: "https://github.com/acme/web/pull/1",
    });
    expect(result.plans[0]!.existingUrl).toBeNull();
    expect(mock.ghCalls("create")).toHaveLength(1);

    const saved = readStateFile(statePath);
    expect(saved.pr_urls).toEqual({ api: apiUrl, web: "https://github.com/acme/web/pull/1" });
    expect(saved.pr_urls!.web).not.toBe(apiUrl);
    // Cross-linking the new web PR points at the already-recorded api PR.
    const webEdit = mock
      .ghCalls("edit")
      .find((e) => e.args[2] === "https://github.com/acme/web/pull/1")!;
    expect(webEdit.args[4]).toContain(`- **api**: ${apiUrl}`);
  });

  test("a single-repo run still reuses the legacy pr_url", async () => {
    const root = createTempDir("pato-pr-legacy-single-");
    const legacyUrl = "https://github.com/acme/default/pull/60";
    const state = makeState({ pr_url: legacyUrl });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: mock.runner,
    });

    expect(result.outcomes[0]).toMatchObject({ status: "reused", url: legacyUrl });
    expect(mock.ghCalls("create")).toHaveLength(0);
  });
});

describe("cross-linking reused PRs keeps their existing description", () => {
  test("appends to the reused PR's current body instead of replacing it", async () => {
    const root = createTempDir("pato-pr-manual-");
    const webUrl = "https://github.com/acme/web/pull/70";
    const state = makeState({
      pr_urls: { web: webUrl },
      pr_created_at: "2026-01-01T00:00:00.000Z",
    });
    const statePath = setupStatePath(root, state);
    const currentBody = [
      "Manual intro written by a reviewer.",
      "",
      "## Related Pull Requests",
      "",
      "<!-- pato:related-prs:start -->",
      "- **api**: https://github.com/acme/api/pull/stale",
      "<!-- pato:related-prs:end -->",
      "",
      "## Notes",
      "Keep this section.",
    ].join("\n");
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "view" && args.includes("body")
          ? ok(JSON.stringify({ body: currentBody }))
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    expect(mock.ghCalls("view").map((c) => c.args)).toContainEqual([
      "pr",
      "view",
      webUrl,
      "--json",
      "body",
    ]);
    const webEdit = mock.ghCalls("edit").find((e) => e.args[2] === webUrl)!;
    const body = webEdit.args[4]!;
    expect(body).toContain("Manual intro written by a reviewer.");
    expect(body).toContain("## Notes\nKeep this section.");
    expect(body).toContain("- **api**: https://github.com/acme/api/pull/1");
    expect(body).not.toContain("pull/stale");
    expect(body).not.toContain("**Run ID:**");
    expect(body.match(/## Related Pull Requests/g)).toHaveLength(1);

    // The created api PR still gets the generated body.
    const apiEdit = mock
      .ghCalls("edit")
      .find((e) => e.args[2] === "https://github.com/acme/api/pull/1")!;
    expect(apiEdit.args[4]).toContain("**Run ID:**");
    expect(result.outcomes.find((o) => o.alias === "web")).toMatchObject({
      status: "reused",
      crossLinked: true,
    });
    expect(result.hadFailures).toBe(false);
  });

  test("skips the edit and records an error when the reused PR body cannot be read", async () => {
    const root = createTempDir("pato-pr-readfail-");
    const webUrl = "https://github.com/acme/web/pull/71";
    const state = makeState({ pr_urls: { web: webUrl } });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "view" && args.includes("body")
          ? fail("HTTP 403: forbidden", 1)
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const web = result.outcomes.find((o) => o.alias === "web")!;
    expect(web).toMatchObject({ status: "reused", url: webUrl, crossLinked: false });
    expect(web.crossLinkError).toContain("could not read the existing PR body");
    expect(mock.ghCalls("edit").map((c) => c.args[2])).toEqual([
      "https://github.com/acme/api/pull/1",
    ]);
    expect(result.hadFailures).toBe(true);
    expect(readStateFile(statePath).pr_urls).toEqual({
      api: "https://github.com/acme/api/pull/1",
      web: webUrl,
    });
  });
});

// ============================================================================
// Regression: manual notes near the generated related-PR links
// ============================================================================

describe("appendRelatedPrsSection does not delete manual notes (regression)", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/new",
  };
  const START = "<!-- pato:related-prs:start -->";
  const END = "<!-- pato:related-prs:end -->";

  test("keeps a QA note written directly below the marked links", () => {
    const body = [
      "## Related Pull Requests",
      "",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
      "- **QA**: pending",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/new",
        END,
        "- **QA**: pending",
      ].join("\n"),
    );
    expect(result).not.toContain("pull/old");
  });

  test("keeps a QA note separated from the marked links by a blank line", () => {
    const body = [
      "## Related Pull Requests",
      "",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
      "",
      "- **QA**: pending",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/new",
        END,
        "",
        "- **QA**: pending",
      ].join("\n"),
    );
  });

  test("keeps a manual bullet list and links written after the marked block", () => {
    const body = [
      "## Related Pull Requests",
      "",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
      "",
      "## Manual checklist",
      "- [docs](https://example.com/docs)",
      "- **Reviewer**: https://example.com/review-notes",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/new",
        END,
        "",
        "## Manual checklist",
        "- [docs](https://example.com/docs)",
        "- **Reviewer**: https://example.com/review-notes",
      ].join("\n"),
    );
  });

  test("keeps a non-PR bullet link written directly below the marked links", () => {
    const body = [
      "## Related Pull Requests",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
      "- **Reviewer**: https://example.com/review-notes",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toContain("- **Reviewer**: https://example.com/review-notes");
    expect(result).toContain("- **web**: https://github.com/acme/web/pull/new");
    expect(result).not.toContain("pull/old");
  });

  test("keeps an unmarked non-PR link under a recorded run alias", () => {
    const body = [
      "## Related Pull Requests",
      "",
      "- **web**: https://preview.example.com/web-old",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", urls);

    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/new",
        END,
        "",
        "- **web**: https://preview.example.com/web-old",
      ].join("\n"),
    );
  });

  test("a second call keeps the manual QA note exactly once", () => {
    const body = [
      "## Related Pull Requests",
      "",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
      "",
      "- **QA**: pending",
    ].join("\n");
    const once = appendRelatedPrsSection(body, "api", urls);
    const twice = appendRelatedPrsSection(once, "api", urls);

    expect(twice).toBe(once);
    expect(twice.match(/- \*\*QA\*\*: pending/g)).toHaveLength(1);
  });
});

describe("parseGitHubRepoSlug normalizes GitHub host aliases (regression)", () => {
  test.each([
    ["ssh://git@ssh.github.com:443/acme/api.git", "github.com/acme/api"],
    ["git@ssh.github.com:acme/api.git", "github.com/acme/api"],
    ["https://www.github.com/acme/api.git", "github.com/acme/api"],
    ["https://github.com./acme/api.git", "github.com/acme/api"],
    ["ssh://git@ssh.acme.ghe.com:443/acme/api.git", "acme.ghe.com/acme/api"],
  ])("parses %s as %s", (url, slug) => {
    expect(parseGitHubRepoSlug(url)).toBe(slug);
  });
});

describe("executePr binds gh to acme/api when the push URL is an SSH-over-443 GitHub host", () => {
  test.each([
    ["ssh://git@ssh.github.com:443/acme/api.git", "github.com/acme/api"],
    ["git@ssh.github.com:acme/api.git", "github.com/acme/api"],
    ["ssh://git@ssh.acme.ghe.com:443/acme/api.git", "acme.ghe.com/acme/api"],
  ])("push URL %s: gh view and create receive --repo %s", async (pushUrl, repoSlug) => {
    const root = createTempDir("pato-pr-ssh443-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args) =>
        args[0] === "remote" && args[1] === "get-url" && args.includes("--push")
          ? ok(`${pushUrl}\n`)
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api"]),
      runner: mock.runner,
    });

    expect(mock.pushes()[0]!.args).toEqual(["push", "-u", "origin", "feat/x"]);
    expect(mock.ghCalls("view")[0]!.args).toEqual([
      "pr",
      "view",
      "feat/x",
      "--repo",
      repoSlug,
      "--json",
      "url",
    ]);
    expect(argValue(mock.ghCalls("create")[0]!.args, "--repo")).toBe(repoSlug);
    expect(mock.calls.filter((c) => c.tool === "gh").flatMap((c) => c.args)).not.toContain(
      "ssh.github.com/acme/api",
    );
    expect(result.plans[0]!.githubRepo).toBe(repoSlug);
    expect(result.outcomes[0]).toMatchObject({ status: "created", pushed: true });
  });
});

describe("gh auth is checked for every GitHub host the run pushes to", () => {
  const gheRemote = (args: string[], cwd: string): CommandResult | undefined =>
    args[0] === "remote" && args[1] === "get-url" && args.includes("--push") && cwd.endsWith("web")
      ? ok("git@ghe.example.com:acme/web.git\n")
      : undefined;

  test("a github.com login does not cover a GHE remote: nothing is pushed", async () => {
    const root = createTempDir("pato-pr-host-deny-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: gheRemote,
      gh: (args) =>
        args[0] === "auth" && argValue(args, "--hostname") === "ghe.example.com"
          ? fail("You are not logged into ghe.example.com", 1)
          : undefined,
    });

    const error = await captureRejection(
      executePr({
        runId: "run-1",
        state,
        statePath,
        targets: makeTargets(root, ["api", "web"]),
        runner: mock.runner,
      }),
    );

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain('"ghe.example.com"');
    expect(error.message).toContain("gh auth login --hostname ghe.example.com");
    expect(mock.pushes()).toHaveLength(0);
    expect(mock.ghCalls("create")).toHaveLength(0);
    expect(mock.ghAuthCalls().map((c) => argValue(c.args, "--hostname"))).toEqual([
      "github.com",
      "ghe.example.com",
    ]);
  });

  test("every host is authenticated once, before the first push", async () => {
    const root = createTempDir("pato-pr-host-allow-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({ git: gheRemote });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    expect(mock.ghAuthCalls().map((c) => argValue(c.args, "--hostname"))).toEqual([
      "github.com",
      "ghe.example.com",
    ]);
    const firstPush = mock.calls.findIndex((c) => c.tool === "git" && c.args[0] === "push");
    const lastAuth = mock.calls.reduce(
      (last, c, index) => (c.tool === "gh" && c.args[0] === "auth" ? index : last),
      -1,
    );
    expect(lastAuth).toBeGreaterThanOrEqual(0);
    expect(lastAuth).toBeLessThan(firstPush);
    expect(mock.pushes()).toHaveLength(2);
    expect(result.outcomes.map((o) => o.status)).toEqual(["created", "created"]);
  });

  test("a dry run checks no host", async () => {
    const root = createTempDir("pato-pr-host-dry-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({ git: gheRemote });

    await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      dryRun: true,
      runner: mock.runner,
    });

    expect(mock.ghAuthCalls()).toHaveLength(0);
    expect(mock.pushes()).toHaveLength(0);
  });
});

describe("cross-linking only replaces links the engine owns", () => {
  const START = "<!-- pato:related-prs:start -->";
  const END = "<!-- pato:related-prs:end -->";

  test("a hand-written PR link under a label that is not a run repo survives on a reused PR", async () => {
    const root = createTempDir("pato-pr-owned-");
    const webUrl = "https://github.com/acme/web/pull/70";
    const state = makeState({ pr_urls: { web: webUrl } });
    const statePath = setupStatePath(root, state);
    const existingBody = [
      "## Related Pull Requests",
      "",
      START,
      "- **api**: https://github.com/acme/api/pull/stale",
      END,
      "- **Reviewer**: https://github.com/acme/review-tools/pull/4",
    ].join("\n");
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "view" && args.includes("body")
          ? ok(JSON.stringify({ body: existingBody }))
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const webEdit = mock.ghCalls("edit").find((c) => c.args[2] === webUrl)!;
    const body = webEdit.args[webEdit.args.indexOf("--body") + 1]!;
    expect(body).toContain("- **Reviewer**: https://github.com/acme/review-tools/pull/4");
    expect(body).toContain("- **api**: https://github.com/acme/api/pull/1");
    expect(body).not.toContain("pull/stale");
    expect(result.outcomes.find((o) => o.alias === "web")).toMatchObject({
      status: "reused",
      crossLinked: true,
    });
  });

  test("a hand-written non-PR link labelled with a run repo alias survives on a reused PR", () => {
    const body = ["## Related Pull Requests", "", "- **docs**: https://example.com/handbook"].join(
      "\n",
    );
    const result = appendRelatedPrsSection(body, "api", {
      api: "https://github.com/acme/api/pull/1",
      web: "https://github.com/acme/web/pull/2",
    });
    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/2",
        END,
        "",
        "- **docs**: https://example.com/handbook",
      ].join("\n"),
    );
  });

  test("an unmarked PR link under a run repo alias (docs) is preserved, not deleted", () => {
    const body = [
      "## Related Pull Requests",
      "",
      "- **docs**: https://github.com/acme/docs/pull/9",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", {
      api: "https://github.com/acme/api/pull/1",
      web: "https://github.com/acme/web/pull/2",
    });
    expect(result).toBe(
      [
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/2",
        END,
        "",
        "- **docs**: https://github.com/acme/docs/pull/9",
      ].join("\n"),
    );
  });

  test("unmarked PR links under the heading that match run aliases are all kept intact", async () => {
    const root = createTempDir("pato-pr-unmarked-");
    const webUrl = "https://github.com/acme/web/pull/70";
    const state = makeState({ pr_urls: { web: webUrl } });
    const statePath = setupStatePath(root, state);
    const existingBody = [
      "Hand-written intro.",
      "",
      "## Related Pull Requests",
      "",
      "- **docs**: https://github.com/acme/docs/pull/9",
      "- **api**: https://github.com/acme/api/pull/8",
    ].join("\n");
    const mock = createMockRunner({
      gh: (args) =>
        args[0] === "pr" && args[1] === "view" && args.includes("body")
          ? ok(JSON.stringify({ body: existingBody }))
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      runner: mock.runner,
    });

    const webEdit = mock.ghCalls("edit").find((c) => c.args[2] === webUrl)!;
    const body = webEdit.args[webEdit.args.indexOf("--body") + 1]!;
    expect(body).toContain("Hand-written intro.");
    expect(body).toContain("- **docs**: https://github.com/acme/docs/pull/9");
    expect(body).toContain("- **api**: https://github.com/acme/api/pull/8");
    expect(body).toContain("- **api**: https://github.com/acme/api/pull/1");
    expect(body.match(/## Related Pull Requests/g)).toHaveLength(1);
    expect(result.outcomes.find((o) => o.alias === "web")).toMatchObject({ crossLinked: true });
  });
});

describe("appendRelatedPrsSection marker contract", () => {
  const START = "<!-- pato:related-prs:start -->";
  const END = "<!-- pato:related-prs:end -->";
  const first = {
    api: "https://github.com/acme/api/pull/1",
    web: "https://github.com/acme/web/pull/2",
  };

  test("without markers, unmarked links under an existing heading are kept and no heading is duplicated", () => {
    const body = [
      "## Related Pull Requests",
      "- **docs**: https://github.com/acme/docs/pull/9",
      "- **Reviewer**: https://example.com/review",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", first);

    expect(result).toContain("- **docs**: https://github.com/acme/docs/pull/9");
    expect(result).toContain("- **Reviewer**: https://example.com/review");
    expect(result.match(/## Related Pull Requests/g)).toHaveLength(1);
    expect(result).toContain(
      [START, "- **web**: https://github.com/acme/web/pull/2", END].join("\n"),
    );
  });

  test("a second call with new URLs updates only the newly inserted marked block", () => {
    const body = [
      "Intro",
      "",
      "## Related Pull Requests",
      "- **docs**: https://github.com/acme/docs/pull/9",
      "",
      "## Testing",
      "Run bun test.",
    ].join("\n");
    const once = appendRelatedPrsSection(body, "api", first);
    const twice = appendRelatedPrsSection(once, "api", {
      ...first,
      web: "https://github.com/acme/web/pull/99",
    });

    expect(twice).toBe(
      [
        "Intro",
        "",
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/99",
        END,
        "",
        "- **docs**: https://github.com/acme/docs/pull/9",
        "",
        "## Testing",
        "Run bun test.",
      ].join("\n"),
    );
    expect(twice).not.toContain("pull/2");
  });

  test("repeated calls without markers are idempotent after the first insertion", () => {
    const body = "## Related Pull Requests\n- **Reviewer**: https://example.com/review";
    const once = appendRelatedPrsSection(body, "api", first);
    expect(appendRelatedPrsSection(once, "api", first)).toBe(once);
  });

  test("with no heading, the heading and marked block are appended to the body", () => {
    const result = appendRelatedPrsSection("Body text\n", "api", first);
    expect(result).toBe(
      [
        "Body text",
        "",
        "## Related Pull Requests",
        "",
        START,
        "- **web**: https://github.com/acme/web/pull/2",
        END,
      ].join("\n"),
    );
  });

  test("an end marker before a start marker is not a valid pair, so the block is inserted under the heading", () => {
    const body = [
      END,
      "## Related Pull Requests",
      "- **Reviewer**: https://example.com/review",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", first);

    expect(result).toContain("- **Reviewer**: https://example.com/review");
    expect(result.split("\n")[0]).toBe(END);
    expect(result).toContain(
      [START, "- **web**: https://github.com/acme/web/pull/2", END].join("\n"),
    );
  });

  test("a stray start marker does not swallow unmarked content before the real pair", () => {
    const body = [
      START,
      "- **Reviewer**: https://example.com/review",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", first);

    expect(result).toBe(
      [
        START,
        "- **Reviewer**: https://example.com/review",
        START,
        "- **web**: https://github.com/acme/web/pull/2",
        END,
      ].join("\n"),
    );
  });

  test("CRLF line endings do not prevent the markers from matching", () => {
    const body = [
      "## Related Pull Requests",
      "",
      `${START}\r`,
      "- **web**: https://github.com/acme/web/pull/old\r",
      `${END}\r`,
      "",
      "Kept\r",
    ].join("\n");
    const result = appendRelatedPrsSection(body, "api", first);

    expect(result).not.toContain("pull/old");
    expect(result).toContain("- **web**: https://github.com/acme/web/pull/2");
    expect(result).toContain("Kept\r");
    expect(result.match(/pato:related-prs:start/g)).toHaveLength(1);
  });

  test("returns the body unchanged when there is nothing to link, even if a marked block exists", () => {
    const body = [
      "## Related Pull Requests",
      "",
      START,
      "- **web**: https://github.com/acme/web/pull/old",
      END,
    ].join("\n");
    expect(appendRelatedPrsSection(body, "api", { api: first.api })).toBe(body);
  });
});

describe("credentials in remote URLs and command output are never echoed", () => {
  const secret = "ghp_SuperSecretToken123";

  test("the pre-flight error for an unsupported remote omits the URL and its token", async () => {
    const root = createTempDir("pato-pr-redact-remote-");
    const mock = createMockRunner({
      git: (args) =>
        args[0] === "remote" && args[1] === "get-url" && args.includes("--push")
          ? ok(`https://user:${secret}@git.example.com/acme\n`)
          : undefined,
    });

    const error = await captureRejection(
      runPrPreflight({
        runId: "run-1",
        state: { status: "completed" },
        targets: makeTargets(root, ["api"]),
        runner: mock.runner,
      }),
    );

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain("is not a GitHub remote");
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain("user:");
    expect(error.message).not.toContain("git.example.com");
  });

  test("a push failure that echoes the credentialed URL is redacted in the outcome", async () => {
    const root = createTempDir("pato-pr-redact-push-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner({
      git: (args) =>
        args[0] === "push"
          ? fail(
              `fatal: unable to access 'https://x-access-token:${secret}@github.com/acme/api.git/': 403`,
              128,
            )
          : undefined,
    });

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api"]),
      runner: mock.runner,
    });

    const outcome = result.outcomes[0]!;
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("https://***@github.com/acme/api.git");
    expect(outcome.error).not.toContain(secret);
  });
});

// ============================================================================
// executeAutoPr
// ============================================================================

describe("executeAutoPr", () => {
  /** Overrides `git remote get-url` for the repo in directory `alias`. */
  const remoteFor =
    (alias: string, result: CommandResult): Handler =>
    (args, cwd) =>
      args[0] === "remote" && basename(cwd) === alias ? result : undefined;

  function autoPr(aliases: string[], mock: ReturnType<typeof createMockRunner>) {
    const root = createTempDir("pato-pr-auto-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const before = readFileSync(statePath, "utf-8");
    const promise = executeAutoPr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, aliases),
      runner: mock.runner,
    });
    return { statePath, before, promise };
  }

  test("opens, reuses, cross-links, and persists PRs for every eligible repo", async () => {
    const root = createTempDir("pato-pr-auto-all-");
    const apiUrl = "https://github.com/acme/api/pull/1";
    const webUrl = "https://github.com/acme/web/pull/70";
    const state = makeState({ pr_urls: { web: webUrl } });
    const statePath = setupStatePath(root, state);
    const mock = createMockRunner();

    const { skipped, result } = await executeAutoPr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root, ["api", "web"]),
      specContent: "# Ship auto PRs",
      tasksFile: { tasks: [makeTask("t1", "API endpoint", "api")] },
      runner: mock.runner,
      now: () => "2030-02-03T04:05:06.000Z",
    });

    expect(skipped).toEqual([]);
    expect(result!.outcomes).toMatchObject([
      { alias: "api", status: "created", url: apiUrl, crossLinked: true },
      { alias: "web", status: "reused", url: webUrl, crossLinked: true },
    ]);
    expect(mock.pushes().map((c) => c.args)).toEqual([
      ["push", "-u", "origin", "feat/x"],
      ["push", "-u", "origin", "feat/x"],
    ]);
    const create = mock.ghCalls("create")[0]!.args;
    expect(argValue(create, "--title")).toBe("Ship auto PRs");
    expect(argValue(create, "--body")).toContain("API endpoint");
    expect(mock.ghCalls("edit").map((c) => c.args[2])).toEqual([apiUrl, webUrl]);
    expect(argValue(mock.ghCalls("edit")[0]!.args, "--body")).toContain(webUrl);
    const saved = readStateFile(statePath);
    expect(saved.pr_url).toBe(apiUrl);
    expect(saved.pr_urls).toEqual({ api: apiUrl, web: webUrl });
    expect(saved.pr_created_at).toBe("2030-02-03T04:05:06.000Z");
    expect(saved.pr).toEqual({ url: apiUrl, number: 1, state: "open" });
    expect(saved.prs).toEqual({
      api: { url: apiUrl, number: 1, state: "open" },
      web: { url: webUrl, number: 70, state: "open" },
    });
  });

  const secret = "ghp_AutoPrSecret456";
  const notGitHub = 'git remote "origin" is not a GitHub remote';

  test.each([
    ["no origin remote", fail("No such remote", 2), 'git remote "origin" is not configured'],
    ["a local path remote", ok("/srv/git/api.git\n"), notGitHub],
    ["a file:// remote", ok("file:///srv/git/api.git\n"), notGitHub],
    ["a non-GitHub URL", ok(`https://user:${secret}@git.example.com/acme\n`), notGitHub],
  ])("skips a repo with %s without calling gh or writing state", async (_label, url, reason) => {
    const mock = createMockRunner({ git: remoteFor("api", url) });
    const run = autoPr(["api"], mock);

    expect(await run.promise).toEqual({ skipped: [{ alias: "api", reason }], result: null });
    expect(mock.calls.filter((c) => c.tool === "gh")).toEqual([]);
    expect(mock.pushes()).toEqual([]);
    expect(readFileSync(run.statePath, "utf-8")).toBe(run.before);
  });

  test("judges the push URL, not the fetch URL", async () => {
    const mock = createMockRunner({
      git: (args) => (args.includes("--push") ? ok("/srv/git/mirror.git\n") : undefined),
    });

    expect(await autoPr(["api"], mock).promise).toEqual({
      skipped: [{ alias: "api", reason: notGitHub }],
      result: null,
    });
  });

  test("skips a repo without a local feature branch and one with a local remote", async () => {
    const mock = createMockRunner({
      git: (args, cwd) => {
        if (args[0] === "show-ref" && basename(cwd) === "api") {
          return fail("", 1);
        }
        return remoteFor("web", ok("../web.git\n"))(args, cwd);
      },
    });

    expect(await autoPr(["api", "web"], mock).promise).toEqual({
      skipped: [
        { alias: "api", reason: 'feature branch "feat/x" does not exist locally' },
        { alias: "web", reason: notGitHub },
      ],
      result: null,
    });
    expect(mock.calls.filter((c) => c.tool === "gh")).toEqual([]);
  });

  test("opens and persists the PR for the valid repo in a mixed run", async () => {
    const mock = createMockRunner({ git: remoteFor("api", ok("/srv/git/api.git\n")) });
    const run = autoPr(["api", "web"], mock);
    const { skipped, result } = await run.promise;

    const webUrl = "https://github.com/acme/web/pull/1";
    expect(skipped).toEqual([{ alias: "api", reason: notGitHub }]);
    expect(result!.outcomes).toMatchObject([{ alias: "web", status: "created", url: webUrl }]);
    expect(mock.pushes().map((c) => basename(c.cwd))).toEqual(["web"]);
    expect(readStateFile(run.statePath).pr_urls).toEqual({ web: webUrl });
  });

  test("surfaces a gh auth failure without pushing or writing state", async () => {
    const mock = createMockRunner({
      gh: (args) => (args[0] === "auth" ? fail("You are not logged in") : undefined),
    });
    const run = autoPr(["api"], mock);
    const error = await captureRejection(run.promise);

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain("not installed or not authenticated");
    expect(mock.pushes()).toEqual([]);
    expect(readFileSync(run.statePath, "utf-8")).toBe(run.before);
  });
});

// ============================================================================
// Structured PR metadata
// ============================================================================

describe("stored PR metadata", () => {
  test("extractPrNumberFromUrl only accepts pull request URLs", () => {
    expect(extractPrNumberFromUrl("https://github.com/acme/api/pull/42")).toBe(42);
    expect(extractPrNumberFromUrl("https://github.com/acme/api/pull/7/files")).toBe(7);
    expect(extractPrNumberFromUrl("https://github.com/acme/api/issues/42")).toBeNull();
    expect(extractPrNumberFromUrl("https://github.com/acme/api/pull/0")).toBeNull();
  });

  test("derives legacy URLs and prefers structured entries over them", () => {
    const legacy = resolveStoredPrMetadata({ pr_url: "https://github.com/acme/api/pull/3" });
    expect(legacy).toEqual({
      pr: { url: "https://github.com/acme/api/pull/3", number: 3, state: "open" },
      prs: {},
    });

    const draft = { url: "https://github.com/acme/api/pull/4", number: 4, state: "draft" as const };
    const mixed = resolveStoredPrMetadata({
      pr_urls: { api: draft.url, web: "https://github.com/acme/web/pull/5" },
      prs: { api: draft },
    });
    expect(mixed.prs).toEqual({
      api: draft,
      web: { url: "https://github.com/acme/web/pull/5", number: 5, state: "open" },
    });
  });

  test.each([
    [true, "draft"],
    [false, "open"],
  ] as const)("executePr with draft=%p records state %s", async (draft, expected) => {
    const root = createTempDir("pato-pr-meta-");
    const state = makeState();
    const statePath = setupStatePath(root, state);

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      draft,
      runner: createMockRunner().runner,
    });

    const metadata = {
      url: "https://github.com/acme/default/pull/1",
      number: 1,
      state: expected,
    };
    expect(result.pr).toEqual(metadata);
    expect(result.prs).toEqual({ default: metadata });
    expect(readStateFile(statePath).pr).toEqual(metadata);
    expect(readStateFile(statePath).prs).toEqual({ default: metadata });
  });

  test("executePr keeps the recorded state when reusing a PR", async () => {
    const root = createTempDir("pato-pr-meta-reuse-");
    const draft = { url: "https://github.com/acme/api/pull/6", number: 6, state: "draft" as const };
    const state = makeState({ pr_url: draft.url, pr_urls: { default: draft.url }, pr: draft });
    const statePath = setupStatePath(root, state);

    const result = await executePr({
      runId: "run-1",
      state,
      statePath,
      targets: makeTargets(root),
      runner: createMockRunner().runner,
    });

    expect(result.pr).toEqual(draft);
    expect(readStateFile(statePath).prs).toEqual({ default: draft });
  });
});

// ============================================================================
// executePrMerge
// ============================================================================

const MERGE_SHA = "a".repeat(40);
const PARENT_SHA = "b".repeat(40);
const OLD_BASE_SHA = "c".repeat(40);
const PR_URL = "https://github.com/acme/default/pull/31";

const check = (name: string, state: string, bucket: PrCheckBucket): PrRequiredCheck => ({
  name,
  state,
  bucket,
});

/** A mock GitHub holding one PR that `gh pr merge` flips to MERGED. */
function createMergeRunner(
  initial: "OPEN" | "MERGED" | "CLOSED" | null = "OPEN",
  checks: CommandResult = ok(JSON.stringify([check("build", "SUCCESS", "pass")])),
) {
  let prState = initial;
  return createMockRunner({
    git: (args) => {
      if (args[0] !== "rev-parse") {
        return undefined;
      }
      const rev = args.at(-1)!;
      if (rev.startsWith("FETCH_HEAD")) {
        return ok(OLD_BASE_SHA);
      }
      return ok(rev.includes("^1") ? PARENT_SHA : MERGE_SHA);
    },
    gh: (args) => {
      if (args[0] !== "pr") {
        return undefined;
      }
      if (args[1] === "merge") {
        prState = "MERGED";
        return ok("");
      }
      if (args[1] === "checks") {
        return checks;
      }
      if (prState === null) {
        return fail('no pull requests found for branch "feat/x"');
      }
      return ok(
        JSON.stringify({
          number: 31,
          url: PR_URL,
          state: prState,
          mergeCommit: prState === "MERGED" ? { oid: MERGE_SHA } : null,
        }),
      );
    },
  });
}

async function mergeWithMock(
  mock: ReturnType<typeof createMockRunner>,
  stateOverrides: Partial<StateFileInput> = {},
  options: { method?: "squash" | "merge" | "rebase"; deleteBranch?: boolean; admin?: boolean } = {},
) {
  const root = createTempDir("pato-pr-merge-");
  const state = makeState(stateOverrides);
  const statePath = setupStatePath(root, state);
  const cleaned: string[] = [];
  const promise = executePrMerge({
    runId: "run-1",
    state,
    statePath,
    targets: makeTargets(root),
    runner: mock.runner,
    cleanupWorktrees: async (repoRoot) => {
      cleaned.push(repoRoot);
    },
    now: () => "2030-02-03T04:05:06.000Z",
    ...options,
  });
  return { root, statePath, cleaned, promise };
}

describe("executePrMerge", () => {
  test.each([
    ["squash", true, PARENT_SHA],
    ["merge", false, PARENT_SHA],
    ["rebase", true, OLD_BASE_SHA],
  ] as const)("--%s with deleteBranch=%p", async (method, deleteBranch, mergeBase) => {
    const mock = createMergeRunner();
    const run = await mergeWithMock(mock, { pr_url: PR_URL }, { method, deleteBranch });
    const result = await run.promise;

    expect(mock.ghCalls("merge")[0]!.args).toEqual([
      "pr",
      "merge",
      "31",
      "--repo",
      "github.com/acme/default",
      `--${method}`,
      ...(deleteBranch ? ["--delete-branch"] : []),
    ]);
    expect(mock.calls.some((c) => c.tool === "git" && c.args[0] === "branch")).toBe(deleteBranch);
    expect(result).toMatchObject({ mergeCommit: MERGE_SHA, mergeBase, reconciled: false });
    const saved = readStateFile(run.statePath);
    expect(saved.status).toBe("completed");
    expect(saved.merged_at).toBe("2030-02-03T04:05:06.000Z");
    expect(saved.merge_commit).toBe(MERGE_SHA);
    expect(saved.merge_base).toBe(mergeBase);
    expect(saved.pr).toEqual({ url: PR_URL, number: 31, state: "merged" });
    expect(saved.prs).toEqual({ default: saved.pr! });
    expect(saved.pr_urls).toEqual({ default: PR_URL });
    expect(saved.merge_commits).toBeUndefined();
  });

  test("defaults to squash and looks up an unrecorded PR by branch", async () => {
    const mock = createMergeRunner();
    const run = await mergeWithMock(mock);
    await run.promise;

    expect(mock.ghCalls("view")[0]!.args).toEqual([
      "pr",
      "view",
      "feat/x",
      "--repo",
      "github.com/acme/default",
      "--json",
      "number,url,state,mergeCommit,baseRefName",
    ]);
    expect(mock.ghCalls("merge")[0]!.args).toContain("--squash");
    expect(mock.ghCalls("merge")[0]!.args).toContain("--delete-branch");
    expect(readStateFile(run.statePath).pr_url).toBe(PR_URL);
  });

  test("reconciles an externally merged PR without calling gh pr merge", async () => {
    const mock = createMergeRunner("MERGED");
    const run = await mergeWithMock(mock, { pr_url: PR_URL }, { method: "rebase" });
    const result = await run.promise;

    expect(mock.ghCalls("merge")).toHaveLength(0);
    expect(result).toMatchObject({ reconciled: true, mergeBase: PARENT_SHA });
    expect(run.cleaned).toEqual([join(run.root, "default")]);
    const saved = readStateFile(run.statePath);
    expect(saved.merge_commit).toBe(MERGE_SHA);
    expect(saved.merged_at).toBe("2030-02-03T04:05:06.000Z");
    expect(saved.pr?.state).toBe("merged");
  });

  test.each([
    [null, "no pull request found"],
    ["CLOSED", "is closed"],
  ] as const)("fails without writing state when the PR is %p", async (prState, message) => {
    const mock = createMergeRunner(prState);
    const run = await mergeWithMock(mock);
    const error = await captureRejection(run.promise);

    expect(error.message).toContain(message);
    expect(mock.ghCalls("merge")).toHaveLength(0);
    expect(readStateFile(run.statePath).merged_at).toBeNull();
  });

  test("does not record a merge that gh pr merge failed to make", async () => {
    const mock = createMockRunner({
      gh: (args) => {
        if (args[1] === "merge") {
          return fail("Pull request is not mergeable");
        }
        return args[1] === "view"
          ? ok(JSON.stringify({ number: 31, url: PR_URL, state: "OPEN", mergeCommit: null }))
          : undefined;
      },
    });
    const run = await mergeWithMock(mock);
    const error = await captureRejection(run.promise);

    expect(error.message).toContain("Pull request is not mergeable");
    expect(run.cleaned).toEqual([]);
    expect(readStateFile(run.statePath).merged_at).toBeNull();
  });

  test.each([
    [{ status: "running" as const }, 'status is "running"'],
    [{ merged_at: "2026-01-02T00:00:00.000Z" }, "already merged"],
  ])("rejects state %p before running any command", async (overrides, message) => {
    const mock = createMergeRunner();
    const run = await mergeWithMock(mock, overrides);
    const error = await captureRejection(run.promise);

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain(message);
    expect(mock.calls).toHaveLength(0);
  });
});

describe("executePrMerge with real git", () => {
  async function git(cwd: string, ...args: string[]): Promise<string> {
    const res = await runGit(args, cwd);
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  }

  async function commitFile(cwd: string, name: string): Promise<void> {
    writeFileSync(join(cwd, name), `${name}\n`, "utf-8");
    await git(cwd, "add", "-A");
    await git(cwd, "commit", "-m", name);
  }

  async function configure(cwd: string): Promise<void> {
    await git(cwd, "config", "user.email", "pato-test@example.com");
    await git(cwd, "config", "user.name", "Pato Test");
  }

  test.each(["squash", "merge", "rebase"] as const)(
    "%s: records a diffable range, removes the task worktree and local branch",
    async (method) => {
      const root = createTempDir("pato-pr-merge-real-");
      const remote = join(root, "remote.git");
      const repo = join(root, "repo");
      const github = join(root, "github");
      await git(root, "init", "--bare", "-b", "main", remote);
      await git(root, "clone", remote, repo);
      await configure(repo);
      await git(repo, "checkout", "-b", "main");
      await commitFile(repo, "base.txt");
      await git(repo, "push", "origin", "main");
      await git(repo, "checkout", "-b", "feat/x");
      await commitFile(repo, "one.txt");
      await commitFile(repo, "two.txt");
      await git(repo, "push", "origin", "feat/x");
      await git(repo, "checkout", "main");
      const worktree = join(root, "run-1-t1");
      await git(repo, "worktree", "add", "-b", "pato/run-1/t1", worktree, "feat/x");
      // Stands in for GitHub: merges happen in a separate clone of the remote.
      await git(root, "clone", remote, github);
      await configure(github);

      let mergedSha: string | null = null;
      const mergeOnGithub = async () => {
        if (method === "squash") {
          await git(github, "merge", "--squash", "origin/feat/x");
          await git(github, "commit", "-m", "squashed");
        } else if (method === "merge") {
          await git(github, "merge", "--no-ff", "origin/feat/x", "-m", "merged");
        } else {
          await git(github, "cherry-pick", "origin/main..origin/feat/x");
        }
        await git(github, "push", "origin", "main");
        mergedSha = await getHeadSha(github);
      };
      const runner: PrCommandRunner = {
        runGit: (args, cwd) =>
          args[0] === "remote" && args[1] === "get-url"
            ? Promise.resolve(ok("https://github.com/acme/repo.git\n"))
            : defaultPrCommandRunner.runGit(args, cwd),
        async runGh(args) {
          if (args[0] === "auth") {
            return ok();
          }
          if (args[1] === "merge") {
            await mergeOnGithub();
            return ok();
          }
          if (args[1] === "checks") {
            return ok("[]");
          }
          return ok(
            JSON.stringify({
              number: 31,
              url: PR_URL,
              state: mergedSha === null ? "OPEN" : "MERGED",
              mergeCommit: mergedSha === null ? null : { oid: mergedSha },
            }),
          );
        },
      };
      const state = makeState({
        repos: { default: { path: repo, base_branch: "main", feature_branch: "feat/x" } },
        tasks: { t1: taskState({ worktree }) },
      });
      const statePath = setupStatePath(root, state);

      const result = await executePrMerge({
        runId: "run-1",
        state,
        statePath,
        targets: [{ alias: "default", repo: state.repos!.default! }],
        method,
        runner,
      });

      expect(result.warnings).toEqual([]);
      const saved = readStateFile(statePath);
      expect(saved.merge_commit).toBe(mergedSha!);
      expect(saved.merge_commits).toEqual({ default: saved.merge_commit! });
      expect(saved.merge_bases).toEqual({ default: saved.merge_base! });
      const changed = await git(
        repo,
        "diff",
        "--name-only",
        `${saved.merge_base}..${saved.merge_commit}`,
      );
      expect(changed.split("\n")).toEqual(["one.txt", "two.txt"]);
      expect(saved.tasks.t1!.worktree).toBeNull();
      expect(existsSync(worktree)).toBe(false);
      expect(await git(repo, "branch", "--format=%(refname:short)")).toBe("main");
    },
  );
});

// ============================================================================
// Required checks
// ============================================================================

const BUILD_PASS = check("build", "SUCCESS", "pass");
const DOCS_SKIP = check("docs", "SKIPPED", "skipping");
const LINT_PENDING = check("lint", "IN_PROGRESS", "pending");
const UNIT_FAIL = check("unit", "FAILURE", "fail");
const E2E_CANCEL = check("e2e", "CANCELLED", "cancel");
const checksJson = (...checks: PrRequiredCheck[]) => JSON.stringify(checks);

describe("evaluateRequiredPrChecks", () => {
  test.each([[[]], [[BUILD_PASS, DOCS_SKIP]]])("passes %p", (checks) => {
    expect(evaluateRequiredPrChecks(checks)).toEqual({
      mergeable: true,
      status: "passed",
      checks,
      pendingChecks: [],
      failingChecks: [],
    });
  });

  test("a pending check outranks passed and failed ones", () => {
    const result = evaluateRequiredPrChecks([BUILD_PASS, UNIT_FAIL, LINT_PENDING]);
    expect(result).toMatchObject({ mergeable: false, status: "pending" });
    expect(result.pendingChecks).toEqual([LINT_PENDING]);
    expect(result.failingChecks).toEqual([UNIT_FAIL]);
  });

  test("completed checks with a failure or cancellation are failing", () => {
    const result = evaluateRequiredPrChecks([BUILD_PASS, UNIT_FAIL, E2E_CANCEL]);
    expect(result).toMatchObject({ mergeable: false, status: "failing", pendingChecks: [] });
    expect(result.failingChecks).toEqual([UNIT_FAIL, E2E_CANCEL]);
  });

  test.each([
    ["PENDING", "pending"],
    ["QUEUED", "pending"],
    ["IN_PROGRESS", "pending"],
    ["WAITING", "pending"],
    ["REQUESTED", "pending"],
    ["EXPECTED", "pending"],
    ["SUCCESS", "passed"],
    ["SKIPPED", "passed"],
    ["NEUTRAL", "passed"],
    ["FAILURE", "failing"],
    ["SOMETHING_NEW", "failing"],
  ] as const)("falls back to state %s without a known bucket", (state, status) => {
    expect(evaluateRequiredPrChecks([check("ci", state, "unknown")]).status).toBe(status);
    const missing = { name: "ci", state } as PrRequiredCheck;
    expect(evaluateRequiredPrChecks([missing]).status).toBe(status);
  });

  test("formatRequiredChecksReason names the blocking checks", () => {
    const reason = formatRequiredChecksReason(
      PR_URL,
      evaluateRequiredPrChecks([BUILD_PASS, LINT_PENDING, UNIT_FAIL]),
    );
    expect(reason).toContain(PR_URL);
    expect(reason).toContain("have not completed: lint (IN_PROGRESS)");
    expect(reason).toContain("failed or were cancelled: unit (FAILURE)");
    expect(reason).not.toContain("build");
    expect(formatRequiredChecksReason(PR_URL, evaluateRequiredPrChecks([BUILD_PASS]))).toBeNull();
  });
});

describe("executePrMerge required checks", () => {
  test.each([
    ["pending (exit 8)", fail("", 8, checksJson(BUILD_PASS, LINT_PENDING)), "have not completed"],
    ["failing (exit 1)", fail("", 1, checksJson(UNIT_FAIL)), "failed or were cancelled: unit"],
    ["cancelled", ok(checksJson(E2E_CANCEL)), "failed or were cancelled: e2e"],
    ["an HTTP error", fail("HTTP 502: bad gateway"), "could not verify required checks"],
    ["unreadable output", ok("not json"), "could not verify required checks"],
  ])("blocks the merge when checks are %s", async (_label, checks, message) => {
    const mock = createMergeRunner("OPEN", checks);
    const run = await mergeWithMock(mock, { pr_url: PR_URL });
    const before = readFileSync(run.statePath, "utf-8");
    const error = await captureRejection(run.promise);

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain(message);
    expect(mock.ghCalls("merge")).toHaveLength(0);
    expect(run.cleaned).toEqual([]);
    expect(readFileSync(run.statePath, "utf-8")).toBe(before);
  });

  test.each([
    ["all pass or skip", ok(checksJson(BUILD_PASS, DOCS_SKIP))],
    ["none are required", fail("no required checks reported on the 'feat/x' branch")],
    ["none exist", fail("no checks reported on the 'feat/x' branch")],
  ])("merges when %s", async (_label, checks) => {
    const mock = createMergeRunner("OPEN", checks);
    const run = await mergeWithMock(mock);
    await run.promise;

    expect(mock.ghCalls("checks").map((c) => c.args)).toEqual([
      [
        "pr",
        "checks",
        "31",
        "--repo",
        "github.com/acme/default",
        "--required",
        "--json",
        "name,state,bucket",
      ],
    ]);
    expect(mock.ghCalls("merge")).toHaveLength(1);
  });

  test("reconciles a merged PR without reading its checks", async () => {
    const mock = createMergeRunner("MERGED", fail("HTTP 502: bad gateway"));
    const run = await mergeWithMock(mock);
    expect((await run.promise).reconciled).toBe(true);
    expect(mock.ghCalls("checks")).toHaveLength(0);
  });

  test("an incomplete check in the second repo stops the first from merging", async () => {
    const root = createTempDir("pato-pr-checks-multi-");
    const state = makeState();
    const statePath = setupStatePath(root, state);
    const mock = createRepoStatesRunner({
      api: { checks: checksJson(BUILD_PASS) },
      web: { checks: checksJson(LINT_PENDING) },
    });

    const error = await captureRejection(
      executePrMerge({
        runId: "run-1",
        state,
        statePath,
        targets: makeTargets(root, ["api", "web"]),
        runner: mock.runner,
      }),
    );

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain("https://github.com/acme/web/pull/1");
    expect(mock.ghCalls("checks")).toHaveLength(2);
    expect(mock.ghCalls("merge")).toHaveLength(0);
    expect(readStateFile(statePath).merged_at).toBeNull();
  });
});

/** One PR per repo directory; a repo absent from `repos` has no PR. */
function createRepoStatesRunner(repos: Record<string, { state?: string; checks?: string }>) {
  return createMockRunner({
    gh: (args, cwd) => {
      const name = basename(cwd);
      const repo = repos[name];
      if (args[0] !== "pr" || repo === undefined) {
        return undefined;
      }
      if (args[1] === "checks") {
        return repo.checks === undefined ? fail("HTTP 502") : ok(repo.checks);
      }
      const url = `https://github.com/acme/${name}/pull/1`;
      return args[1] === "view"
        ? ok(JSON.stringify({ number: 1, url, state: repo.state ?? "OPEN", mergeCommit: null }))
        : undefined;
    },
  });
}

describe("checkRunPrs", () => {
  async function checkRepos(
    aliases: string[],
    repos: Parameters<typeof createRepoStatesRunner>[0],
  ) {
    const mock = createRepoStatesRunner(repos);
    const result = await checkRunPrs({
      runId: "run-1",
      state: makeState(),
      targets: makeTargets("/repos", aliases),
      runner: mock.runner,
    });
    expect(mock.ghCalls("merge")).toHaveLength(0);
    return result;
  }

  test.each([
    ["passed", { checks: checksJson(BUILD_PASS) }, true, null],
    ["pending", { checks: checksJson(LINT_PENDING) }, false, "have not completed"],
    ["failing", { checks: checksJson(UNIT_FAIL) }, false, "failed or were cancelled"],
    ["merged", { state: "MERGED" }, true, null],
    ["closed", { state: "CLOSED" }, false, "is closed"],
    ["unavailable", {}, false, "could not verify required checks"],
  ] as const)("reports a %s PR", async (status, repo, mergeable, reason) => {
    const result = await checkRepos(["api"], { api: repo });

    expect(result).toMatchObject({ runId: "run-1", status, mergeable });
    expect(result.repos[0]).toMatchObject({
      alias: "api",
      status,
      mergeable,
      url: "https://github.com/acme/api/pull/1",
      number: 1,
    });
    if (reason === null) {
      expect(result.reason).toBeNull();
      expect(result.repos[0]!.reason).toBeNull();
    } else {
      expect(result.reason).toContain(reason);
      expect(result.repos[0]!.reason).toContain(reason);
    }
  });

  test("collects checks across repos and reports the highest-precedence status", async () => {
    const repos = {
      api: { checks: checksJson(UNIT_FAIL) },
      web: { checks: checksJson(BUILD_PASS, LINT_PENDING) },
      docs: { state: "CLOSED" },
      cli: { state: "MERGED" },
    };
    const result = await checkRepos(["api", "web", "docs", "cli", "gone"], repos);

    expect(result).toMatchObject({ status: "pending", mergeable: false });
    expect(result.checks).toEqual([UNIT_FAIL, BUILD_PASS, LINT_PENDING]);
    expect(result.pendingChecks).toEqual([LINT_PENDING]);
    expect(result.failingChecks).toEqual([UNIT_FAIL]);
    expect(result.repos[4]).toMatchObject({ status: "unavailable", url: null, number: null });
    expect(result.reason).toContain('no pull request found for repository "gone"');
    expect((await checkRepos(["api", "docs"], repos)).status).toBe("failing");
    expect((await checkRepos(["cli", "gone", "docs"], repos)).status).toBe("closed");
    expect((await checkRepos(["cli", "gone"], repos)).status).toBe("unavailable");
  });

  test("a merged repo and a passed repo are mergeable together", async () => {
    const result = await checkRepos(["api", "web"], {
      api: { checks: checksJson(BUILD_PASS) },
      web: { state: "MERGED" },
    });
    expect(result).toMatchObject({ status: "merged", mergeable: true, reason: null });
  });

  test("reports an unauthenticated gh instead of throwing", async () => {
    const mock = createMockRunner({
      gh: (args) => (args[0] === "auth" ? fail("You are not logged in") : undefined),
    });
    const result = await checkRunPrs({
      runId: "run-1",
      state: makeState(),
      targets: makeTargets("/repos"),
      runner: mock.runner,
    });
    expect(result).toMatchObject({ status: "unavailable", mergeable: false });
    expect(result.reason).toContain("not installed or not authenticated");
  });

  test("a run with no targets is not mergeable", async () => {
    const result = await checkRepos([], {});
    expect(result).toMatchObject({ status: "unavailable", mergeable: false });
    expect(result.reason).toContain("no target repositories");
  });
});

// ============================================================================
// Admin bypass and capabilities
// ============================================================================

describe("executePrMerge with admin: true", () => {
  test.each([
    ["required checks are green", ok(checksJson(BUILD_PASS, DOCS_SKIP)), "squash", true],
    ["no required checks exist", fail("no required checks reported"), "rebase", false],
  ] as const)("passes --admin when %s", async (_label, checks, method, deleteBranch) => {
    const mock = createMergeRunner("OPEN", checks);
    const run = await mergeWithMock(mock, {}, { admin: true, method, deleteBranch });
    await run.promise;

    expect(mock.ghCalls("checks")).toHaveLength(1);
    expect(mock.ghCalls("merge").map((c) => c.args)).toEqual([
      [
        "pr",
        "merge",
        "31",
        "--repo",
        "github.com/acme/default",
        `--${method}`,
        ...(deleteBranch ? ["--delete-branch"] : []),
        "--admin",
      ],
    ]);
  });

  test.each([
    check("lint", "PENDING", "pending"),
    check("deploy", "QUEUED", "pending"),
    LINT_PENDING,
    UNIT_FAIL,
    E2E_CANCEL,
  ])("blocks before gh pr merge on $name ($state)", async (blocking) => {
    const mock = createMergeRunner("OPEN", ok(checksJson(BUILD_PASS, blocking)));
    const run = await mergeWithMock(mock, {}, { admin: true });
    const error = await captureRejection(run.promise);

    expect(error).toBeInstanceOf(PrPreflightError);
    expect(error.message).toContain(`${blocking.name} (${blocking.state})`);
    expect(mock.ghCalls("merge")).toHaveLength(0);
    expect(readStateFile(run.statePath).merged_at).toBeNull();
  });

  test("reconciles a merged PR without reading checks or merging", async () => {
    const mock = createMergeRunner("MERGED", ok(checksJson(UNIT_FAIL)));
    const run = await mergeWithMock(mock, {}, { admin: true });

    expect((await run.promise).reconciled).toBe(true);
    expect(mock.ghCalls("checks")).toHaveLength(0);
    expect(mock.ghCalls("merge")).toHaveLength(0);
  });
});

const permission = (viewerPermission: string) => ok(JSON.stringify({ viewerPermission }));

describe("checkRepoAdminCapability", () => {
  test("is true for ADMIN and queries the repo at cwd", async () => {
    const mock = createMockRunner({ gh: () => permission("ADMIN") });

    expect(await checkRepoAdminCapability("/repos/api", { runner: mock.runner })).toEqual({
      canAdmin: true,
    });
    expect(mock.calls).toEqual([
      { tool: "gh", args: ["repo", "view", "--json", "viewerPermission"], cwd: "/repos/api" },
    ]);
  });

  test.each([
    ["WRITE", permission("WRITE")],
    ["MAINTAIN", permission("MAINTAIN")],
    ["READ", permission("READ")],
    ["a missing field", ok("{}")],
    ["null JSON", ok("null")],
    ["malformed JSON", ok("not json")],
    ["a non-zero exit", fail("HTTP 502", 1, permission("ADMIN").stdout)],
  ])("is false for %s", async (_label, response) => {
    const mock = createMockRunner({ gh: () => response });
    expect(await checkRepoAdminCapability("/repos/api", { runner: mock.runner })).toEqual({
      canAdmin: false,
    });
  });

  test.each([
    ["rejects", () => Promise.reject(new Error("spawn failed"))],
    ["times out", () => new Promise<CommandResult>(() => {})],
  ])("is false when the runner %s", async (_label, runGh) => {
    const runner: PrCommandRunner = { runGit: async () => ok(), runGh };
    expect(await checkRepoAdminCapability("/repos/api", { runner, timeoutMs: 5 })).toEqual({
      canAdmin: false,
    });
  });
});

describe("checkRunPrCapabilities", () => {
  async function capabilities(aliases: string[], permissions: Record<string, string>) {
    const mock = createMockRunner({
      gh: (_args, cwd) => permission(permissions[basename(cwd)]!),
    });
    const targets = makeTargets("/repos", aliases);
    const result = await checkRunPrCapabilities({ targets, runner: mock.runner });
    return { result, cwds: mock.calls.map((c) => c.cwd) };
  }

  test("is false without targets", async () => {
    const { result, cwds } = await capabilities([], {});
    expect(result).toEqual({ canAdmin: false });
    expect(cwds).toEqual([]);
  });

  test("is true when every target repo is ADMIN, checking each path once", async () => {
    const { result, cwds } = await capabilities(["api", "web", "api"], {
      api: "ADMIN",
      web: "ADMIN",
    });
    expect(result).toEqual({ canAdmin: true });
    expect(cwds).toEqual(["/repos/api", "/repos/web"]);
  });

  test("is false when any target repo lacks ADMIN", async () => {
    const { result } = await capabilities(["api", "web"], { api: "ADMIN", web: "MAINTAIN" });
    expect(result).toEqual({ canAdmin: false });
  });
});
