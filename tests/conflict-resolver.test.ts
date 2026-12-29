import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import {
  buildConflictResolverPrompt,
  CONFLICT_RESOLVER_SYSTEM_PROMPT,
  collectConflictSnapshot,
  DEFAULT_MAX_CONFLICT_ATTEMPTS,
  DEFAULT_MAX_CONFLICT_STEPS,
  findConflictMarkersInFiles,
  getConflictedFiles,
  isGitOperationInProgress,
  type ResolveConflictsOptions,
  resolveConflictsWithAgent,
} from "../src/engine/conflict-resolver.ts";
import { runGit } from "../src/engine/git.ts";
import { discoverRunLogs } from "../src/engine/logs-discovery.ts";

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

async function gitOk(cwd: string, args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf-8");
}

function writeRepoBinary(root: string, relPath: string, content: Buffer): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

async function commitAll(repo: string, message: string): Promise<void> {
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-m", message]);
}

async function initRepo(
  initialFiles: Record<string, string> = { "base.txt": "base\n" },
): Promise<string> {
  const repo = makeTempDir("pato-conflict-repo-");
  await gitOk(repo, ["init", "-b", "main"]);
  await gitOk(repo, ["config", "user.name", "Pato Test"]);
  await gitOk(repo, ["config", "user.email", "pato@example.com"]);
  await gitOk(repo, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(initialFiles)) {
    writeRepoFile(repo, relPath, content);
  }
  await commitAll(repo, "initial commit");
  return realpathSync(repo);
}

async function setupRebaseConflict(
  files: string[] = ["conflict.txt"],
  contents?: { base: string; feature: string; main: string },
): Promise<string> {
  const initial: Record<string, string> = {};
  for (const file of files) {
    initial[file] = contents?.base ?? "start\n";
  }
  const repo = await initRepo(initial);
  await gitOk(repo, ["checkout", "-b", "feature"]);
  for (const file of files) {
    writeRepoFile(repo, file, contents?.feature ?? `feature ${file}\n`);
  }
  await commitAll(repo, "feature change");
  await gitOk(repo, ["checkout", "main"]);
  for (const file of files) {
    writeRepoFile(repo, file, contents?.main ?? `main ${file}\n`);
  }
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  return repo;
}

