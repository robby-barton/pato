import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CliDependencies, getUsageText, parseCliArgs, runCli } from "../src/cli.ts";
import { branchExists, runGit } from "../src/engine/git.ts";
import { type RunStatus, type StateFileInput, StateFileSchema } from "../src/schemas.ts";

// End-to-end coverage of `pato prune` through `runCli`, using isolated temp repos and runs
// directories. Every invocation passes `runsDir` and `cwd` so nothing real is ever touched.

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NOW = new Date("2026-06-01T00:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
let runsRoot = "";
let repo = "";
let worktreeRoot = "";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

beforeEach(async () => {
  runsRoot = makeTempDir("pato-prune-cli-runs-");
  const base = makeTempDir("pato-prune-cli-git-");
  repo = join(base, "repo");
  worktreeRoot = join(base, "worktrees");
  mkdirSync(repo);
  mkdirSync(worktreeRoot);
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  writeFileSync(join(repo, "README.md"), "# Test\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", "initial");
});

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RunSpec {
  status: RunStatus;
  merged?: boolean;
  pid?: number;
  /** How long before `NOW` the run finished. */
  ageMs?: number;
  repoRoot?: string;
  /** Task ID → worktree path recorded in state. */
  worktrees?: Record<string, string>;
}

function writeRun(runId: string, spec: RunSpec): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const at = new Date(NOW.getTime() - (spec.ageMs ?? DAY)).toISOString();
  const state: StateFileInput = {
    run_id: runId,
    status: spec.status,
    stage: "done",
    error: null,
    pid: spec.pid ?? null,
    repo_root: spec.repoRoot ?? repo,
    started_at: at,
    updated_at: at,
    merged_at: spec.merged ? at : null,
    tasks: Object.fromEntries(
      Object.entries(spec.worktrees ?? {}).map(([taskId, worktree]) => [
        taskId,
        {
          status: "merged" as const,
          attempts: 1,
          investigated: false,
          worktree,
          commit_sha: null,
          last_error: null,
        },
      ]),
    ),
  };
  // Written directly: `writeStateAtomic` would replace `updated_at` with the current time.
  StateFileSchema.parse(state);
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  writeFileSync(join(runDir, "logs", "daemon.log"), "log line\n");
  return runDir;
}

/** A terminal run with a task worktree on `pato/<runId>/t1`. */
async function writeRunWithWorktree(runId: string, spec: RunSpec) {
  const worktree = join(worktreeRoot, `${runId}-t1`);
  const branch = `pato/${runId}/t1`;
  await git(repo, "worktree", "add", "-b", branch, worktree);
  const runDir = writeRun(runId, { ...spec, worktrees: { t1: worktree } });
  return { runDir, worktree, branch };
}

/** Creates `branch` with one commit that is not reachable from `main`. */
async function createUnmergedBranch(branch: string): Promise<void> {
  await git(repo, "checkout", "-b", branch);
  await git(repo, "commit", "--allow-empty", "-m", `work on ${branch}`);
  await git(repo, "checkout", "main");
}

interface Captured {
  code: number;
  out: string;
  err: string;
}

