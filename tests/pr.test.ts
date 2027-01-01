import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { executePrCapabilitiesRun, runCli } from "../src/cli.ts";
import { createDefaultAdapterRegistry } from "../src/engine/adapters/index.ts";
import { runGit } from "../src/engine/git.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type { RunStatus, StateFileInput } from "../src/schemas.ts";

// ============================================================================
// Fake `gh`
// ============================================================================

/**
 * Fake `gh` executable, installed as `gh` on a temporary PATH entry. It runs under bun (the
 * shebang points at the test's own bun binary) and appends every invocation to
 * PATO_GH_STUB_LOG as {"cwd","argv"}. Behaviour is controlled by environment variables:
 *
 *   PATO_GH_AUTH=fail                         `gh auth status` exits 1
 *   PATO_GH_EXISTING='{"<branch>":"<url>"}'   `gh pr view <branch>` reports that PR
 *   PATO_GH_FAIL_CREATE_HEAD=<branch>         `gh pr create --head <branch>` exits 1
 *   PATO_GH_CREATE_EXISTS=<branch>            `gh pr create --head <branch>` reports "already exists"
 *   PATO_GH_FAIL_EDIT=<url>                   `gh pr edit <url>` exits 1 (the body is left unchanged)
 *   PATO_GH_CHECKS=pending|fail|error|none    `gh pr checks` reports that outcome (default: passing)
 *   PATO_GH_PERMISSION=<permission>|error     `gh repo view` viewerPermission (default: WRITE)
 *
 * Created PRs are recorded under PATO_GH_STUB_DIR/prs.json for `gh pr view ... --json
 * number,url,state,mergeCommit,baseRefName`. `gh api` reports no ruleset rules. `gh pr merge` really moves `main` in the bare `origin` remote
 * (squash, merge commit, or replayed commits), so the engine can fetch the result.
 *
 * PR bodies are stored under PATO_GH_STUB_DIR/bodies so `gh pr view <url> --json body` and
 * reruns observe what earlier `create`/`edit` calls wrote. Single quotes are used on purpose
 * because this source sits inside a TypeScript template literal.
 */
const GH_STUB_SOURCE = `#!${process.execPath}
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");

const env = process.env;
const argv = process.argv.slice(2);
const stubDir = env.PATO_GH_STUB_DIR;
const bodiesDir = join(stubDir, "bodies");

function valueAfter(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function bodyPath(url) {
  return join(bodiesDir, encodeURIComponent(url));
}

function saveBody(url, body) {
  mkdirSync(bodiesDir, { recursive: true });
  writeFileSync(bodyPath(url), body === undefined ? "" : body, "utf-8");
}

const prsPath = join(stubDir, "prs.json");

function loadPrs() {
  return existsSync(prsPath) ? JSON.parse(readFileSync(prsPath, "utf-8")) : [];
}

function findPr(prs, selector, repo) {
  return prs.find((pr) => pr.repo === repo && (String(pr.number) === selector || pr.head === selector));
}

function git(cwd, args) {
  const identity = ["-c", "user.name=GitHub", "-c", "user.email=noreply@github.com"];
  return execFileSync("git", identity.concat(args), { cwd: cwd, encoding: "utf-8" }).trim();
}

/** Lands the PR on the bare remote's main the way GitHub would for the chosen method. */
function mergeOnRemote(pr) {
  const bare = git(process.cwd(), ["remote", "get-url", "origin"]);
  const base = git(bare, ["rev-parse", "refs/heads/main"]);
  const head = git(bare, ["rev-parse", "refs/heads/" + pr.head]);
  const commit = (source, parents) => {
    const args = ["commit-tree", source + "^{tree}", "-m", "landed " + pr.number];
    return git(bare, args.concat(parents.flatMap((parent) => ["-p", parent])));
  };
  let tip = base;
  if (argv.includes("--rebase")) {
    for (const sha of git(bare, ["rev-list", "--reverse", base + ".." + head]).split("\\n")) {
      tip = commit(sha, [tip]);
    }
  } else {
    tip = commit(head, argv.includes("--merge") ? [base, head] : [base]);
  }
  git(bare, ["update-ref", "refs/heads/main", tip]);
  if (argv.includes("--delete-branch")) {
    git(bare, ["update-ref", "-d", "refs/heads/" + pr.head]);
  }
  return tip;
}

function handle() {
  const group = argv[0];
  const sub = argv[1];
  const rest = argv.slice(2);

  if (group === "auth" && sub === "status") {
    if (env.PATO_GH_AUTH === "fail") {
      console.error("You are not logged into any GitHub hosts. To log in, run: gh auth login");
      return 1;
    }
    console.log("Logged in to github.com");
    return 0;
  }

  if (group === "pr" && sub === "view" && valueAfter("--json") === "number,url,state,mergeCommit,baseRefName") {
    const pr = findPr(loadPrs(), rest[0], valueAfter("--repo"));
    if (!pr) {
      console.error('no pull requests found for branch "' + rest[0] + '"');
      return 1;
    }
    const mergeCommit = pr.mergeCommit ? { oid: pr.mergeCommit } : null;
    console.log(JSON.stringify({ number: pr.number, url: pr.url, state: pr.state, mergeCommit: mergeCommit, baseRefName: pr.base }));
    return 0;
  }

  if (group === "api") {
    console.log("[]");
    return 0;
  }

  if (group === "repo" && sub === "view") {
    const permission = env.PATO_GH_PERMISSION || "WRITE";
    if (permission === "error") {
      console.error("HTTP 502: stubbed failure reading the repository");
      return 1;
    }
    console.log(JSON.stringify({ viewerPermission: permission }));
    return 0;
  }

  if (group === "pr" && sub === "checks") {
    const mode = env.PATO_GH_CHECKS || "pass";
    if (mode === "error") {
      console.error("HTTP 502: stubbed failure reading checks");
      return 1;
    }
    if (mode === "none") {
      console.error("no required checks reported on the branch");
      return 1;
    }
    const state = { pass: "SUCCESS", pending: "IN_PROGRESS", fail: "FAILURE" }[mode];
    console.log(JSON.stringify([{ name: "build", state: state, bucket: mode }]));
    return { pass: 0, pending: 8, fail: 1 }[mode];
  }

  if (group === "pr" && sub === "merge") {
    const prs = loadPrs();
    const pr = findPr(prs, rest[0], valueAfter("--repo"));
    if (!pr || pr.state !== "OPEN") {
      console.error("fake gh: no open pull request " + rest[0]);
      return 1;
    }
    pr.mergeCommit = mergeOnRemote(pr);
    pr.state = "MERGED";
    writeFileSync(prsPath, JSON.stringify(prs));
    return 0;
  }

  if (group === "pr" && sub === "view") {
    const target = rest[0];
    if (target.startsWith("https://")) {
      const body = existsSync(bodyPath(target)) ? readFileSync(bodyPath(target), "utf-8") : "";
      console.log(JSON.stringify({ body: body }));
      return 0;
    }
    const existing = JSON.parse(env.PATO_GH_EXISTING || "{}");
    if (typeof existing[target] === "string") {
      console.log(JSON.stringify({ url: existing[target] }));
      return 0;
    }
    console.error('no pull requests found for branch "' + target + '"');
    return 1;
  }

  if (group === "pr" && sub === "create") {
    const head = valueAfter("--head");
    const repoArg = valueAfter("--repo") || "github.com/pato-test/unknown";
    const slug = repoArg.split("/").slice(1).join("/");
    if (env.PATO_GH_CREATE_EXISTS === head) {
      console.error('a pull request for branch "' + head + '" already exists: https://github.com/' + slug + "/pull/9");
      return 1;
    }
    if (env.PATO_GH_FAIL_CREATE_HEAD === head) {
      console.error("GraphQL: stubbed failure creating a pull request for " + head);
      return 1;
    }
    const counterPath = join(stubDir, "counter");
    const previous = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf-8")) : 0;
    writeFileSync(counterPath, String(previous + 1));
    const url = "https://github.com/" + slug + "/pull/" + (previous + 1);
    saveBody(url, valueAfter("--body"));
    const record = { repo: repoArg, head: head, base: valueAfter("--base"), number: previous + 1, url: url, state: "OPEN" };
    writeFileSync(prsPath, JSON.stringify(loadPrs().concat(record)));
    console.log(url);
    return 0;
  }

  if (group === "pr" && sub === "edit") {
    if (env.PATO_GH_FAIL_EDIT === rest[0]) {
      console.error("GraphQL: stubbed failure editing " + rest[0]);
      return 1;
    }
    saveBody(rest[0], valueAfter("--body"));
    console.log(rest[0]);
    return 0;
  }

  console.error("fake gh: unsupported invocation: " + argv.join(" "));
  return 2;
}

appendFileSync(env.PATO_GH_STUB_LOG, JSON.stringify({ cwd: process.cwd(), argv: argv }) + "\\n");
process.exitCode = handle();
`;