async function setupMergeConflict(): Promise<string> {
  const repo = await initRepo({ "conflict.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "conflict.txt", "feature change\n");
  await commitAll(repo, "feature change");
  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "conflict.txt", "main change\n");
  await commitAll(repo, "main change");
  const merge = await runGit(["merge", "feature"], repo);
  expect(merge.exitCode).not.toBe(0);
  return repo;
}

async function setupMultiCommitRebaseConflict(): Promise<string> {
  const repo = await initRepo({ "one.txt": "start\n", "two.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "one.txt", "feature one\n");
  await commitAll(repo, "feature commit one");
  writeRepoFile(repo, "two.txt", "feature two\n");
  await commitAll(repo, "feature commit two");

  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "one.txt", "main one\n");
  writeRepoFile(repo, "two.txt", "main two\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);

  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["one.txt"]);
  return repo;
}

async function setupRebaseConflictWithCleanTrailingCommit(): Promise<string> {
  const repo = await initRepo({ "conflict.txt": "start\n", "trailing.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "conflict.txt", "feature conflict.txt\n");
  await commitAll(repo, "feature conflict commit");
  writeRepoFile(repo, "trailing.txt", "feature trailing\n");
  await commitAll(repo, "feature clean trailing commit");
  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "conflict.txt", "main conflict.txt\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["conflict.txt"]);
  return repo;
}

async function setupThreeCommitRebaseConflict(): Promise<string> {
  const files = ["one.txt", "two.txt", "three.txt"];
  const repo = await initRepo({
    "one.txt": "start\n",
    "two.txt": "start\n",
    "three.txt": "start\n",
  });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  for (const file of files) {
    writeRepoFile(repo, file, `feature ${file}\n`);
    await commitAll(repo, `feature ${file}`);
  }
  await gitOk(repo, ["checkout", "main"]);
  for (const file of files) {
    writeRepoFile(repo, file, `main ${file}\n`);
  }
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["one.txt"]);
  return repo;
}

async function setupOverwritingRebaseConflict(): Promise<string> {
  const repo = await initRepo({ "shared.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "shared.txt", "feature one\n");
  await commitAll(repo, "feature commit one");
  writeRepoFile(repo, "shared.txt", "feature two\n");
  await commitAll(repo, "feature commit two");
  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "shared.txt", "main change\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["shared.txt"]);
  return repo;
}

async function setupRebaseConflictWithPartiallyRedundantTrailingCommit(): Promise<string> {
  const repo = await initRepo({
    "conflict.txt": "start\n",
    "extra.txt": "start\n",
    "already.txt": "start\n",
  });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "conflict.txt", "feature conflict.txt\n");
  await commitAll(repo, "feature conflict commit");
  writeRepoFile(repo, "extra.txt", "feature extra\n");
  writeRepoFile(repo, "already.txt", "feature already\n");
  await commitAll(repo, "feature trailing commit");
  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "conflict.txt", "main conflict.txt\n");
  writeRepoFile(repo, "already.txt", "feature already\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["conflict.txt"]);
  return repo;
}

async function setupBinaryThreeStopRebaseConflict(): Promise<string> {
  const repo = await initRepo({ "one.txt": "start\n", "three.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "one.txt", "feature one\n");
  await commitAll(repo, "feature commit one");
  writeRepoBinary(
    repo,
    "two.bin",
    Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from("feature binary\n")]),
  );
  await commitAll(repo, "feature commit two");
  writeRepoFile(repo, "three.txt", "feature three\n");
  await commitAll(repo, "feature commit three");

  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "one.txt", "main one\n");
  writeRepoBinary(
    repo,
    "two.bin",
    Buffer.concat([Buffer.from([0x00, 0x02]), Buffer.from("main binary\n")]),
  );
  writeRepoFile(repo, "three.txt", "main three\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["one.txt"]);
  return repo;
}

async function setupRebaseConflictWithCleanTrailingCommitApplyBackend(): Promise<string> {
  const repo = await initRepo({ "conflict.txt": "start\n", "trailing.txt": "start\n" });
  await gitOk(repo, ["checkout", "-b", "feature"]);
  writeRepoFile(repo, "conflict.txt", "feature conflict.txt\n");
  await commitAll(repo, "feature conflict commit");
  writeRepoFile(repo, "trailing.txt", "feature trailing\n");
  await commitAll(repo, "feature clean trailing commit");
  await gitOk(repo, ["checkout", "main"]);
  writeRepoFile(repo, "conflict.txt", "main conflict.txt\n");
  await commitAll(repo, "main change");
  await gitOk(repo, ["checkout", "feature"]);
  const rebase = await runGit(["rebase", "--apply", "main"], repo);
  expect(rebase.exitCode).not.toBe(0);
  expect(await getConflictedFiles(repo)).toEqual(["conflict.txt"]);
  return repo;
}

async function resolveCurrentConflicts(worktreePath: string): Promise<string[]> {
  const files = await getConflictedFiles(worktreePath);
  for (const file of files) {
    writeRepoFile(worktreePath, file, `resolved ${file}\n`);
  }
  if (files.length > 0) {
    await gitOk(worktreePath, ["add", "--", ...files]);
  }
  return files;
}

function createStubAdapter(
  handler: (opts: AgentRunOptions, callIndex: number) => AgentRunResult | Promise<AgentRunResult>,
): { calls: AgentRunOptions[]; registry: AdapterRegistry } {
  const calls: AgentRunOptions[] = [];
  const adapter: AgentAdapter = {
    name: "stub",
    async run(opts) {
      calls.push(opts);
      mkdirSync(dirname(opts.logPath), { recursive: true });
      writeFileSync(
        opts.logPath,
        `${JSON.stringify({ type: "turn_end", call: calls.length })}\n`,
        "utf-8",
      );
      return await handler(opts, calls.length - 1);
    },
  };
  return { calls, registry: new AdapterRegistry([adapter]) };
}

function makeLogsDir(): string {
  return join(makeTempDir("pato-conflict-logs-"), "logs");
}

function makeOptions(
  worktreePath: string,
  logsDir: string,
  registry: AdapterRegistry,
  overrides: Partial<ResolveConflictsOptions> = {},
): ResolveConflictsOptions {
  return {
    worktreePath,
    strategy: "rebase",
    context: {
      runId: "run-conflict",
      repoAlias: "app",
      baseBranch: "main",
      featureBranch: "feature",
      specSummary: "Sync feature branch safely.",
      taskSummaries: [{ id: "t1", title: "Implement feature" }],
    },
    roleConfig: {
      harness: "stub",
      model: "stub-model",
      tools: ["read", "write", "edit", "bash"],
      mcp_tools: [],
      max_turns: 12,
      idle_timeout_sec: 30,
    },
    adapters: registry,
    logsDir,
    ...overrides,
  };
}

function expectMergedMarkers(findings: ReturnType<typeof findConflictMarkersInFiles>): void {
  expect(findings.map((finding) => finding.marker)).toEqual(["<<<<<<<", "=======", ">>>>>>>"]);
}

describe("conflict-resolver constants and prompt", () => {
  test("exports documented defaults and a focused system prompt", () => {
    expect(DEFAULT_MAX_CONFLICT_ATTEMPTS).toBe(2);
    expect(DEFAULT_MAX_CONFLICT_STEPS).toBe(20);
    expect(CONFLICT_RESOLVER_SYSTEM_PROMPT).toContain("conflict");
  });

  test("buildConflictResolverPrompt includes metadata, intent, snapshot, context files, and retry feedback", () => {
    const prompt = buildConflictResolverPrompt({
      strategy: "rebase",
      context: {
        runId: "run-123",
        repoAlias: "api",
        baseBranch: "main",
        featureBranch: "feat/run-123",
        specSummary: "Add rate limiting to the API.",
        taskSummaries: [{ id: "t1", title: "Implement limiter middleware" }],
      },
      snapshot: {
        conflictedFiles: ["src/app.ts"],
        statusOutput: "UU src/app.ts",
        diffOutput: "<<<<<<< HEAD\nold\n=======\nnew\n>>>>>>> feature",
      },
      attempt: 2,
      previousError: "Conflict markers remain at src/app.ts:10 (<<<<<<<).",
      contextFiles: [{ path: "AGENTS.md", content: "Follow repository conventions." }],
    });

    expect(prompt).toContain("Attempt 2");
    expect(prompt).toContain("run-123");
    expect(prompt).toContain("api");
    expect(prompt).toContain("main");
    expect(prompt).toContain("feat/run-123");
    expect(prompt).toContain("Add rate limiting to the API.");
    expect(prompt).toContain("t1");
    expect(prompt).toContain("Implement limiter middleware");
    expect(prompt).toContain("src/app.ts");
    expect(prompt).toContain("UU src/app.ts");
    expect(prompt).toContain("<<<<<<< HEAD");
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("Follow repository conventions.");
    expect(prompt).toContain("Previous Attempt Failure Feedback");
    expect(prompt).toContain("Conflict markers remain at src/app.ts:10");
    expect(prompt).toContain("GIT_EDITOR=true git rebase --continue");
    expect(prompt).toContain("git add");
    expect(prompt).toMatch(/Do not run `git push`/);
  });

  test("buildConflictResolverPrompt renders merge-specific instructions without retry feedback on attempt 1", () => {
    const prompt = buildConflictResolverPrompt({
      strategy: "merge",
      context: {
        runId: "run-merge",
        repoAlias: "web",
        baseBranch: "main",
        featureBranch: "feat/merge",
      },
      snapshot: { conflictedFiles: ["index.ts"], statusOutput: "", diffOutput: "" },
      attempt: 1,
    });

    expect(prompt).toContain("Merge Conflicts");
    expect(prompt).toContain("git commit --no-edit");
    expect(prompt).not.toContain("Previous Attempt Failure Feedback");
  });
});

describe("getConflictedFiles", () => {
  test("returns sorted normalized conflicted paths during a rebase conflict and [] when clean", async () => {
    const repo = await setupRebaseConflict(["z.txt", "a.txt", "dir/m.txt"]);

    expect(await getConflictedFiles(repo)).toEqual(["a.txt", "dir/m.txt", "z.txt"]);

    await gitOk(repo, ["rebase", "--abort"]);
    expect(await getConflictedFiles(repo)).toEqual([]);
  });

  test("returns conflicted paths during a merge conflict", async () => {
    const repo = await setupMergeConflict();
    expect(await getConflictedFiles(repo)).toEqual(["conflict.txt"]);
  });
});

describe("collectConflictSnapshot", () => {
  test("collects conflicted files, short status, and conflict diff", async () => {
    const repo = await setupRebaseConflict();

    const snapshot = await collectConflictSnapshot(repo);

    expect(snapshot.conflictedFiles).toEqual(["conflict.txt"]);
    expect(snapshot.statusOutput).toContain("UU conflict.txt");
    expect(snapshot.diffOutput).toContain("<<<<<<<");
    expect(snapshot.diffOutput).toContain("feature conflict.txt");
    expect(snapshot.diffOutput).toContain("main conflict.txt");
  });

  test("truncates the conflict diff via truncatePromptContext", async () => {
    const repo = await setupRebaseConflict(["conflict.txt"], {
      base: `${"x".repeat(1_000)}\n`,
      feature: `${"f".repeat(1_000)}\n`,
      main: `${"m".repeat(1_000)}\n`,
    });

    const snapshot = await collectConflictSnapshot(repo, 200);

    expect(snapshot.diffOutput.length).toBeLessThanOrEqual(200);
    expect(snapshot.diffOutput).toContain("truncated");
  });
});

describe("findConflictMarkersInFiles", () => {
  test("detects markers with accurate line numbers, ignores clean lines and missing files", async () => {
    const repo = await initRepo();
    writeRepoFile(
      repo,
      "markers.txt",
      [
        "before",
        "<<<<<<< HEAD",
        "ours",
        "=======",
        "theirs",
        ">>>>>>> feature",
        "not a marker <<<<<<< HEAD",
        " <<<<<<< indented",
        "<<<<<<<< eight",
        "=======not-a-marker",
        "after",
      ].join("\n"),
    );
    writeRepoFile(repo, "crlf.txt", "a\r\n<<<<<<< HEAD\r\nb\r\n=======\r\nc\r\n>>>>>>> x\r\n");
    writeRepoFile(repo, "clean.txt", "nothing to see here\n");

    const markers = findConflictMarkersInFiles(repo, [
      "markers.txt",
      "clean.txt",
      "missing.txt",
      "crlf.txt",
    ]);

    expect(markers).toEqual([
      { file: "markers.txt", line: 2, marker: "<<<<<<<" },
      { file: "markers.txt", line: 4, marker: "=======" },
      { file: "markers.txt", line: 6, marker: ">>>>>>>" },
      { file: "crlf.txt", line: 2, marker: "<<<<<<<" },
      { file: "crlf.txt", line: 4, marker: "=======" },
      { file: "crlf.txt", line: 6, marker: ">>>>>>>" },
    ]);
  });

  test("safely skips binary files containing NUL bytes", async () => {
    const repo = await initRepo();
    const binary = Buffer.concat([
      Buffer.from("<<<<<<< HEAD\n"),
      Buffer.from([0]),
      Buffer.from("=======\n>>>>>>> feature\n"),
    ]);
    writeFileSync(join(repo, "binary.dat"), binary);

    expect(findConflictMarkersInFiles(repo, ["binary.dat"])).toEqual([]);

    // Sanity check on a real git rebase conflict file as well.
    const conflictedRepo = await setupRebaseConflict();
    const findings = findConflictMarkersInFiles(conflictedRepo, ["conflict.txt"]);
    expectMergedMarkers(findings);
    expect(findings.map((finding) => finding.line)).toEqual([1, 3, 5]);
  });
});

describe("isGitOperationInProgress", () => {
  test("detects rebase and merge conflicts and reports clean repos as idle", async () => {
    const cleanRepo = await initRepo();
    expect(await isGitOperationInProgress(cleanRepo, "rebase")).toBe(false);
    expect(await isGitOperationInProgress(cleanRepo, "merge")).toBe(false);

    const rebaseRepo = await setupRebaseConflict();
    expect(await isGitOperationInProgress(rebaseRepo, "rebase")).toBe(true);
    expect(await isGitOperationInProgress(rebaseRepo, "merge")).toBe(false);

    const mergeRepo = await setupMergeConflict();
    expect(await isGitOperationInProgress(mergeRepo, "merge")).toBe(true);
    expect(await isGitOperationInProgress(mergeRepo, "rebase")).toBe(false);
  });
});

describe("resolveConflictsWithAgent", () => {
  test("resolves a rebase conflict when the agent completes the rebase itself", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const cont = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(cont.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(result.remainingConflictedFiles).toEqual([]);
    expect(result.leftoverMarkers).toEqual([]);
    expect(result.attemptsUsed).toBe(1);
    expect(result.logPaths).toEqual([join(logsDir, "sync-app-step1-attempt1.jsonl")]);
    expect(result.error).toBeUndefined();
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(await getConflictedFiles(repo)).toEqual([]);
    expect(readFileSync(join(repo, "conflict.txt"), "utf-8")).toContain("resolved conflict.txt");
    expect((await runGit(["merge-base", "--is-ancestor", "main", "feature"], repo)).exitCode).toBe(
      0,
    );
  });

  test("resolves a rebase conflict when the engine completes it after clean staging", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(result.attemptsUsed).toBe(1);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(readFileSync(join(repo, "conflict.txt"), "utf-8")).toContain("resolved conflict.txt");
    expect((await runGit(["merge-base", "--is-ancestor", "main", "feature"], repo)).exitCode).toBe(
      0,
    );
  });

  test("resolves a merge conflict when the agent commits the merge itself", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const commit = await runGit(["commit", "--no-edit"], opts.cwd);
      expect(commit.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(await isGitOperationInProgress(repo, "merge")).toBe(false);
    const parents = (await gitOk(repo, ["log", "-1", "--pretty=%P"])).trim().split(/\s+/);
    expect(parents.length).toBe(2);
  });

  test("resolves a merge conflict when the engine commits after clean staging", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(result.attemptsUsed).toBe(1);
    expect(await isGitOperationInProgress(repo, "merge")).toBe(false);
    expect(await getConflictedFiles(repo)).toEqual([]);
    const parents = (await gitOk(repo, ["log", "-1", "--pretty=%P"])).trim().split(/\s+/);
    expect(parents.length).toBe(2);
  });

  test("handles a multi-commit rebase where two consecutive commits conflict (engine continues)", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    expect(result.attemptsUsed).toBe(2);
    expect(result.logPaths.map((path) => basename(path))).toEqual([
      "sync-app-step1-attempt1.jsonl",
      "sync-app-step2-attempt1.jsonl",
    ]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(await getConflictedFiles(repo)).toEqual([]);
    expect(readFileSync(join(repo, "one.txt"), "utf-8")).toContain("resolved one.txt");
    expect(readFileSync(join(repo, "two.txt"), "utf-8")).toContain("resolved two.txt");
    expect(stub.calls.length).toBe(2);
  });

  test("handles a multi-commit rebase where the agent runs rebase --continue and hits the next conflict", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      // The first continue stops on the second conflict; the second continue finishes.
      await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    expect(result.attemptsUsed).toBe(2);
    expect(result.logPaths.map((path) => basename(path))).toEqual([
      "sync-app-step1-attempt1.jsonl",
      "sync-app-step2-attempt1.jsonl",
    ]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
  });

  test("fails with remaining conflicts when maxSteps is exceeded and does not abort git state", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.resolvedFiles).toEqual(["one.txt"]);
    expect(result.remainingConflictedFiles).toEqual(["two.txt"]);
    expect(result.leftoverMarkers.length).toBeGreaterThan(0);
    expect(result.leftoverMarkers.every((marker) => marker.file === "two.txt")).toBe(true);
    expect(result.attemptsUsed).toBe(1);
    expect(result.error).toContain("maximum of 1 step");
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(true);
    expect(await getConflictedFiles(repo)).toEqual(["two.txt"]);
  });

  test("retries when attempt 1 leaves conflict markers staged, succeeding on attempt 2", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (_opts, callIndex) => {
      if (callIndex === 0) {
        writeRepoFile(
          repo,
          "conflict.txt",
          "<<<<<<< HEAD\nmain conflict.txt\n=======\nfeature conflict.txt\n>>>>>>> feature\n",
        );
        await gitOk(repo, ["add", "conflict.txt"]);
      } else {
        writeRepoFile(repo, "conflict.txt", "resolved conflict.txt\n");
        await gitOk(repo, ["add", "conflict.txt"]);
      }
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(2);
    expect(result.logPaths.map((path) => basename(path))).toEqual([
      "sync-app-step1-attempt1.jsonl",
      "sync-app-step1-attempt2.jsonl",
    ]);
    expect(stub.calls.length).toBe(2);
    expect(stub.calls[0]?.prompt).not.toContain("Previous Attempt Failure Feedback");
    expect(stub.calls[1]?.prompt).toContain("Previous Attempt Failure Feedback");
    expect(stub.calls[1]?.prompt).toContain("Conflict markers remain");
    expect(stub.calls[1]?.prompt).toContain("conflict.txt");
  });

  test("retries when attempt 1 leaves unmerged index entries", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts, callIndex) => {
      if (callIndex === 1) {
        await resolveCurrentConflicts(opts.cwd);
      }
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(2);
    expect(stub.calls[1]?.prompt).toContain("Unmerged index entries remain");
    expect(stub.calls[1]?.prompt).toContain("conflict.txt");
  });

  test("fails cleanly with populated conflicts and markers when attempts are exhausted", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(() => ({
      rawOutput: "no changes",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(DEFAULT_MAX_CONFLICT_ATTEMPTS);
    expect(result.logPaths.length).toBe(DEFAULT_MAX_CONFLICT_ATTEMPTS);
    expect(result.remainingConflictedFiles).toEqual(["conflict.txt"]);
    expectMergedMarkers(result.leftoverMarkers);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.error).toContain("Conflict resolution failed after 2 attempt(s)");
    expect(result.error).toContain("Unmerged index entries remain");
    // Resolver must not abort or otherwise mutate the git operation on failure.
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(true);
    expect(await getConflictedFiles(repo)).toEqual(["conflict.txt"]);
  });

  test("respects a custom maxAttempts bound", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(() => ({ rawOutput: "", exitCode: 0, timedOut: false }));

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxAttempts: 1 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(stub.calls.length).toBe(1);
    expect(result.logPaths.length).toBe(1);
  });

  test("rejects invalid maxAttempts and maxSteps values", async () => {
    const repo = await initRepo();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(() => ({ rawOutput: "", exitCode: 0, timedOut: false }));

    await expect(
      resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry, { maxAttempts: 0 })),
    ).rejects.toThrow(/maxAttempts/);
    await expect(
      resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry, { maxSteps: 0 })),
    ).rejects.toThrow(/maxSteps/);
    expect(stub.calls.length).toBe(0);
  });

  test("returns resolved immediately when there is nothing to resolve", async () => {
    const repo = await initRepo();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(() => ({ rawOutput: "", exitCode: 0, timedOut: false }));

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.attemptsUsed).toBe(0);
    expect(result.logPaths).toEqual([]);
    expect(stub.calls.length).toBe(0);
  });

  test("fails when a timed-out or failing agent aborts the git operation unexpectedly", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await runGit(["rebase", "--abort"], opts.cwd);
      return { rawOutput: "interrupted", exitCode: 1, timedOut: true };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.remainingConflictedFiles).toEqual([]);
    expect(result.leftoverMarkers).toEqual([]);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.error).toContain("no longer in progress");
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
  });

  test("writes discoverable .jsonl logs with hyphen-separated names even for role-like repo aliases", async () => {
    const repo = await setupRebaseConflict();
    const runDir = makeTempDir("pato-conflict-run-");
    const logsDir = join(runDir, "logs");
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, {
        context: {
          runId: "run-logs",
          repoAlias: "builder",
          baseBranch: "main",
          featureBranch: "feature",
        },
      }),
    );

    expect(result.resolved).toBe(true);
    const expectedPath = join(logsDir, "sync-builder-step1-attempt1.jsonl");
    expect(result.logPaths).toEqual([expectedPath]);
    const entries = discoverRunLogs(runDir);
    expect(entries.length).toBe(1);
    expect(entries[0]?.filename).toBe("sync-builder-step1-attempt1.jsonl");
    expect(entries[0]?.format).toBe("jsonl");
    expect(entries[0]?.role).toBe("other");
    expect(entries[0]?.taskId).toBeUndefined();
    expect(entries[0]?.path).toBe(expectedPath);
  });

  test("sanitizes repo aliases containing path separators or spaces for log filenames", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, {
        context: {
          runId: "run-sanitize",
          repoAlias: "team/api service",
          baseBranch: "main",
          featureBranch: "feature",
        },
      }),
    );

    expect(result.resolved).toBe(true);
    expect(result.logPaths).toEqual([join(logsDir, "sync-team-api-service-step1-attempt1.jsonl")]);
    expect(readFileSync(result.logPaths[0]!, "utf-8")).toContain("turn_end");
  });

  test("does not commit staged conflict markers when the working copy was cleaned without restaging", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts, callIndex) => {
      if (callIndex === 0) {
        // Stage marker content, then strip the markers only from the working copy.
        writeRepoFile(
          opts.cwd,
          "conflict.txt",
          "<<<<<<< HEAD\nmain change\n=======\nfeature change\n>>>>>>> feature\n",
        );
        await gitOk(opts.cwd, ["add", "conflict.txt"]);
        writeRepoFile(opts.cwd, "conflict.txt", "resolved conflict.txt\n");
      } else {
        writeRepoFile(opts.cwd, "conflict.txt", "resolved conflict.txt\n");
        await gitOk(opts.cwd, ["add", "conflict.txt"]);
      }
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(2);
    expect(stub.calls[1]?.prompt).toContain("Conflict markers remain");
    expect(stub.calls[1]?.prompt).toContain("conflict.txt");
    const committed = await gitOk(repo, ["show", "HEAD:conflict.txt"]);
    expect(committed).toBe("resolved conflict.txt\n");
    expect(committed).not.toContain("<<<<<<<");
  });

  test("fails when staged conflict markers remain while the working copy is clean", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      writeRepoFile(
        opts.cwd,
        "conflict.txt",
        "<<<<<<< HEAD\nmain change\n=======\nfeature change\n>>>>>>> feature\n",
      );
      await gitOk(opts.cwd, ["add", "conflict.txt"]);
      writeRepoFile(opts.cwd, "conflict.txt", "resolved conflict.txt\n");
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(DEFAULT_MAX_CONFLICT_ATTEMPTS);
    expect(result.remainingConflictedFiles).toEqual([]);
    expectMergedMarkers(result.leftoverMarkers);
    expect(result.leftoverMarkers.every((marker) => marker.file === "conflict.txt")).toBe(true);
    expect(result.error).toContain("Conflict resolution failed after 2 attempt(s)");
    // The engine must not have committed the staged markers.
    expect(await isGitOperationInProgress(repo, "merge")).toBe(true);
    expect(await gitOk(repo, ["show", "HEAD:conflict.txt"])).toBe("main change\n");
  });

  test("fails when committed content contains conflict markers even if working copy and index are clean", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      writeRepoFile(
        opts.cwd,
        "conflict.txt",
        "<<<<<<< HEAD\nmain change\n=======\nfeature change\n>>>>>>> feature\n",
      );
      await gitOk(opts.cwd, ["add", "conflict.txt"]);
      const commit = await runGit(["commit", "--no-edit"], opts.cwd);
      expect(commit.exitCode).toBe(0);
      // Clean both the working copy and index after committing the markers.
      writeRepoFile(opts.cwd, "conflict.txt", "resolved conflict.txt\n");
      await gitOk(opts.cwd, ["add", "conflict.txt"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expectMergedMarkers(result.leftoverMarkers);
    expect(result.error).toContain("committed content");
  });

  test("does not allow an agent to bypass maxSteps by resolving multiple commits in one session", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["two.txt"]);
      await resolveCurrentConflicts(opts.cwd);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    expect(result.error).toContain("maximum of 1 step");
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
  });

  test("tracks and verifies paths resolved by hidden later commits within the step budget", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["two.txt"]);
      writeRepoFile(
        opts.cwd,
        "two.txt",
        "<<<<<<< HEAD\nmain two\n=======\nfeature two\n>>>>>>> feature\n",
      );
      await gitOk(opts.cwd, ["add", "two.txt"]);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).toBe(0);
      // Leave committed markers behind while cleaning the index and working copy.
      writeRepoFile(opts.cwd, "two.txt", "resolved two.txt\n");
      await gitOk(opts.cwd, ["add", "two.txt"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["one.txt"]);
    expect(result.leftoverMarkers.length).toBe(3);
    expect(result.leftoverMarkers.every((marker) => marker.file === "two.txt")).toBe(true);
    expect(result.error).toContain("committed content");
  });

  test("succeeds when an agent resolves both commits within the allowed step budget", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      await resolveCurrentConflicts(opts.cwd);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 2 }),
    );

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    expect(result.attemptsUsed).toBe(1);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
  });

  test("fails when an agent exits zero after aborting the rebase", async () => {
    const repo = await setupRebaseConflict();
    const logsDir = makeLogsDir();
    const branchBefore = await gitOk(repo, ["rev-parse", "feature"]);
    const stub = createStubAdapter(async (opts) => {
      await runGit(["rebase", "--abort"], opts.cwd);
      return { rawOutput: "aborted", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.error).toContain("no longer in progress");
    expect(result.error?.toLowerCase()).toContain("aborted");
    expect(await gitOk(repo, ["rev-parse", "feature"])).toBe(branchBefore);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
  });

  test("fails when an agent exits zero after aborting the merge", async () => {
    const repo = await setupMergeConflict();
    const logsDir = makeLogsDir();
    const headBefore = await gitOk(repo, ["rev-parse", "HEAD"]);
    const stub = createStubAdapter(async (opts) => {
      await runGit(["merge", "--abort"], opts.cwd);
      return { rawOutput: "aborted", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.error).toContain("no longer in progress");
    expect(result.error?.toLowerCase()).toContain("aborted");
    expect(await gitOk(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(await isGitOperationInProgress(repo, "merge")).toBe(false);
  });

  test("preserves exact conflicted pathnames with significant whitespace", async () => {
    const spacedName = " spaced name.txt ";
    const repo = await setupRebaseConflict([spacedName]);

    expect(await getConflictedFiles(repo)).toEqual([spacedName]);
    const markers = findConflictMarkersInFiles(repo, [spacedName]);
    expectMergedMarkers(markers);
    expect(markers.every((marker) => marker.file === spacedName)).toBe(true);
    expect(findConflictMarkersInFiles(repo, [spacedName.trim()])).toEqual([]);

    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      expect(opts.prompt).toContain(spacedName);
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(true);
    expect(result.resolvedFiles).toEqual([spacedName]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(readFileSync(join(repo, spacedName), "utf-8")).toContain("resolved");
  });

  test("does not count clean trailing rebase commits against maxSteps when the agent completes the rebase", async () => {
    const repo = await setupRebaseConflictWithCleanTrailingCommit();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const cont = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(cont.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(readFileSync(join(repo, "trailing.txt"), "utf-8")).toBe("feature trailing\n");
  });

  test("counts every conflict resolved within one agent session against maxSteps", async () => {
    const repo = await setupThreeCommitRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["two.txt"]);
      await resolveCurrentConflicts(opts.cwd);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["three.txt"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 2 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    expect(result.remainingConflictedFiles).toEqual(["three.txt"]);
    expect(result.leftoverMarkers.length).toBeGreaterThan(0);
    expect(result.leftoverMarkers.every((marker) => marker.file === "three.txt")).toBe(true);
    expect(result.error).toContain("maximum of 2 step");
    expect(stub.calls.length).toBe(1);
    expect(await getConflictedFiles(repo)).toEqual(["three.txt"]);
  });

  test("fails when markers committed in an earlier rebased commit are later overwritten cleanly", async () => {
    const repo = await setupOverwritingRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      writeRepoFile(
        opts.cwd,
        "shared.txt",
        "<<<<<<< HEAD\nmain change\n=======\nfeature one\n>>>>>>> feature\n",
      );
      await gitOk(opts.cwd, ["add", "shared.txt"]);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["shared.txt"]);
      writeRepoFile(opts.cwd, "shared.txt", "final clean\n");
      await gitOk(opts.cwd, ["add", "shared.txt"]);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).toBe(0);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expectMergedMarkers(result.leftoverMarkers);
    expect(result.leftoverMarkers.every((marker) => marker.file === "shared.txt")).toBe(true);
    expect(result.error).toContain("committed content");
    expect(readFileSync(join(repo, "shared.txt"), "utf-8")).toBe("final clean\n");
  });

  test("fails when a rebase --continue stops at another conflict after markers were committed", async () => {
    const repo = await setupOverwritingRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      writeRepoFile(
        opts.cwd,
        "shared.txt",
        "<<<<<<< HEAD\nmain change\n=======\nfeature one\n>>>>>>> feature\n",
      );
      await gitOk(opts.cwd, ["add", "shared.txt"]);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["shared.txt"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, logsDir, stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.remainingConflictedFiles).toEqual(["shared.txt"]);
    expect(result.leftoverMarkers.length).toBeGreaterThanOrEqual(3);
    expect(result.leftoverMarkers.every((marker) => marker.file === "shared.txt")).toBe(true);
    expect(result.error).toContain("committed content");
    expect(stub.calls.length).toBe(1);
  });

  test("does not count a cleanly replayed partially redundant trailing commit against maxSteps", async () => {
    const repo = await setupRebaseConflictWithPartiallyRedundantTrailingCommit();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(await getConflictedFiles(repo)).toEqual([]);
    expect(readFileSync(join(repo, "conflict.txt"), "utf-8")).toContain("resolved conflict.txt");
    expect(readFileSync(join(repo, "extra.txt"), "utf-8")).toBe("feature extra\n");
    expect(readFileSync(join(repo, "already.txt"), "utf-8")).toBe("feature already\n");
  });

  test("counts a hidden binary conflict resolved in the same agent session against maxSteps", async () => {
    const repo = await setupBinaryThreeStopRebaseConflict();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      const first = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(first.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["two.bin"]);
      await gitOk(opts.cwd, ["checkout", "REBASE_HEAD", "--", "two.bin"]);
      expect(await getConflictedFiles(opts.cwd)).toEqual([]);
      const second = await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      expect(second.exitCode).not.toBe(0);
      expect(await getConflictedFiles(opts.cwd)).toEqual(["three.txt"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 2 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(stub.calls.length).toBe(1);
    expect(result.resolvedFiles).toEqual(["one.txt", "two.bin"]);
    expect(result.remainingConflictedFiles).toEqual(["three.txt"]);
    expect(result.leftoverMarkers.length).toBeGreaterThan(0);
    expect(result.leftoverMarkers.every((marker) => marker.file === "three.txt")).toBe(true);
    expect(result.error).toContain("maximum of 2 step");
    expect(await getConflictedFiles(repo)).toEqual(["three.txt"]);
  });

  test("does not count clean trailing commits against maxSteps with git rebase --apply", async () => {
    const repo = await setupRebaseConflictWithCleanTrailingCommitApplyBackend();
    const logsDir = makeLogsDir();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, logsDir, stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(true);
    expect(result.attemptsUsed).toBe(1);
    expect(result.resolvedFiles).toEqual(["conflict.txt"]);
    expect(await isGitOperationInProgress(repo, "rebase")).toBe(false);
    expect(readFileSync(join(repo, "conflict.txt"), "utf-8")).toContain("resolved conflict.txt");
    expect(readFileSync(join(repo, "trailing.txt"), "utf-8")).toBe("feature trailing\n");
  });
});

describe("resolveConflictsWithAgent in a detached linked worktree", () => {
  async function setupDetachedConflict(): Promise<{
    repo: string;
    worktree: string;
    featureSha: string;
  }> {
    const repo = await initRepo({ "conflict.txt": "start\n" });
    await gitOk(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "conflict.txt", "feature change\n");
    await commitAll(repo, "feature change");
    await gitOk(repo, ["checkout", "main"]);
    writeRepoFile(repo, "conflict.txt", "main change\n");
    await commitAll(repo, "main change");
    const featureSha = (await gitOk(repo, ["rev-parse", "feature"])).trim();
    const worktree = join(makeTempDir("pato-conflict-wt-"), "wt");
    await gitOk(repo, ["worktree", "add", "--detach", worktree, "feature"]);
    expect((await runGit(["rebase", "main"], worktree)).exitCode).not.toBe(0);
    return { repo, worktree, featureSha };
  }

  test("succeeds when the agent completes the rebase itself", async () => {
    const { repo, worktree, featureSha } = await setupDetachedConflict();
    const { registry } = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      return { exitCode: 0, rawOutput: "done", timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(worktree, makeLogsDir(), registry));

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
    expect((await gitOk(repo, ["rev-parse", "feature"])).trim()).toBe(featureSha);
    expect((await runGit(["merge-base", "--is-ancestor", "main", "HEAD"], worktree)).exitCode).toBe(
      0,
    );
  });

  test("succeeds when the engine completes the rebase", async () => {
    const { worktree } = await setupDetachedConflict();
    const { registry } = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { exitCode: 0, rawOutput: "done", timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(worktree, makeLogsDir(), registry));

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
    expect(await isGitOperationInProgress(worktree, "rebase")).toBe(false);
  });

  test("fails when the agent exits zero after aborting the rebase", async () => {
    const { worktree } = await setupDetachedConflict();
    const { registry } = createStubAdapter(async (opts) => {
      await runGit(["rebase", "--abort"], opts.cwd);
      return { exitCode: 0, rawOutput: "aborted", timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(worktree, makeLogsDir(), registry));

    expect(result.resolved).toBe(false);
    expect(result.error).toContain("aborted");
  });

  test("succeeds when the agent times out only after completing the rebase", async () => {
    const { worktree } = await setupDetachedConflict();
    const { registry } = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      return { exitCode: 1, rawOutput: "", timedOut: true };
    });

    const result = await resolveConflictsWithAgent(makeOptions(worktree, makeLogsDir(), registry));

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
  });

  test("succeeds when the resolution makes the rebased commit empty", async () => {
    const { repo, worktree } = await setupDetachedConflict();
    const { registry } = createStubAdapter(async (opts) => {
      writeRepoFile(opts.cwd, "conflict.txt", "main change\n");
      await gitOk(opts.cwd, ["add", "conflict.txt"]);
      return { exitCode: 0, rawOutput: "kept base side", timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(worktree, makeLogsDir(), registry));

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
    expect((await gitOk(worktree, ["rev-parse", "HEAD"])).trim()).toBe(
      (await gitOk(repo, ["rev-parse", "main"])).trim(),
    );
  });
});

describe("resolveConflictsWithAgent unstaged edits", () => {
  async function stageThenEdit(cwd: string): Promise<void> {
    writeRepoFile(cwd, "conflict.txt", "provisional\n");
    await gitOk(cwd, ["add", "conflict.txt"]);
    writeRepoFile(cwd, "conflict.txt", "final\n");
  }

  for (const strategy of ["merge", "rebase"] as const) {
    test(`asks the agent to restage before completing the ${strategy}`, async () => {
      const repo = strategy === "merge" ? await setupMergeConflict() : await setupRebaseConflict();
      const stub = createStubAdapter(async (opts, callIndex) => {
        if (callIndex === 0) {
          await stageThenEdit(opts.cwd);
        } else {
          await gitOk(opts.cwd, ["add", "conflict.txt"]);
        }
        return { rawOutput: "", exitCode: 0, timedOut: false };
      });

      const result = await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry, { strategy }),
      );

      expect(result.resolved).toBe(true);
      expect(result.attemptsUsed).toBe(2);
      expect(stub.calls[1]?.prompt).toContain("Unstaged changes remain in: conflict.txt");
      expect(await gitOk(repo, ["show", "HEAD:conflict.txt"])).toBe("final\n");
    });
  }

  test("does not commit while the agent keeps leaving edits unstaged", async () => {
    const repo = await setupMergeConflict();
    const stub = createStubAdapter(async (opts) => {
      await stageThenEdit(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, makeLogsDir(), stub.registry, { strategy: "merge" }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(DEFAULT_MAX_CONFLICT_ATTEMPTS);
    expect(result.resolvedFiles).toEqual([]);
    expect(result.error).toContain("Unstaged changes remain");
    expect(await isGitOperationInProgress(repo, "merge")).toBe(true);
  });

  test("detects a resolved file recreated as untracked and an edited unrelated file", async () => {
    const repo = await setupMergeConflict();
    const stub = createStubAdapter(async (opts, callIndex) => {
      if (callIndex === 0) {
        await gitOk(opts.cwd, ["rm", "-f", "conflict.txt"]);
        writeRepoFile(opts.cwd, "conflict.txt", "recreated\n");
      } else if (callIndex === 1) {
        await gitOk(opts.cwd, ["add", "conflict.txt"]);
        writeRepoFile(opts.cwd, "other.txt", "follow-up fix\n");
      } else {
        await gitOk(opts.cwd, ["add", "other.txt"]);
      }
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });
    writeRepoFile(repo, "other.txt", "other\n");
    await gitOk(repo, ["add", "other.txt"]);

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, makeLogsDir(), stub.registry, { strategy: "merge", maxAttempts: 3 }),
    );

    expect(result.resolved).toBe(true);
    expect(stub.calls[1]?.prompt).toContain("Unstaged changes remain in: conflict.txt");
    expect(stub.calls[2]?.prompt).toContain("Unstaged changes remain in: other.txt");
    expect(await gitOk(repo, ["show", "HEAD:other.txt"])).toBe("follow-up fix\n");
  });

  for (const stageLateEdit of [false, true]) {
    test(`fails when the agent commits and then ${stageLateEdit ? "stages" : "leaves"} a later edit`, async () => {
      const repo = await setupMergeConflict();
      const stub = createStubAdapter(async (opts) => {
        await resolveCurrentConflicts(opts.cwd);
        await gitOk(opts.cwd, ["commit", "--no-edit"]);
        writeRepoFile(opts.cwd, "conflict.txt", "late edit\n");
        if (stageLateEdit) {
          await gitOk(opts.cwd, ["add", "conflict.txt"]);
        }
        return { rawOutput: "", exitCode: 0, timedOut: false };
      });

      const result = await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry, { strategy: "merge" }),
      );

      expect(result.resolved).toBe(false);
      expect(result.resolvedFiles).toEqual([]);
      expect(result.error).toContain("were not committed: conflict.txt");
    });
  }
});

describe("resolveConflictsWithAgent with a first resolution that drops its commit", () => {
  async function resolveBothInOneSession(cwd: string, second: string): Promise<void> {
    // Taking the upstream version makes the first commit empty, so Git drops it.
    writeRepoFile(cwd, "one.txt", "main one\n");
    await gitOk(cwd, ["add", "one.txt"]);
    expect((await runGit(["rebase", "--continue"], cwd, { GIT_EDITOR: "true" })).exitCode).not.toBe(
      0,
    );
    expect(await getConflictedFiles(cwd)).toEqual(["two.txt"]);
    writeRepoFile(cwd, "two.txt", second);
    await gitOk(cwd, ["add", "two.txt"]);
    await gitOk(cwd, ["-c", "core.editor=true", "rebase", "--continue"]);
  }

  test("counts both stops and tracks the later file", async () => {
    for (const maxSteps of [1, 2]) {
      const repo = await setupMultiCommitRebaseConflict();
      const stub = createStubAdapter(async (opts) => {
        await resolveBothInOneSession(opts.cwd, "resolved two.txt\n");
        return { rawOutput: "", exitCode: 0, timedOut: false };
      });

      const result = await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry, { maxSteps }),
      );

      expect((await gitOk(repo, ["rev-list", "--count", "main..HEAD"])).trim()).toBe("1");
      expect(result.resolved).toBe(maxSteps === 2);
      expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    }
  });

  async function advanceAndStageSecond(cwd: string): Promise<void> {
    writeRepoFile(cwd, "one.txt", "main one\n");
    await gitOk(cwd, ["add", "one.txt"]);
    expect((await runGit(["rebase", "--continue"], cwd, { GIT_EDITOR: "true" })).exitCode).not.toBe(
      0,
    );
    expect(await getConflictedFiles(cwd)).toEqual(["two.txt"]);
    writeRepoFile(cwd, "two.txt", "resolved two.txt\n");
    await gitOk(cwd, ["add", "two.txt"]);
  }

  test("enforces maxSteps when the engine has to finish the second stop", async () => {
    for (const maxSteps of [1, 2]) {
      const repo = await setupMultiCommitRebaseConflict();
      const stub = createStubAdapter(async (opts) => {
        await advanceAndStageSecond(opts.cwd);
        return { rawOutput: "", exitCode: 0, timedOut: false };
      });

      const result = await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry, { maxSteps }),
      );

      expect(result.resolved).toBe(maxSteps === 2);
      expect(result.attemptsUsed).toBe(1);
      expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
      expect(await isGitOperationInProgress(repo, "rebase")).toBe(maxSteps === 1);
      if (maxSteps === 1) {
        expect(result.error).toContain("exceeded the maximum of 1 step(s)");
      }
    }
  });

  test("keeps the step count when the second stop needs a retry", async () => {
    const repo = await setupThreeCommitRebaseConflict();
    const stub = createStubAdapter(async (opts, callIndex) => {
      if (callIndex === 0) {
        await advanceAndStageSecond(opts.cwd);
        writeRepoFile(opts.cwd, "two.txt", "unstaged\n");
      } else if (callIndex === 1) {
        await gitOk(opts.cwd, ["add", "two.txt"]);
      } else {
        await resolveCurrentConflicts(opts.cwd);
      }
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, makeLogsDir(), stub.registry, { maxSteps: 2 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.attemptsUsed).toBe(2);
    expect(result.error).toContain("exceeded the maximum of 2 step(s)");
    expect(result.logPaths.map((path) => basename(path))).toEqual([
      "sync-app-step1-attempt1.jsonl",
      "sync-app-step2-attempt2.jsonl",
    ]);
  });

  test("counts steps passed by an agent run that then throws", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const stub = createStubAdapter(async (opts) => {
      await advanceAndStageSecond(opts.cwd);
      throw new Error("session crashed");
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, makeLogsDir(), stub.registry, { maxSteps: 1 }),
    );

    expect(result.resolved).toBe(false);
    expect(result.error).toContain("exceeded the maximum of 1 step(s)");
  });

  for (const backend of ["merge", "apply"] as const) {
    test(`asks to restage a removed and recreated file at a later stop (${backend} backend)`, async () => {
      const repo = await setupMultiCommitRebaseConflict();
      if (backend === "apply") {
        await gitOk(repo, ["rebase", "--abort"]);
        expect((await runGit(["rebase", "--apply", "main"], repo)).exitCode).not.toBe(0);
      }
      const stub = createStubAdapter(async (opts, callIndex) => {
        if (callIndex === 0) {
          // The apply backend refuses to continue an emptied commit, so keep a change.
          writeRepoFile(opts.cwd, "one.txt", "resolved one.txt\n");
          await gitOk(opts.cwd, ["add", "one.txt"]);
          expect(
            (await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" })).exitCode,
          ).not.toBe(0);
          await gitOk(opts.cwd, ["rm", "-f", "two.txt"]);
          writeRepoFile(opts.cwd, "two.txt", "recreated\n");
        } else {
          await gitOk(opts.cwd, ["add", "two.txt"]);
        }
        return { rawOutput: "", exitCode: 0, timedOut: false };
      });

      const result = await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry),
      );

      expect(result.error).toBeUndefined();
      expect(result.resolved).toBe(true);
      expect(result.attemptsUsed).toBe(2);
      expect(stub.calls[1]?.prompt).toContain("Unstaged changes remain in: two.txt");
      expect(await gitOk(repo, ["show", "HEAD:two.txt"])).toBe("recreated\n");
      expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    });
  }

  test("rejects markers committed for the later file", async () => {
    const repo = await setupMultiCommitRebaseConflict();
    const stub = createStubAdapter(async (opts) => {
      await resolveBothInOneSession(
        opts.cwd,
        "<<<<<<< HEAD\nmain two\n=======\nfeature two\n>>>>>>> feature\n",
      );
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, makeLogsDir(), stub.registry));

    expect(result.resolved).toBe(false);
    expect(result.leftoverMarkers.map((match) => match.file)).toEqual([
      "two.txt",
      "two.txt",
      "two.txt",
    ]);
    expect(result.error).toContain("committed content");
  });
});

describe("resolveConflictsWithAgent merge history", () => {
  test("ignores markers in older incoming commits that the incoming tip removed", async () => {
    const repo = await initRepo({ "conflict.txt": "start\n" });
    await gitOk(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "conflict.txt", "<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n");
    await commitAll(repo, "accidentally commit markers");
    writeRepoFile(repo, "conflict.txt", "feature change\n");
    await commitAll(repo, "remove markers");
    await gitOk(repo, ["checkout", "main"]);
    writeRepoFile(repo, "conflict.txt", "main change\n");
    await commitAll(repo, "main change");
    expect((await runGit(["merge", "feature"], repo)).exitCode).not.toBe(0);
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(
      makeOptions(repo, makeLogsDir(), stub.registry, { strategy: "merge" }),
    );

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
    expect(result.leftoverMarkers).toEqual([]);
  });
});

describe("resolveConflictsWithAgent commit replay compatibility", () => {
  const numbered = (first: string, last: string): string =>
    `${[first, "2", "3", "4", "5", "6", "7", "8", "9", last].join("\n")}\n`;

  /** Conflicting, cleanly replayed (needs a content merge), then conflicting commit. */
  async function setupCleanCommitBetweenConflicts(): Promise<string> {
    const repo = await initRepo({
      "one.txt": "start\n",
      "shared.txt": numbered("1", "10"),
      "two.txt": "start\n",
    });
    await gitOk(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "one.txt", "feature one\n");
    await commitAll(repo, "feature one");
    writeRepoFile(repo, "shared.txt", numbered("1", "feature"));
    await commitAll(repo, "feature clean");
    writeRepoFile(repo, "two.txt", "feature two\n");
    await commitAll(repo, "feature two");
    await gitOk(repo, ["checkout", "main"]);
    writeRepoFile(repo, "one.txt", "main one\n");
    writeRepoFile(repo, "shared.txt", numbered("main", "10"));
    writeRepoFile(repo, "two.txt", "main two\n");
    await commitAll(repo, "main change");
    await gitOk(repo, ["checkout", "feature"]);
    expect((await runGit(["rebase", "main"], repo)).exitCode).not.toBe(0);
    return repo;
  }

  async function resolveWithUnsupportedGit(isUnsupported: (args: string[]) => boolean) {
    const repo = await setupCleanCommitBetweenConflicts();
    const stub = createStubAdapter(async (opts) => {
      await resolveCurrentConflicts(opts.cwd);
      await runGit(["rebase", "--continue"], opts.cwd, { GIT_EDITOR: "true" });
      await resolveCurrentConflicts(opts.cwd);
      await gitOk(opts.cwd, ["-c", "core.editor=true", "rebase", "--continue"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });
    const spawn = Bun.spawn;
    const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: object) =>
      spawn(
        isUnsupported(cmd.slice(1)) ? ["git", "--pato-unsupported-option"] : cmd,
        options,
      )) as typeof Bun.spawn);
    try {
      return await resolveConflictsWithAgent(
        makeOptions(repo, makeLogsDir(), stub.registry, { maxSteps: 2 }),
      );
    } finally {
      spy.mockRestore();
    }
  }

  const gitVersions: Array<[string, (args: string[]) => boolean]> = [
    [
      "merge-tree --merge-base (Git < 2.40)",
      (args) => args.some((a) => a.startsWith("--merge-base=")),
    ],
    ["merge-tree --write-tree (Git < 2.38)", (args) => args[0] === "merge-tree"],
  ];
  for (const [name, isUnsupported] of gitVersions) {
    test(`does not count a clean commit as a conflict without ${name}`, async () => {
      const result = await resolveWithUnsupportedGit(isUnsupported);

      expect(result.error).toBeUndefined();
      expect(result.resolved).toBe(true);
      expect(result.resolvedFiles).toEqual(["one.txt", "two.txt"]);
    });
  }

  test("reports a replay failure as such rather than as a conflict", async () => {
    const result = await resolveWithUnsupportedGit(
      (args) => args[0] === "merge-tree" || args[0] === "read-tree",
    );

    expect(result.resolved).toBe(false);
    expect(result.error).toContain("Unable to verify how commit");
    expect(result.error).not.toContain("maximum of");
  });
});