async function pato(args: string[], overrides: Partial<CliDependencies> = {}): Promise<Captured> {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: repo,
    runsDir: runsRoot,
    now: () => NOW,
    ...overrides,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

const prune = (args: string[] = [], overrides: Partial<CliDependencies> = {}) =>
  pato(["prune", ...args], overrides);

const remaining = () => readdirSync(runsRoot).sort();

/** Every file under the runs root plus all git refs and worktree registrations. */
async function snapshot() {
  const files = (readdirSync(runsRoot, { recursive: true }) as string[]).sort();
  return {
    files,
    states: files
      .filter((file) => file.endsWith("state.json"))
      .map((file) => readFileSync(join(runsRoot, file), "utf-8")),
    refs: await git(repo, "for-each-ref"),
    worktrees: await git(repo, "worktree", "list", "--porcelain"),
    checkouts: readdirSync(worktreeRoot).sort(),
  };
}

describe("parseCliArgs for prune", () => {
  test("parses every prune flag", () => {
    const parsed = parseCliArgs([
      "prune",
      "--failed",
      "--all",
      "--older-than",
      "7d",
      "--keep=3",
      "--orphans",
      "--dry-run",
      "-n",
      "--keep-branches",
      "--force",
      "-f",
      "--json",
    ]);
    expect(parsed.positionals).toEqual(["prune"]);
    expect(parsed.flags.get("--older-than")).toBe("7d");
    expect(parsed.flags.get("--keep")).toBe("3");
    for (const flag of [
      "--failed",
      "--all",
      "--orphans",
      "--dry-run",
      "-n",
      "--keep-branches",
      "--force",
      "-f",
      "--json",
    ]) {
      expect(parsed.flags.get(flag)).toBe(true);
    }
  });

  test("-n is boolean for prune and takes a value elsewhere", () => {
    expect(parseCliArgs(["prune", "-n"]).flags.get("-n")).toBe(true);
    expect(parseCliArgs(["logs", "-n", "5"]).flags.get("-n")).toBe("5");
    expect(() => parseCliArgs(["logs", "-n"])).toThrow("Missing value for flag -n");
    expect(() => parseCliArgs(["prune", "--older-than", "-n"])).toThrow(
      "Missing value for flag --older-than",
    );
  });

  test("pato logs -n <lines> still tails", async () => {
    const runDir = writeRun("r1", { status: "aborted" });
    writeFileSync(join(runDir, "logs", "daemon.log"), "one\ntwo\nthree\n");
    const res = await pato(["logs", "r1", "-n", "1", "--raw"]);
    expect(res.code).toBe(0);
    expect(res.out).toBe("three\n");
  });
});

describe("pato prune scope", () => {
  async function writeEveryStatus() {
    writeRun("merged", { status: "completed", merged: true });
    writeRun("aborted", { status: "aborted" });
    writeRun("planning", { status: "planning" });
    writeRun("approval", { status: "awaiting_approval" });
    writeRun("running", { status: "running" });
    writeRun("unmerged", { status: "completed" });
    writeRun("planfail", { status: "planning_failed" });
    writeRun("partial", { status: "partial_failure" });
  }

  test("prunes only merged and aborted runs by default", async () => {
    await writeEveryStatus();
    const res = await prune();
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(remaining()).toEqual([
      "approval",
      "partial",
      "planfail",
      "planning",
      "running",
      "unmerged",
    ]);
    expect(res.out).toContain("Pruned 2 runs, removed 0 worktrees, deleted 0 branches");
  });

  test.each(["--failed", "--all"])("%s also prunes failed runs", async (flag) => {
    await writeEveryStatus();
    const res = await prune([flag]);
    expect(res.code).toBe(0);
    expect(remaining()).toEqual(["approval", "planning", "running", "unmerged"]);
  });

  test("never removes a run with a live attached process", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    children.push(child);
    const { worktree, branch } = await writeRunWithWorktree("live", {
      status: "aborted",
      pid: child.pid,
    });
    writeRun("dead", { status: "aborted" });

    const res = await prune(["--all", "--orphans", "--force"]);

    expect(res.code).toBe(0);
    expect(remaining()).toEqual(["live"]);
    expect(existsSync(worktree)).toBe(true);
    expect(await branchExists(repo, branch)).toBe(true);
    expect(res.err).toContain(`process ${child.pid} is still running`);
  });

  test("removes worktrees, branches, and state of a finished run", async () => {
    const { runDir, worktree, branch } = await writeRunWithWorktree("done", {
      status: "completed",
      merged: true,
    });
    writeFileSync(join(runDir, "logs", "big.log"), "x".repeat(3 * 1024));

    const res = await prune();

    expect(res.code).toBe(0);
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(worktree)).toBe(false);
    expect(await branchExists(repo, branch)).toBe(false);
    expect(await branchExists(repo, "main")).toBe(true);
    expect(res.out).toMatch(
      /Pruned 1 run, removed 1 worktree, deleted 1 branch; reclaimed \d+\.\d KB\.\n$/,
    );
  });
});