const GH_ENV_KEYS = [
  "PATO_GH_AUTH",
  "PATO_GH_EXISTING",
  "PATO_GH_FAIL_CREATE_HEAD",
  "PATO_GH_CREATE_EXISTS",
  "PATO_GH_FAIL_EDIT",
  "PATO_GH_CHECKS",
  "PATO_GH_PERMISSION",
] as const;

interface GhCall {
  cwd: string;
  argv: string[];
}

// ============================================================================
// Environment, temp dirs, and fixtures
// ============================================================================

/** Every test shells out to git and bun several times, so allow more than bun's default. */
const TEST_TIMEOUT_MS = 30_000;

const tempDirs: string[] = [];
let originalPath: string | undefined;
let stubDir = "";
let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function ghLogPath(): string {
  return join(stubDir, "calls.jsonl");
}

/** Every `gh` invocation recorded by the stub, in order. */
function ghCalls(): GhCall[] {
  if (!existsSync(ghLogPath())) {
    return [];
  }
  return readFileSync(ghLogPath(), "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as GhCall);
}

function ghSubcommand(subcommand: string): GhCall[] {
  return ghCalls().filter((call) => call.argv[0] === "pr" && call.argv[1] === subcommand);
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function setGhEnv(vars: Partial<Record<(typeof GH_ENV_KEYS)[number], string>>): void {
  for (const [key, value] of Object.entries(vars)) {
    process.env[key] = value;
  }
}

beforeEach(() => {
  originalPath = process.env.PATH;
  stubDir = createTempDir("pato-pr-gh-stub-");
  const ghPath = join(stubDir, "gh");
  writeFileSync(ghPath, GH_STUB_SOURCE, "utf-8");
  chmodSync(ghPath, 0o755);
  process.env.PATH = [stubDir, originalPath ?? ""].join(delimiter);
  process.env.PATO_GH_STUB_DIR = stubDir;
  process.env.PATO_GH_STUB_LOG = ghLogPath();
  runsDir = createTempDir("pato-pr-runs-");
});

afterEach(() => {
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  for (const key of [...GH_ENV_KEYS, "PATO_GH_STUB_DIR", "PATO_GH_STUB_LOG"]) {
    delete process.env[key];
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

interface RepoFixture {
  /** Working repo path. Its basename doubles as the GitHub repo name the stub sees. */
  path: string;
  /** Local feature branch name (recorded in the run, may or may not exist). */
  branch: string;
  /** HEAD of the feature branch, or "" when the branch was not created. */
  featureSha: string;
  /** Remote name -> bare repository directory. */
  remotes: Record<string, string>;
}

interface RepoSpec {
  dirName: string;
  branch: string;
  /** Create the feature branch locally (default true). */
  createBranch?: boolean;
  /** Remotes to add, each backed by its own bare repository (default ["origin"]). */
  remotes?: string[];
}

async function createRepo(spec: RepoSpec): Promise<RepoFixture> {
  const parent = createTempDir("pato-pr-repo-");
  const path = join(parent, spec.dirName);
  mkdirSync(path);
  await git(path, ["init", "-q", "-b", "main"]);
  await git(path, ["config", "user.email", "pato-test@example.com"]);
  await git(path, ["config", "user.name", "Pato Test"]);
  writeFileSync(join(path, "README.md"), `# ${spec.dirName}\n`, "utf-8");
  await git(path, ["add", "-A"]);
  await git(path, ["commit", "-q", "-m", "initial commit"]);

  let featureSha = "";
  if (spec.createBranch !== false) {
    await git(path, ["checkout", "-q", "-b", spec.branch]);
    writeFileSync(join(path, `${spec.dirName}.txt`), `feature work in ${spec.dirName}\n`, "utf-8");
    await git(path, ["add", "-A"]);
    await git(path, ["commit", "-q", "-m", `feat: ${spec.dirName} work`]);
    featureSha = await git(path, ["rev-parse", "HEAD"]);
    await git(path, ["checkout", "-q", "main"]);
  }

  const remotes: Record<string, string> = {};
  for (const name of spec.remotes ?? ["origin"]) {
    const bare = join(createTempDir("pato-pr-bare-"), `${spec.dirName}-${name}.git`);
    await git(parent, ["init", "-q", "--bare", bare]);
    await git(path, ["remote", "add", name, bare]);
    remotes[name] = bare;
  }

  return { path: realpathSync(path), branch: spec.branch, featureSha, remotes };
}

/** True when the repository (usually a bare remote) has the local branch. */
async function remoteHasBranch(bare: string, branch: string): Promise<boolean> {
  const res = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], bare);
  return res.exitCode === 0;
}

/** Every branch the bare remote holds. An empty list means nothing was pushed to it. */
async function remoteBranches(bare: string): Promise<string[]> {
  const res = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], bare);
  if (res.exitCode !== 0) {
    throw new Error(`git for-each-ref failed in ${bare}: ${res.stderr}`);
  }
  return res.stdout.split("\n").filter((line) => line.trim().length > 0);
}

interface RunRepoEntry {
  alias: string;
  fixture: RepoFixture;
}

interface TaskSpec {
  id: string;
  title: string;
  repo: string;
}

interface WriteRunOptions {
  runId: string;
  repos: RunRepoEntry[];
  tasks: TaskSpec[];
  status?: RunStatus;
  spec?: string | null;
  stateOverrides?: Partial<StateFileInput>;
}

interface RunPaths {
  runId: string;
  runDir: string;
  statePath: string;
}

/**
 * Writes a run directory the way planning and execution leave it on disk. One repo is a
 * single-repo run (`default`); two or more add a `repos` map to tasks.json and state.json.
 */
function writeRun(opts: WriteRunOptions): RunPaths {
  const runDir = join(runsDir, opts.runId);
  mkdirSync(runDir, { recursive: true });

  const isMulti = opts.repos.length > 1;
  const aliasToFixture = new Map(opts.repos.map((entry) => [entry.alias, entry.fixture]));
  const repoTargets = Object.fromEntries(
    opts.repos.map(({ alias, fixture }) => [
      alias,
      { path: fixture.path, base_branch: "main", feature_branch: fixture.branch },
    ]),
  );
  const firstRepo = opts.repos[0]!.fixture;

  if (opts.spec !== null) {
    writeFileSync(
      join(runDir, "spec.md"),
      opts.spec ?? "# Add pull request support\n\nLet pato open PRs.\n",
      "utf-8",
    );
  }

  const tasksFile = {
    run_id: opts.runId,
    base_branch: "main",
    feature_branch: firstRepo.branch,
    ...(isMulti ? { repos: repoTargets } : { repo_root: firstRepo.path }),
    tasks: opts.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      depends_on: [],
      files: [],
      instructions: `Do: ${task.title}`,
      acceptance_criteria: [],
      repo: task.repo,
    })),
  };
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");

  const gateFor = (alias: string) => ({
    status: "passed" as const,
    results: [{ command: `bun test ${alias}`, exit_code: 0, output: "" }],
  });
  const state: StateFileInput = {
    run_id: opts.runId,
    status: opts.status ?? "completed",
    stage: "done",
    error: null,
    pid: null,
    started_at: "2026-12-28T00:00:00.000Z",
    updated_at: "2026-12-28T00:00:00.000Z",
    ...(isMulti ? { repos: repoTargets } : { repo_root: firstRepo.path }),
    e2e_gates: {
      status: "passed",
      results: [],
      repos: Object.fromEntries(opts.repos.map(({ alias }) => [alias, gateFor(alias)])),
    },
    tasks: Object.fromEntries(
      opts.tasks.map((task) => [
        task.id,
        {
          repo: task.repo,
          status: "merged" as const,
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: aliasToFixture.get(task.repo)?.featureSha || null,
          last_error: null,
          skip_review: false,
        },
      ]),
    ),
    ...opts.stateOverrides,
  };
  writeStateAtomic(join(runDir, "state.json"), state);

  return { runId: opts.runId, runDir, statePath: join(runDir, "state.json") };
}