describe("conflict marker scanning and symlinks", () => {
  const markers = "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n";

  test("scans only regular files inside the worktree without following symlinks", async () => {
    const repo = await initRepo();
    const outside = makeTempDir("pato-conflict-outside-");
    writeRepoFile(outside, "markers.txt", markers);
    const fifo = join(outside, "pipe");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    symlinkSync(join(outside, "markers.txt"), join(repo, "file-link"));
    symlinkSync(fifo, join(repo, "pipe-link"));
    symlinkSync(outside, join(repo, "dir-link"));

    expect(
      findConflictMarkersInFiles(repo, [
        "file-link",
        "pipe-link",
        "dir-link/markers.txt",
        `../${basename(outside)}/markers.txt`,
      ]),
    ).toEqual([]);
  });

  test("accepts a resolution that keeps a symlink to an unrelated file with markers", async () => {
    const outside = makeTempDir("pato-conflict-outside-");
    writeRepoFile(outside, "markers.txt", markers);
    const target = join(outside, "markers.txt");
    const repo = await initRepo();
    const relink = async (to: string, message: string) => {
      rmSync(join(repo, "link"), { force: true });
      symlinkSync(to, join(repo, "link"));
      await commitAll(repo, message);
    };
    await relink("base.txt", "add link");
    await gitOk(repo, ["checkout", "-b", "feature"]);
    await relink(target, "feature link");
    await gitOk(repo, ["checkout", "main"]);
    await relink("main-target", "main link");
    await gitOk(repo, ["checkout", "feature"]);
    expect((await runGit(["rebase", "main"], repo)).exitCode).not.toBe(0);
    const stub = createStubAdapter(async (opts) => {
      rmSync(join(opts.cwd, "link"), { force: true });
      symlinkSync(target, join(opts.cwd, "link"));
      await gitOk(opts.cwd, ["add", "link"]);
      return { rawOutput: "", exitCode: 0, timedOut: false };
    });

    const result = await resolveConflictsWithAgent(makeOptions(repo, makeLogsDir(), stub.registry));

    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(true);
    expect(readlinkSync(join(repo, "link"))).toBe(target);
  });
});