describe("pato prune filters", () => {
  test.each([
    ["30m", 30 * MINUTE],
    ["24h", DAY],
    ["7d", 7 * DAY],
    ["4w", 28 * DAY],
  ])("--older-than %s only prunes older runs", async (duration, ms) => {
    writeRun("older", { status: "aborted", ageMs: ms + MINUTE });
    writeRun("newer", { status: "aborted", ageMs: ms - MINUTE });
    const res = await prune(["--older-than", duration]);
    expect(res.code).toBe(0);
    expect(remaining()).toEqual(["newer"]);
  });

  test.each(["7", "d", "1y", "-1d", "0d", "1.5h", ""])(
    "rejects invalid --older-than %p",
    async (duration) => {
      writeRun("r1", { status: "aborted" });
      const res = await prune([`--older-than=${duration}`]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("Invalid duration");
      expect(remaining()).toEqual(["r1"]);
    },
  );

  test("--keep preserves the most recent runs that match the status and age filters", async () => {
    writeRun("running", { status: "running", ageMs: MINUTE });
    writeRun("failed", { status: "partial_failure", ageMs: MINUTE });
    writeRun("toonew", { status: "aborted", ageMs: HOUR });
    writeRun("kept1", { status: "aborted", ageMs: 2 * DAY });
    writeRun("kept2", { status: "completed", merged: true, ageMs: 3 * DAY });
    writeRun("pruned1", { status: "aborted", ageMs: 4 * DAY });
    writeRun("pruned2", { status: "aborted", ageMs: 5 * DAY });

    const res = await prune(["--keep", "2", "--older-than", "1d"]);

    expect(res.code).toBe(0);
    expect(remaining()).toEqual(["failed", "kept1", "kept2", "running", "toonew"]);
  });

  test.each(["-1", "abc", "1.5", ""])("rejects invalid --keep %p", async (keep) => {
    writeRun("r1", { status: "aborted" });
    const res = await prune([`--keep=${keep}`]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Invalid keep count");
    expect(remaining()).toEqual(["r1"]);
  });

  test.each([
    [["extra"], 'Unexpected argument "extra". Usage: pato prune [options]'],
    [["-n", "5"], 'Unexpected argument "5"'],
    [["-n=5"], "-n does not take a value"],
    [["--keep"], "Missing value for flag --keep"],
    [["--older-than", "--json"], "Missing value for flag --older-than"],
    [["--bogus"], "Unknown flag: --bogus"],
  ])("rejects %p without pruning", async (args, message) => {
    writeRun("r1", { status: "aborted" });
    const res = await prune(args);
    expect(res.code).toBe(1);
    expect(res.err).toContain(message);
    expect(remaining()).toEqual(["r1"]);
  });
});

describe("pato prune --orphans", () => {
  test("cleans orphaned state dirs and worktrees but not the primary checkout or survivors", async () => {
    const survivor = await writeRunWithWorktree("survivor", { status: "running" });
    const orphanDir = join(runsRoot, "orphan-dir");
    mkdirSync(orphanDir);
    writeFileSync(join(orphanDir, "plan.md"), "stale\n");
    const staleWorktree = join(worktreeRoot, "gone-t1");
    await git(repo, "worktree", "add", "-b", "pato/gone/t1", staleWorktree);

    const without = await prune();
    expect(without.out).toBe("Nothing to prune.\n");
    expect(existsSync(orphanDir)).toBe(true);
    expect(existsSync(staleWorktree)).toBe(true);

    const res = await prune(["--orphans"]);

    expect(res.code).toBe(0);
    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(staleWorktree)).toBe(false);
    expect(await branchExists(repo, "pato/gone/t1")).toBe(false);
    expect(existsSync(join(repo, "README.md"))).toBe(true);
    expect(await branchExists(repo, "main")).toBe(true);
    expect(existsSync(survivor.runDir)).toBe(true);
    expect(existsSync(survivor.worktree)).toBe(true);
    expect(await branchExists(repo, survivor.branch)).toBe(true);
    expect(res.out).toContain("removed 1 orphan directory");
  });
});

describe("pato prune --dry-run", () => {
  test.each(["--dry-run", "-n"])("%s reports the plan and changes nothing", async (flag) => {
    const { runDir, worktree, branch } = await writeRunWithWorktree("done", { status: "aborted" });
    mkdirSync(join(runsRoot, "orphan-dir"));
    await git(repo, "update-ref", "refs/pato/done/t1", "HEAD");
    const before = await snapshot();
    let asked = false;

    const res = await prune([flag, "--orphans"], {
      confirm: async () => {
        asked = true;
        return true;
      },
    });

    expect(res.code).toBe(0);
    expect(asked).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(res.out).toContain("Dry run: nothing was deleted.");
    expect(res.out).toContain(runDir.split("/").at(-1)!);
    expect(res.out).toContain(worktree);
    expect(res.out).toContain(branch);
    expect(res.out).toContain(join(runsRoot, "orphan-dir"));
    expect(res.out).toMatch(/Would prune 1 run, remove 1 worktree, delete 1 branch.*would reclaim/);
  });
});

describe("pato prune branch safety", () => {
  async function writeFailedRunWithUnmergedBranch() {
    writeRun("broken", { status: "partial_failure" });
    await createUnmergedBranch("pato/broken/t1");
  }

  test("keeps unmerged branches of failed runs by default", async () => {
    await writeFailedRunWithUnmergedBranch();
    const res = await prune(["--failed"]);
    expect(res.code).toBe(0);
    expect(remaining()).toEqual([]);
    expect(await branchExists(repo, "pato/broken/t1")).toBe(true);
    expect(res.out).toContain("Skipped branches:");
    expect(res.out).toContain("--force");
  });

  test.each(["--force", "-f"])("%s deletes unmerged branches of failed runs", async (flag) => {
    await writeFailedRunWithUnmergedBranch();
    const res = await prune(["--failed", flag]);
    expect(res.code).toBe(0);
    expect(await branchExists(repo, "pato/broken/t1")).toBe(false);
  });

  test("--keep-branches removes state and worktrees but keeps branches, even with -f", async () => {
    const { runDir, worktree, branch } = await writeRunWithWorktree("done", { status: "aborted" });
    const res = await prune(["--keep-branches", "-f"]);
    expect(res.code).toBe(0);
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(worktree)).toBe(false);
    expect(await branchExists(repo, branch)).toBe(true);
  });
});