function loadState(run: RunPaths) {
  return readStateFile(run.statePath);
}

// ============================================================================
// CLI driver
// ============================================================================

/** Stands in for GitHub: every bare remote is reached as github.com/pato-test/<repo dir>. */
const GITHUB_STAND_IN = "https://github.com/pato-test";

/**
 * Command runner for `pato pr`. `gh` goes through the default runner, so the stub on PATH is
 * really executed. Git also goes through the default runner, so `git push -u` runs for real
 * against the bare remote. The one exception: `git remote get-url --push` answers with a GitHub
 * URL for the same repo. The engine only opens PRs for GitHub remotes, and a bare directory is
 * never one, so the stand-in lets the engine bind `gh --repo` to the repo while the push still
 * goes to the bare remote.
 */
function createOfflineRunner(): PrCommandRunner {
  return {
    async runGit(args, cwd) {
      const res = await defaultPrCommandRunner.runGit(args, cwd);
      const isPushUrlQuery = args[0] === "remote" && args[1] === "get-url" && args[2] === "--push";
      if (isPushUrlQuery && res.exitCode === 0) {
        return { ...res, stdout: `${GITHUB_STAND_IN}/${basename(cwd)}.git\n` };
      }
      return res;
    },
    runGh: (args, cwd) => defaultPrCommandRunner.runGh(args, cwd),
  };
}

interface CliOutcome {
  code: number;
  out: string;
  err: string;
}

async function runPato(argv: string[]): Promise<CliOutcome> {
  let out = "";
  let err = "";
  const code = await runCli(argv, {
    cwd: runsDir,
    runsDir,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    prCommandRunner: createOfflineRunner(),
  });
  return { code, out, err };
}

/** The URL the stub returns for the Nth PR it creates in a test (numbered from 1). */
function prUrlFor(repoDirName: string, pullNumber: number): string {
  return `${GITHUB_STAND_IN}/${repoDirName}/pull/${pullNumber}`;
}

/**
 * Checks one cross-link `gh pr edit --body` payload for the PR owned by `self`. The body must
 * start with the original generated body unchanged, append a related-PR section that links
 * `other` by alias, and never mention `self` (its own alias label or PR URL).
 */
function expectCrossLinkEdit(
  editBody: string,
  originalBody: string,
  self: { alias: string; url: string },
  other: { alias: string; url: string },
): void {
  const original = originalBody.trimEnd();
  expect(editBody.startsWith(original)).toBe(true);
  const appended = editBody.slice(original.length);
  expect(appended).toContain("## Related Pull Requests");
  expect(appended).toContain(`- **${other.alias}**: ${other.url}`);
  expect(appended).not.toContain(`- **${self.alias}**:`);
  expect(editBody).not.toContain(self.url);
}

// ============================================================================
// Tests
// ============================================================================