describe("pato prune --keep-branch", () => {
  test.each([
    [["prune", "--keep-branch"]],
    [["prune", "--keep-branch", "--force"]],
    [["--keep-branch", "prune"]],
  ])("rejects the merge spelling and changes nothing: %p", async (args) => {
    await writeRunWithWorktree("done", { status: "aborted" });
    const before = await snapshot();

    const res = await pato(args);

    expect(res.code).toBe(1);
    expect(res.err).toContain("use --keep-branches");
    expect(res.out).toBe("");
    expect(await snapshot()).toEqual(before);
  });
});

describe("pato prune with a missing repository", () => {
  test("warns, still removes the run state, and exits 0", async () => {
    const missing = join(makeTempDir("pato-prune-cli-gone-"), "moved-repo");
    const runDir = writeRun("moved", { status: "aborted", repoRoot: missing });
    writeRun("healthy", { status: "aborted" });

    const res = await prune();

    expect(res.code).toBe(0);
    expect(res.err).toContain("[warn] ");
    expect(res.err).toContain(`repository "${missing}" no longer exists`);
    expect(existsSync(runDir)).toBe(false);
    expect(remaining()).toEqual([]);
    expect(res.out).toContain("Pruned 2 runs");
  });
});

describe("pato prune --json", () => {
  test("describes pruned and would-be-pruned items", async () => {
    const { runDir, worktree, branch } = await writeRunWithWorktree("done", { status: "aborted" });

    for (const dryRun of [true, false]) {
      const res = await prune(dryRun ? ["--json", "--dry-run"] : ["--json"], {
        confirm: async () => {
          throw new Error("--json must not prompt");
        },
      });
      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      const payload = JSON.parse(res.out);
      expect(payload.dry_run).toBe(dryRun);
      expect(payload.runs.map((run: { run_id: string }) => run.run_id)).toEqual(["done"]);
      expect(payload.worktrees.map((w: { path: string }) => w.path)).toEqual([worktree]);
      expect(payload.branches.map((b: { branch: string }) => b.branch)).toEqual([branch]);
      expect(payload.summary.bytes_reclaimed).toBeGreaterThan(0);
      expect(existsSync(runDir)).toBe(dryRun);
    }
  });

  test("emits an empty summary when nothing matches", async () => {
    writeRun("running", { status: "running" });
    const res = await prune(["--json"]);
    expect(res.code).toBe(0);
    const payload = JSON.parse(res.out);
    expect(payload.runs).toEqual([]);
    expect(payload.summary.runs_pruned).toBe(0);
    expect(payload.summary.bytes_reclaimed).toBe(0);
  });
});

describe("pato prune with nothing to do", () => {
  test("prints 'Nothing to prune.' and never prompts", async () => {
    writeRun("running", { status: "running" });
    const res = await prune([], {
      confirm: async () => {
        throw new Error("must not prompt");
      },
    });
    expect(res).toEqual({ code: 0, out: "Nothing to prune.\n", err: "" });
  });

  test("works when the runs directory does not exist", async () => {
    const res = await prune([], { runsDir: join(runsRoot, "absent") });
    expect(res).toEqual({ code: 0, out: "Nothing to prune.\n", err: "" });
  });
});

describe("pato prune confirmation", () => {
  test("declining changes nothing", async () => {
    await writeRunWithWorktree("done", { status: "aborted" });
    const before = await snapshot();
    const prompts: string[] = [];

    const res = await prune([], {
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });

    expect(res.code).toBe(0);
    expect(prompts).toEqual(["Proceed with pruning? [y/N] "]);
    expect(res.out).toContain("Runs to prune:");
    expect(res.out).toEndWith("Prune cancelled.\n");
    expect(await snapshot()).toEqual(before);
  });

  test("accepting proceeds", async () => {
    writeRun("done", { status: "aborted" });
    const res = await prune([], { confirm: async () => true });
    expect(res.code).toBe(0);
    expect(res.out).toContain("Pruned 1 run");
    expect(remaining()).toEqual([]);
  });

  test.each(["-f", "--force"])("%s skips the prompt", async (flag) => {
    writeRun("done", { status: "aborted" });
    const res = await prune([flag], {
      isTTY: true,
      stdinIsTTY: true,
      confirm: async () => false,
    });
    expect(res.code).toBe(0);
    expect(remaining()).toEqual([]);
  });

  test.each([
    {},
    { isTTY: true },
    { stdinIsTTY: true },
    { isTTY: true, stdinIsTTY: false },
    { isTTY: false, stdinIsTTY: true },
  ])("proceeds without prompting when not interactive: %p", async (overrides) => {
    writeRun("done", { status: "aborted" });
    const res = await prune([], overrides);
    expect(res.code).toBe(0);
    expect(res.out).not.toContain("Runs to prune:");
    expect(remaining()).toEqual([]);
  });

  test.each([
    [
      "a planner writes live state",
      (runId: string) => writeRun(runId, { status: "planning", pid: process.pid }),
    ],
    [
      "a finished planner writes state",
      (runId: string) => writeRun(runId, { status: "awaiting_approval" }),
    ],
    [
      "a planner hands off its PID",
      (runId: string) =>
        writeFileSync(join(runsRoot, runId, ".plan-pid-handoff"), `${process.pid}\n`),
    ],
  ])("keeps an orphan claimed during confirmation: %s", async (_name, claim) => {
    // A run directory reserved by `pato plan` with no state yet looks orphaned.
    const reserved = join(runsRoot, "reserved");
    mkdirSync(join(reserved, "logs"), { recursive: true });
    const worktree = join(worktreeRoot, "reserved-t1");
    await git(repo, "worktree", "add", "-b", "pato/reserved/t1", worktree);
    await git(repo, "branch", "pato/reserved/t2");
    await git(repo, "update-ref", "refs/pato/reserved/t1", "HEAD");
    mkdirSync(join(runsRoot, "abandoned"));
    writeRun("done", { status: "aborted" });
    let preview = "";
    let gitBefore = "";

    let out = "";
    let err = "";
    const code = await runCli(["prune", "--orphans"], {
      cwd: repo,
      runsDir: runsRoot,
      now: () => NOW,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      confirm: async () => {
        preview = out;
        claim("reserved");
        gitBefore = await git(repo, "for-each-ref");
        return true;
      },
    });

    expect(code).toBe(0);
    expect(preview).toContain(reserved);
    expect(preview).toContain(worktree);
    expect(existsSync(reserved)).toBe(true);
    expect(existsSync(worktree)).toBe(true);
    expect(await git(repo, "for-each-ref")).toBe(gitBefore);
    expect(err).toContain("keeping the directory");
    expect(err).toContain('keeping the git resources of run "reserved"');
    // Everything that is still abandoned is removed as approved.
    expect(remaining()).toEqual(["reserved"]);
  });

  test.each([
    ["n", false],
    ["", false],
    ["y", true],
  ])("on a real terminal, asks before deleting and honors %p", async (answer, accepted) => {
    await writeRunWithWorktree("done", { status: "aborted" });
    const before = await snapshot();
    let out = "";
    let promptSeen = () => {};
    const prompted = new Promise<"prompted">((resolve) => {
      promptSeen = () => resolve("prompted");
    });
    // A pseudo-terminal makes stdin and stdout TTYs; nothing is injected into the CLI.
    const child = Bun.spawn([process.execPath, CLI_PATH, "prune"], {
      cwd: repo,
      env: { ...process.env, PATO_RUNS_DIR: runsRoot },
      terminal: {
        cols: 200,
        rows: 50,
        data(_terminal, data) {
          out += new TextDecoder().decode(data);
          if (out.includes("Proceed with pruning? [y/N] ")) {
            promptSeen();
          }
        },
      },
    });

    try {
      const first = await Promise.race([prompted, child.exited.then(() => "exited" as const)]);
      expect(first).toBe("prompted");
      expect(out).toContain("Runs to prune:");
      expect(await snapshot()).toEqual(before);

      child.terminal!.write(`${answer}\r`);

      expect(await child.exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
      child.terminal!.close();
    }

    if (accepted) {
      expect(remaining()).toEqual([]);
      expect(out).toContain("Pruned 1 run");
    } else {
      expect(out).toContain("Prune cancelled.");
      expect(await snapshot()).toEqual(before);
    }
  });

  test("the CLI binary does not wait on a piped stdin that stays open", async () => {
    writeRun("done", { status: "aborted" });
    const child = spawn(process.execPath, [CLI_PATH, "prune"], {
      cwd: repo,
      env: { ...process.env, PATO_RUNS_DIR: runsRoot },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });

    const code = await new Promise((resolve) => child.on("close", resolve));

    expect(code).toBe(0);
    expect(out).toContain("Pruned 1 run");
    expect(remaining()).toEqual([]);
  });
});

describe("pato prune help", () => {
  test("usage text documents the command and its flags", async () => {
    expect(getUsageText()).toMatch(/^ {2}prune\s+Remove finished runs/m);

    const res = await pato(["prune", "--help"]);
    expect(res.code).toBe(0);
    for (const text of [
      "usage: pato prune [options]",
      "--failed",
      "--all",
      "--older-than <duration>",
      "--keep <N>",
      "--orphans",
      "-n, --dry-run",
      "--keep-branches",
      "-f, --force",
      "--json",
    ]) {
      expect(res.out).toContain(text);
    }
  });
});