describe("pato pr: single repo", () => {
  test(
    "pushes the feature branch, opens the PR, and records it in state.json",
    async () => {
      const repo = await createRepo({ dirName: "api", branch: "feat/widget" });
      const run = writeRun({
        runId: "run-single",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Implement the widget", repo: "default" }],
        spec: "# Add widget endpoint\n\nDetails about the endpoint.\n",
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(0);

      // The branch really reached the bare remote.
      expect(await remoteHasBranch(repo.remotes.origin!, "feat/widget")).toBe(true);

      const creates = ghSubcommand("create");
      expect(creates).toHaveLength(1);
      const create = creates[0]!;
      expect(create.cwd).toBe(repo.path);
      expect(create.argv.slice(0, 2)).toEqual(["pr", "create"]);
      expect(argValue(create.argv, "--repo")).toBe("github.com/pato-test/api");
      expect(argValue(create.argv, "--base")).toBe("main");
      expect(argValue(create.argv, "--head")).toBe("feat/widget");
      expect(argValue(create.argv, "--title")).toBe("Add widget endpoint");
      expect(create.argv).not.toContain("--draft");

      const body = argValue(create.argv, "--body") ?? "";
      expect(body).toContain("**Run ID:** `run-single`");
      expect(body).toContain("Add widget endpoint");
      expect(body).toContain("`t1`");
      expect(body).toContain("Implement the widget");
      expect(body).toContain(`\`${repo.featureSha}\``);
      expect(body).toContain("**Status:** passed");
      expect(body).not.toContain("**Repository:**");

      // Single-repo runs have no cross-linking step.
      expect(ghSubcommand("edit")).toHaveLength(0);

      const state = loadState(run);
      const prUrl = prUrlFor("api", 1);
      expect(state.pr_url).toBe(prUrl);
      expect(state.pr_urls).toEqual({ default: prUrl });
      expect(state.pr_created_at).not.toBeNull();
      expect(Number.isNaN(Date.parse(state.pr_created_at!))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "pato status shows the recorded PR URL in table and JSON output",
    async () => {
      const repo = await createRepo({ dirName: "api", branch: "feat/status" });
      const run = writeRun({
        runId: "run-status",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Show status", repo: "default" }],
      });
      expect((await runPato(["pr", run.runId])).code).toBe(0);
      const prUrl = prUrlFor("api", 1);

      const table = await runPato(["status", run.runId]);
      expect(table.code).toBe(0);
      expect(table.out).toContain(`PR:        ${prUrl}`);

      const json = await runPato(["status", run.runId, "--json"]);
      expect(json.code).toBe(0);
      const payload = JSON.parse(json.out) as { pr_url?: string; pr_urls?: Record<string, string> };
      expect(payload.pr_url).toBe(prUrl);
      expect(payload.pr_urls).toEqual({ default: prUrl });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--draft, --title, and --remote push to the chosen remote and pass the flags to gh",
    async () => {
      const repo = await createRepo({
        dirName: "api",
        branch: "feat/flags",
        remotes: ["origin", "upstream"],
      });
      const run = writeRun({
        runId: "run-flags",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Flagged change", repo: "default" }],
      });

      const result = await runPato([
        "pr",
        run.runId,
        "--draft",
        "--title",
        "Custom PR title",
        "--remote",
        "upstream",
      ]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("(draft)");

      // Only the chosen remote received the branch.
      expect(await remoteHasBranch(repo.remotes.upstream!, "feat/flags")).toBe(true);
      expect(await remoteHasBranch(repo.remotes.origin!, "feat/flags")).toBe(false);

      const [create] = ghSubcommand("create");
      expect(create).toBeDefined();
      expect(create!.argv).toContain("--draft");
      expect(argValue(create!.argv, "--title")).toBe("Custom PR title");
      expect(loadState(run).pr_urls).toEqual({ default: prUrlFor("api", 1) });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--dry-run prints the plan without pushing, calling gh, or changing state.json",
    async () => {
      // Authentication is broken on purpose: a dry run must not consult gh at all.
      setGhEnv({ PATO_GH_AUTH: "fail" });
      const repo = await createRepo({ dirName: "api", branch: "feat/dry" });
      const run = writeRun({
        runId: "run-dry",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Dry run change", repo: "default" }],
      });
      const stateBefore = readFileSync(run.statePath, "utf-8");

      const result = await runPato(["pr", run.runId, "--dry-run"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("git push -u origin feat/dry");
      expect(result.out).toContain("Title:  Add pull request support");
      expect(result.out).toContain("**Run ID:**");
      expect(result.out).toContain("Dry run change");

      expect(await remoteHasBranch(repo.remotes.origin!, "feat/dry")).toBe(false);
      expect(ghCalls()).toEqual([]);
      expect(readFileSync(run.statePath, "utf-8")).toBe(stateBefore);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "re-running reuses the PR URL recorded in state.json instead of opening a duplicate",
    async () => {
      const repo = await createRepo({ dirName: "api", branch: "feat/rerun" });
      const run = writeRun({
        runId: "run-rerun",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Rerun change", repo: "default" }],
      });
      expect((await runPato(["pr", run.runId])).code).toBe(0);
      const firstUrl = loadState(run).pr_url;
      const firstCreatedAt = loadState(run).pr_created_at;
      expect(ghSubcommand("create")).toHaveLength(1);

      const second = await runPato(["pr", run.runId]);
      expect(second.code).toBe(0);
      expect(second.out).toContain(firstUrl!);
      expect(second.out).toContain("reused existing PR");
      expect(ghSubcommand("create")).toHaveLength(1);

      const state = loadState(run);
      expect(state.pr_url).toBe(firstUrl);
      expect(state.pr_created_at).toBe(firstCreatedAt);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "reuses a PR that gh already reports for the branch without calling gh pr create",
    async () => {
      const existingUrl = "https://github.com/pato-test/api/pull/7";
      setGhEnv({ PATO_GH_EXISTING: JSON.stringify({ "feat/existing": existingUrl }) });
      const repo = await createRepo({ dirName: "api", branch: "feat/existing" });
      const run = writeRun({
        runId: "run-existing",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Existing PR change", repo: "default" }],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(existingUrl);
      expect(await remoteHasBranch(repo.remotes.origin!, "feat/existing")).toBe(true);

      expect(ghSubcommand("create")).toHaveLength(0);
      expect(ghSubcommand("view").map((call) => call.argv[2])).toContain("feat/existing");
      expect(loadState(run).pr_url).toBe(existingUrl);
      expect(loadState(run).pr_urls).toEqual({ default: existingUrl });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a create that reports 'already exists' reuses the URL it names",
    async () => {
      setGhEnv({ PATO_GH_CREATE_EXISTS: "feat/clash" });
      const repo = await createRepo({ dirName: "api", branch: "feat/clash" });
      const run = writeRun({
        runId: "run-clash",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Clashing change", repo: "default" }],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(0);
      expect(loadState(run).pr_url).toBe("https://github.com/pato-test/api/pull/9");
    },
    TEST_TIMEOUT_MS,
  );
  test(
    "puts the E2E heal summary and fix commit in the PR body without diagnostics",
    async () => {
      const repo = await createRepo({ dirName: "api", branch: "feat/healed" });
      const run = writeRun({
        runId: "run-healed",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Healed change", repo: "default" }],
        stateOverrides: {
          e2e_gates: {
            status: "passed",
            results: [{ command: "bun run e2e", exit_code: 0, output: "secret-output" }],
            last_log: "secret-gate.log",
            healing: {
              phase: "healed",
              attempts: 2,
              investigated: false,
              last_error: "secret-error",
              fix_commit: repo.featureSha,
              worktree: { path: "/home/dev/secret-worktree", branch: "secret-branch" },
            },
          },
        },
      });

      expect((await runPato(["pr", run.runId])).code).toBe(0);

      const [create] = ghSubcommand("create");
      const body = argValue(create!.argv, "--body") ?? "";
      expect(body).toContain("**Auto-Heal:** healed (2 attempt(s))");
      expect(body).toContain(`**Fix Commit:** \`${repo.featureSha}\``);
      expect(body).not.toContain("secret-");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("pato pr: multi repo", () => {
  test(
    "pushes both branches, opens both PRs, and cross-links them with gh pr edit",
    async () => {
      const api = await createRepo({ dirName: "api", branch: "feat/multi-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/multi-web" });
      const run = writeRun({
        runId: "run-multi",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "Add API endpoint", repo: "api" },
          { id: "t2", title: "Add web page", repo: "web" },
        ],
        stateOverrides: {
          e2e_gates: {
            status: "passed",
            results: [],
            repos: {
              api: { status: "passed", results: [] },
              web: {
                status: "failed",
                results: [{ command: "bun test web", exit_code: 1, output: "" }],
              },
            },
          },
        },
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(0);

      expect(await remoteHasBranch(api.remotes.origin!, "feat/multi-api")).toBe(true);
      expect(await remoteHasBranch(web.remotes.origin!, "feat/multi-web")).toBe(true);

      const apiUrl = prUrlFor("api", 1);
      const webUrl = prUrlFor("web", 2);
      const state = loadState(run);
      expect(state.pr_urls).toEqual({ api: apiUrl, web: webUrl });
      // A multi-repo run has no "default" alias, so the single-repo convenience URL is the first PR.
      expect(state.pr_url).toBe(apiUrl);
      expect(state.pr_created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(Number.isNaN(Date.parse(state.pr_created_at!))).toBe(false);

      const creates = ghSubcommand("create");
      expect(creates).toHaveLength(2);
      const apiCreate = creates.find((call) => call.cwd === api.path);
      const webCreate = creates.find((call) => call.cwd === web.path);
      expect(argValue(apiCreate!.argv, "--head")).toBe("feat/multi-api");
      expect(argValue(webCreate!.argv, "--head")).toBe("feat/multi-web");
      expect(argValue(apiCreate!.argv, "--repo")).toBe("github.com/pato-test/api");
      expect(argValue(webCreate!.argv, "--repo")).toBe("github.com/pato-test/web");

      const apiBody = argValue(apiCreate!.argv, "--body") ?? "";
      expect(apiBody).toContain("**Repository:** `api`");
      expect(apiBody).toContain("Add API endpoint");
      expect(apiBody).not.toContain("Add web page");
      expect(apiBody).toContain("**Status:** passed");
      const webBody = argValue(webCreate!.argv, "--body") ?? "";
      expect(webBody).toContain("Add web page");
      expect(webBody).toContain("**Status:** failed");

      // Each PR's body links the other repo's PR, and never its own.
      const edits = ghSubcommand("edit");
      expect(edits).toHaveLength(2);
      const apiEdit = edits.find((call) => call.argv[2] === apiUrl);
      const webEdit = edits.find((call) => call.argv[2] === webUrl);
      expect(apiEdit).toBeDefined();
      expect(webEdit).toBeDefined();

      expectCrossLinkEdit(
        argValue(apiEdit!.argv, "--body") ?? "",
        apiBody,
        { alias: "api", url: apiUrl },
        { alias: "web", url: webUrl },
      );
      expectCrossLinkEdit(
        argValue(webEdit!.argv, "--body") ?? "",
        webBody,
        { alias: "web", url: webUrl },
        { alias: "api", url: apiUrl },
      );

      // Both PRs show up in the status display.
      const table = await runPato(["status", run.runId]);
      expect(table.out).toContain(`  api: ${apiUrl}`);
      expect(table.out).toContain(`  web: ${webUrl}`);
      const json = await runPato(["status", run.runId, "--json"]);
      expect((JSON.parse(json.out) as { pr_urls: Record<string, string> }).pr_urls).toEqual({
        api: apiUrl,
        web: webUrl,
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "each PR body carries only its own repo's E2E heal summary",
    async () => {
      const api = await createRepo({ dirName: "api", branch: "feat/heal-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/heal-web" });
      const results = [{ command: "secret-aggregate", exit_code: 0, output: "" }];
      const run = writeRun({
        runId: "run-multi-healed",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
        stateOverrides: {
          e2e_gates: {
            status: "passed",
            results,
            repos: {
              api: {
                status: "passed",
                results: [],
                healing: {
                  phase: "healed",
                  attempts: 3,
                  investigated: true,
                  fix_commit: api.featureSha,
                },
              },
            },
          },
        },
      });

      expect((await runPato(["pr", run.runId])).code).toBe(0);

      const bodyFor = (cwd: string) =>
        argValue(ghSubcommand("create").find((call) => call.cwd === cwd)!.argv, "--body") ?? "";
      expect(bodyFor(api.path)).toContain("**Auto-Heal:** healed (3 attempt(s))");
      expect(bodyFor(api.path)).toContain(`**Fix Commit:** \`${api.featureSha}\``);
      expect(bodyFor(web.path)).toContain("No E2E gate status recorded.");
      expect(bodyFor(web.path)).not.toMatch(/Auto-Heal|Fix Commit/);
      expect(bodyFor(api.path) + bodyFor(web.path)).not.toContain("secret-aggregate");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "partial failure: repo 1's PR is persisted, repo 2's failure is reported, and exit is non-zero",
    async () => {
      setGhEnv({ PATO_GH_FAIL_CREATE_HEAD: "feat/partial-web" });
      const api = await createRepo({ dirName: "api", branch: "feat/partial-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/partial-web" });
      const run = writeRun({
        runId: "run-partial",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(1);
      expect(result.out).toContain("partially failed");
      expect(result.out).toContain("Succeeded:");
      expect(result.out).toContain(`api: ${prUrlFor("api", 1)}`);
      expect(result.out).toContain("Failed:");
      expect(result.out).toContain("web: gh pr create failed");
      expect(result.out).toContain("Saved 1 succeeded PR URL(s) to state.json");

      const state = loadState(run);
      expect(state.pr_urls).toEqual({ api: prUrlFor("api", 1) });
      expect(state.pr_url).toBe(prUrlFor("api", 1));
      expect(state.pr_created_at).not.toBeNull();

      // Only one PR exists, so there is nothing to cross-link yet.
      expect(ghSubcommand("edit")).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "rerunning after a partial failure reuses the recorded PR and finishes the missing one",
    async () => {
      setGhEnv({ PATO_GH_FAIL_CREATE_HEAD: "feat/resume-web" });
      const api = await createRepo({ dirName: "api", branch: "feat/resume-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/resume-web" });
      const run = writeRun({
        runId: "run-resume",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });
      expect((await runPato(["pr", run.runId])).code).toBe(1);

      // The transient failure is fixed; a rerun must finish without duplicating api's PR.
      delete process.env.PATO_GH_FAIL_CREATE_HEAD;
      const rerun = await runPato(["pr", run.runId]);
      expect(rerun.code).toBe(0);

      expect(ghSubcommand("create").filter((call) => call.cwd === api.path)).toHaveLength(1);
      expect(ghSubcommand("create").filter((call) => call.cwd === web.path)).toHaveLength(2);

      const apiUrl = prUrlFor("api", 1);
      const webUrl = prUrlFor("web", 2);
      expect(loadState(run).pr_urls).toEqual({ api: apiUrl, web: webUrl });

      // Both PRs are now linked to each other, including the reused api PR.
      const apiEdits = ghSubcommand("edit").filter((call) => call.argv[2] === apiUrl);
      expect(apiEdits.length).toBeGreaterThan(0);
      expect(argValue(apiEdits.at(-1)!.argv, "--body")).toContain(`- **web**: ${webUrl}`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a failed cross-link edit keeps both PR URLs, reports the failure, and exits non-zero",
    async () => {
      // PR numbers follow creation order (api #1, web #2), so web's edit can be targeted up front.
      setGhEnv({ PATO_GH_FAIL_EDIT: prUrlFor("web", 2) });
      const api = await createRepo({ dirName: "api", branch: "feat/edit-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/edit-web" });
      const run = writeRun({
        runId: "run-edit-fail",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).toBe(1);
      expect(result.out).toContain("partially failed");
      expect(result.out).toContain(`api: ${prUrlFor("api", 1)} (created, cross-linked)`);
      expect(result.out).toContain(
        `web: ${prUrlFor("web", 2)} (created, cross-link failed: gh pr edit failed (exit 1`,
      );

      // Both PRs exist and are recorded even though web's cross-link edit failed.
      expect(await remoteHasBranch(api.remotes.origin!, "feat/edit-api")).toBe(true);
      expect(await remoteHasBranch(web.remotes.origin!, "feat/edit-web")).toBe(true);
      expect(loadState(run).pr_urls).toEqual({ api: prUrlFor("api", 1), web: prUrlFor("web", 2) });

      // Both repos were attempted, in order; the failed web edit did not overwrite its body.
      expect(ghSubcommand("edit").map((call) => call.argv[2])).toEqual([
        prUrlFor("api", 1),
        prUrlFor("web", 2),
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "multi-repo --dry-run plans every repo and never pushes or calls gh",
    async () => {
      setGhEnv({ PATO_GH_AUTH: "fail" });
      const api = await createRepo({ dirName: "api", branch: "feat/dry-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/dry-web" });
      const run = writeRun({
        runId: "run-multi-dry",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });
      const stateBefore = readFileSync(run.statePath, "utf-8");

      const result = await runPato(["pr", run.runId, "--dry-run"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("git push -u origin feat/dry-api");
      expect(result.out).toContain("git push -u origin feat/dry-web");

      expect(await remoteHasBranch(api.remotes.origin!, "feat/dry-api")).toBe(false);
      expect(await remoteHasBranch(web.remotes.origin!, "feat/dry-web")).toBe(false);
      expect(ghCalls()).toEqual([]);
      expect(readFileSync(run.statePath, "utf-8")).toBe(stateBefore);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("pato pr: pre-flight failures push nothing", () => {
  for (const status of ["running", "planning", "aborted", "partial_failure"] as const) {
    test(
      `refuses to open PRs when the run status is "${status}"`,
      async () => {
        const repo = await createRepo({ dirName: "api", branch: "feat/status-gate" });
        const run = writeRun({
          runId: `run-status-${status}`,
          repos: [{ alias: "default", fixture: repo }],
          tasks: [{ id: "t1", title: "Gated", repo: "default" }],
          status,
        });

        const result = await runPato(["pr", run.runId]);
        expect(result.code).not.toBe(0);
        expect(result.err).toContain(`status is "${status}"`);
        expect(await remoteHasBranch(repo.remotes.origin!, "feat/status-gate")).toBe(false);
        expect(ghCalls()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "refuses when the feature branch does not exist locally",
    async () => {
      const repo = await createRepo({
        dirName: "api",
        branch: "feat/never-created",
        createBranch: false,
      });
      const run = writeRun({
        runId: "run-no-branch",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "Missing branch", repo: "default" }],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('feature branch "feat/never-created" does not exist locally');
      expect(await remoteHasBranch(repo.remotes.origin!, "feat/never-created")).toBe(false);
      expect(ghSubcommand("create")).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "multi-repo: a missing feature branch in repo 2 stops repo 1 from being pushed",
    async () => {
      const api = await createRepo({ dirName: "api", branch: "feat/preflight-api" });
      const web = await createRepo({
        dirName: "web",
        branch: "feat/preflight-web",
        createBranch: false,
      });
      const run = writeRun({
        runId: "run-preflight-branch",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('repository "web"');
      expect(result.err).toContain('feature branch "feat/preflight-web" does not exist locally');
      expect(await remoteHasBranch(api.remotes.origin!, "feat/preflight-api")).toBe(false);
      expect(await remoteHasBranch(web.remotes.origin!, "feat/preflight-web")).toBe(false);
      expect(ghCalls()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "refuses when the target remote is not configured",
    async () => {
      const repo = await createRepo({ dirName: "api", branch: "feat/no-remote" });
      const run = writeRun({
        runId: "run-no-remote",
        repos: [{ alias: "default", fixture: repo }],
        tasks: [{ id: "t1", title: "No remote", repo: "default" }],
      });

      const result = await runPato(["pr", run.runId, "--remote", "upstream"]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('git remote "upstream" is not configured');
      expect(await remoteHasBranch(repo.remotes.origin!, "feat/no-remote")).toBe(false);
      expect(ghCalls()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "multi-repo: a missing remote in repo 2 stops repo 1 from being pushed",
    async () => {
      const api = await createRepo({
        dirName: "api",
        branch: "feat/remote-api",
        remotes: ["origin", "upstream"],
      });
      const web = await createRepo({ dirName: "web", branch: "feat/remote-web" });
      const run = writeRun({
        runId: "run-remote-multi",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });

      const result = await runPato(["pr", run.runId, "--remote", "upstream"]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('repository "web"');
      expect(result.err).toContain('git remote "upstream" is not configured');
      // Nothing reached any bare remote: api has upstream but is held back by web's failure.
      expect(await remoteBranches(api.remotes.origin!)).toEqual([]);
      expect(await remoteBranches(api.remotes.upstream!)).toEqual([]);
      expect(await remoteBranches(web.remotes.origin!)).toEqual([]);
      expect(ghCalls()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "refuses when gh is not authenticated, before any repo is pushed",
    async () => {
      setGhEnv({ PATO_GH_AUTH: "fail" });
      const api = await createRepo({ dirName: "api", branch: "feat/unauth-api" });
      const web = await createRepo({ dirName: "web", branch: "feat/unauth-web" });
      const run = writeRun({
        runId: "run-unauth",
        repos: [
          { alias: "api", fixture: api },
          { alias: "web", fixture: web },
        ],
        tasks: [
          { id: "t1", title: "API part", repo: "api" },
          { id: "t2", title: "Web part", repo: "web" },
        ],
      });

      const result = await runPato(["pr", run.runId]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("not installed or not authenticated");
      expect(await remoteHasBranch(api.remotes.origin!, "feat/unauth-api")).toBe(false);
      expect(await remoteHasBranch(web.remotes.origin!, "feat/unauth-web")).toBe(false);

      // Only the auth probe reached gh; no PR was created or edited.
      const calls = ghCalls();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.argv[0] === "auth")).toBe(true);
      expect(ghSubcommand("create")).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );
});

// ============================================================================
// pato pr merge
// ============================================================================

/** A single-repo run whose `main` is on the remote and whose feature branch has two commits. */
async function createMergeRun(runId: string) {
  const repo = await createRepo({ dirName: "api", branch: `feat/${runId}` });
  await git(repo.path, ["push", "-q", "origin", "main"]);
  await git(repo.path, ["checkout", "-q", repo.branch]);
  writeFileSync(join(repo.path, "second.txt"), "more feature work\n", "utf-8");
  await git(repo.path, ["add", "-A"]);
  await git(repo.path, ["commit", "-q", "-m", "feat: second commit"]);
  await git(repo.path, ["checkout", "-q", "main"]);
  const baseSha = await git(repo.path, ["rev-parse", "main"]);
  const run = writeRun({
    runId,
    repos: [{ alias: "default", fixture: repo }],
    tasks: [{ id: "t1", title: "Mergeable change", repo: "default" }],
  });
  return { repo, run, baseSha };
}

/** Checks state.json against what really landed on the remote's main. */
async function expectMergedState(
  fixture: Awaited<ReturnType<typeof createMergeRun>>,
): Promise<{ mergeCommit: string; parents: string[] }> {
  const { repo, run, baseSha } = fixture;
  const landed = await git(repo.remotes.origin!, ["rev-parse", "main"]);
  const state = loadState(run);
  expect(landed).not.toBe(baseSha);
  expect(state.merge_commit).toBe(landed);
  expect(state.merge_base).toBe(baseSha);
  expect(Number.isNaN(Date.parse(state.merged_at!))).toBe(false);
  expect(state.pr).toEqual({ url: prUrlFor("api", 1), number: 1, state: "merged" });
  // The post-merge diff is computable from the local checkout.
  const diff = await git(repo.path, ["diff", "--name-only", baseSha, landed]);
  expect(diff.split("\n").sort()).toEqual(["api.txt", "second.txt"]);
  const [, ...parents] = (await git(repo.path, ["rev-list", "--parents", "-n", "1", landed])).split(
    " ",
  );
  return { mergeCommit: landed, parents };
}

describe("pato pr merge", () => {
  const cases = [
    { flags: [], method: "squash", deletes: true },
    { flags: ["--squash", "--delete-branch"], method: "squash", deletes: true },
    { flags: ["--merge", "--no-delete-branch"], method: "merge", deletes: false },
    { flags: ["--rebase"], method: "rebase", deletes: true },
  ];
  for (const [index, { flags, method, deletes }] of cases.entries()) {
    test(
      `merges with [${flags.join(" ")}] using ${method} and records the result`,
      async () => {
        const fixture = await createMergeRun(`run-merge-${index}`);
        const { repo, run } = fixture;
        expect((await runPato(["pr", run.runId])).code).toBe(0);

        const result = await runPato(["pr", "merge", run.runId, ...flags]);
        expect(result.err).toBe("");
        expect(result.code).toBe(0);

        const [merge] = ghSubcommand("merge");
        expect(merge!.argv).toContain(`--${method}`);
        expect(merge!.argv).not.toContain("--admin");
        expect(merge!.argv.includes("--delete-branch")).toBe(deletes);
        expect(await remoteHasBranch(repo.path, repo.branch)).toBe(!deletes);
        expect(await remoteHasBranch(repo.remotes.origin!, repo.branch)).toBe(!deletes);

        const { mergeCommit, parents } = await expectMergedState(fixture);
        expect(parents).toHaveLength(method === "merge" ? 2 : 1);
        expect(result.out).toContain(`PR #1 ${prUrlFor("api", 1)} (${method} merge)`);
        expect(result.out).toContain(`Merge commit: ${mergeCommit}`);
      },
      TEST_TIMEOUT_MS,
    );
  }

  for (const [mode, message] of [
    ["pending", "required checks have not completed: build"],
    ["fail", "required checks failed or were cancelled: build"],
    ["error", "could not verify required checks"],
  ] as const) {
    test(
      `refuses to merge when required checks report "${mode}"`,
      async () => {
        const { run } = await createMergeRun(`run-merge-checks-${mode}`);
        expect((await runPato(["pr", run.runId])).code).toBe(0);
        const before = readFileSync(run.statePath, "utf-8");
        setGhEnv({ PATO_GH_CHECKS: mode });

        const result = await runPato(["pr", "merge", run.runId]);
        expect(result.code).toBe(1);
        expect(result.err).toContain(message);
        expect(ghSubcommand("checks")).toHaveLength(1);
        expect(ghSubcommand("merge")).toHaveLength(0);
        expect(readFileSync(run.statePath, "utf-8")).toBe(before);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "merges when the PR has no required checks",
    async () => {
      const fixture = await createMergeRun("run-merge-no-checks");
      expect((await runPato(["pr", fixture.run.runId])).code).toBe(0);
      setGhEnv({ PATO_GH_CHECKS: "none" });

      expect((await runPato(["pr", "merge", fixture.run.runId])).code).toBe(0);
      expect(ghSubcommand("merge")).toHaveLength(1);
      await expectMergedState(fixture);
    },
    TEST_TIMEOUT_MS,
  );

  for (const mode of ["pass", "none"] as const) {
    test(
      `passes --admin to gh pr merge when required checks report "${mode}"`,
      async () => {
        const fixture = await createMergeRun(`run-merge-admin-${mode}`);
        expect((await runPato(["pr", fixture.run.runId])).code).toBe(0);
        setGhEnv({ PATO_GH_CHECKS: mode });

        const result = await runPato(["pr", "merge", fixture.run.runId, "--admin"]);
        expect(result.err).toBe("");
        expect(result.code).toBe(0);
        const [merge] = ghSubcommand("merge");
        expect(merge!.argv).toContain("--admin");
        expect(merge!.argv).toContain("--squash");
        await expectMergedState(fixture);
      },
      TEST_TIMEOUT_MS,
    );
  }

  for (const [mode, message] of [
    ["pending", "required checks have not completed: build (IN_PROGRESS)"],
    ["fail", "required checks failed or were cancelled: build (FAILURE)"],
  ] as const) {
    test(
      `refuses an --admin merge when required checks report "${mode}"`,
      async () => {
        const { run } = await createMergeRun(`run-merge-admin-${mode}`);
        expect((await runPato(["pr", run.runId])).code).toBe(0);
        const before = readFileSync(run.statePath, "utf-8");
        setGhEnv({ PATO_GH_CHECKS: mode });

        const result = await runPato(["pr", "merge", run.runId, "--admin"]);
        expect(result.code).toBe(1);
        expect(result.err).toContain(message);
        expect(ghSubcommand("merge")).toHaveLength(0);
        expect(readFileSync(run.statePath, "utf-8")).toBe(before);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "removes the run's real task worktrees and runner refs",
    async () => {
      const fixture = await createMergeRun("run-merge-cleanup");
      const { repo, run } = fixture;
      const worktree = join(createTempDir("pato-pr-worktree-"), "t1");
      const taskBranch = `pato/${run.runId}/t1`;
      await git(repo.path, ["worktree", "add", "-q", "-b", taskBranch, worktree, repo.branch]);
      await git(repo.path, ["update-ref", `refs/pato/${run.runId}/checkpoint`, "main"]);
      const state = loadState(run);
      state.tasks.t1!.worktree = worktree;
      writeStateAtomic(run.statePath, state);
      expect((await runPato(["pr", run.runId])).code).toBe(0);

      const result = await runPato(["pr", "merge", run.runId]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("Cleaned up 1 task worktree(s).");

      expect(existsSync(worktree)).toBe(false);
      expect(await git(repo.path, ["worktree", "list"])).not.toContain(worktree);
      expect(await remoteHasBranch(repo.path, taskBranch)).toBe(false);
      expect(await git(repo.path, ["for-each-ref", `refs/pato/${run.runId}`])).toBe("");
      expect(loadState(run).tasks.t1!.worktree).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "reconciles a PR already merged on GitHub without merging again",
    async () => {
      const fixture = await createMergeRun("run-merge-external");
      const { repo, run } = fixture;
      expect((await runPato(["pr", run.runId])).code).toBe(0);
      const external = await defaultPrCommandRunner.runGh(
        ["pr", "merge", "1", "--repo", "github.com/pato-test/api", "--squash"],
        repo.path,
      );
      expect(external.exitCode).toBe(0);

      const result = await runPato(["pr", "merge", run.runId, "--rebase", "--admin"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("reconciled: already merged on GitHub");
      // Only the external merge ran.
      expect(ghSubcommand("merge")).toHaveLength(1);
      await expectMergedState(fixture);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "finds a PR by branch on the chosen remote when state.json does not record it",
    async () => {
      const fixture = await createMergeRun("run-merge-unrecorded");
      const { repo, run } = fixture;
      await git(repo.path, ["remote", "rename", "origin", "upstream"]);
      // The stub's GitHub side always lives behind "origin".
      await git(repo.path, ["remote", "add", "origin", repo.remotes.origin!]);
      await git(repo.path, ["push", "-q", "upstream", repo.branch]);
      const created = await defaultPrCommandRunner.runGh(
        ["pr", "create", "--repo", "github.com/pato-test/api", "--head", repo.branch],
        repo.path,
      );
      expect(created.exitCode).toBe(0);

      const result = await runPato(["pr", "merge", run.runId, "--remote", "upstream"]);
      expect(result.code).toBe(0);
      expect(ghSubcommand("view")[0]!.argv[2]).toBe(repo.branch);
      await expectMergedState(fixture);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "fails clearly and leaves state.json untouched when the run has no PR",
    async () => {
      const { run } = await createMergeRun("run-merge-no-pr");
      const before = readFileSync(run.statePath, "utf-8");

      const result = await runPato(["pr", "merge", run.runId]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("no pull request found");
      expect(ghSubcommand("merge")).toHaveLength(0);
      expect(readFileSync(run.statePath, "utf-8")).toBe(before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "rejects conflicting or misplaced flags before calling gh",
    async () => {
      const { run } = await createMergeRun("run-merge-flags");
      const before = readFileSync(run.statePath, "utf-8");
      const exclusive = "--squash, --merge, and --rebase are mutually exclusive";
      const rejected: Array<[string[], string]> = [
        [["merge", run.runId, "--squash", "--merge"], exclusive],
        [["merge", run.runId, "--merge", "--rebase"], exclusive],
        [
          ["merge", run.runId, "--delete-branch", "--no-delete-branch"],
          "--delete-branch and --no-delete-branch are mutually exclusive",
        ],
        [["merge", run.runId, "--draft"], '--draft is not supported by "pato pr merge"'],
        [["merge", run.runId, "--title", "Nope"], "--title is not supported"],
        [["merge", run.runId, "--dry-run"], "--dry-run is not supported"],
        [["merge", run.runId, "--keep-branch"], "use --no-delete-branch"],
        [["merge", run.runId, "--remote="], "--remote must be a non-empty string"],
        [["merge", run.runId, "--fast"], "Unknown flag: --fast"],
        [["merge"], "Usage: pato pr merge <run-id>"],
        ...[
          "--squash",
          "--merge",
          "--rebase",
          "--delete-branch",
          "--no-delete-branch",
          "--admin",
        ].map((flag): [string[], string] => [
          [run.runId, flag],
          `${flag} is only supported by "pato pr merge"`,
        ]),
      ];

      for (const [argv, message] of rejected) {
        const result = await runPato(["pr", ...argv]);
        expect(result.code).toBe(1);
        expect(result.err).toContain(message);
      }
      expect(ghCalls()).toEqual([]);
      expect(readFileSync(run.statePath, "utf-8")).toBe(before);
    },
    TEST_TIMEOUT_MS,
  );
});

// ============================================================================
// Admin capability
// ============================================================================

describe("executePrCapabilitiesRun", () => {
  const probe = (runId: string) =>
    executePrCapabilitiesRun({
      runId,
      cwd: runsDir,
      runsDir,
      adapters: createDefaultAdapterRegistry(),
      runner: createOfflineRunner(),
    });
  const probedPaths = () =>
    ghCalls()
      .filter((call) => call.argv[0] === "repo" && call.argv[1] === "view")
      .map((call) => call.cwd);

  for (const [permission, canAdmin] of [
    ["ADMIN", true],
    ["MAINTAIN", false],
    ["error", false],
  ] as const) {
    test(
      `reports canAdmin ${canAdmin} in the run's repository when gh answers ${permission}`,
      async () => {
        const { repo, run } = await createMergeRun(`run-capability-${permission.toLowerCase()}`);
        setGhEnv({ PATO_GH_PERMISSION: permission });

        expect(await probe(run.runId)).toEqual({ canAdmin });
        expect(probedPaths()).toEqual([repo.path]);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "falls back to the repository in state.json when tasks.json is absent",
    async () => {
      const { repo, run } = await createMergeRun("run-capability-no-tasks");
      rmSync(join(run.runDir, "tasks.json"));
      setGhEnv({ PATO_GH_PERMISSION: "ADMIN" });

      expect(await probe(run.runId)).toEqual({ canAdmin: true });
      expect(probedPaths()).toEqual([repo.path]);
    },
    TEST_TIMEOUT_MS,
  );

  test("reports canAdmin false without calling gh when the run cannot be resolved", async () => {
    setGhEnv({ PATO_GH_PERMISSION: "ADMIN" });

    expect(await probe("run-capability-missing")).toEqual({ canAdmin: false });
    expect(ghCalls()).toEqual([]);
  });
});
