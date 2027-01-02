import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import {
  AdapterRegistry,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import type { SyncStrategy } from "../src/engine/conflict-resolver.ts";
import { runGit } from "../src/engine/git.ts";
import {
  formatSyncSummary,
  isBranchUpToDate,
  type RepoSyncTarget,
  type SyncRunOptions,
  syncRun,
} from "../src/engine/sync.ts";
import type { PatoConfig } from "../src/schemas.ts";

const STRATEGIES: SyncStrategy[] = ["rebase", "merge"];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeRepoFile(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, "utf-8");
}

async function commitAll(repo: string, message: string): Promise<void> {
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", message);
}

interface RepoSetup {
  /** Lines appended to `.pato/gates.yaml`. */
  gates?: string;
  conflict?: boolean;
  /** Leave the base branch without new commits. */
  upToDate?: boolean;
}

/** Creates a repo with a `feature` branch behind `main`, checked out on `main`. */
async function initRepo(setup: RepoSetup = {}): Promise<string> {
  const repo = makeTempDir("pato-sync-repo-");
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  await git(repo, "config", "commit.gpgsign", "false");
  writeRepoFile(repo, "shared.txt", "start\n");
  if (setup.gates !== undefined) {
    writeRepoFile(repo, ".pato/gates.yaml", setup.gates);
  }
  await commitAll(repo, "initial");

  await git(repo, "checkout", "-b", "feature");
  writeRepoFile(repo, "feature.txt", "feature\n");
  if (setup.conflict) {
    writeRepoFile(repo, "shared.txt", "feature change\n");
  }
  await commitAll(repo, "feature change");
  await git(repo, "checkout", "main");

  if (!setup.upToDate) {
    writeRepoFile(repo, "main.txt", "main\n");
    if (setup.conflict) {
      writeRepoFile(repo, "shared.txt", "main change\n");
    }
    await commitAll(repo, "main change");
  }
  return repo;
}

/** Adds a bare `origin` seeded with `refspec`; returns a publisher of commits to its `main`. */
async function addRemote(repo: string, refspec = "main:main") {
  const bare = makeTempDir("pato-sync-remote-");
  await git(bare, "init", "--bare", "-b", "main");
  await git(repo, "remote", "add", "origin", bare);
  await git(repo, "push", "origin", refspec);

  return async (file: string): Promise<string> => {
    const clone = makeTempDir("pato-sync-publisher-");
    await git(clone, "clone", bare, ".");
    await git(clone, "config", "user.name", "Pato Publisher");
    await git(clone, "config", "user.email", "publisher@example.com");
    await git(clone, "config", "commit.gpgsign", "false");
    writeRepoFile(clone, file, `${file}\n`);
    await commitAll(clone, `add ${file}`);
    await git(clone, "push", "origin", "main");
    return git(clone, "rev-parse", "HEAD");
  };
}

function gatesYaml(commands: string[], extra = ""): string {
  return `gates:\n  "**/*":\n${commands.map((cmd) => `    - ${JSON.stringify(cmd)}\n`).join("")}${extra}`;
}

function sha(repo: string, ref = "feature"): Promise<string> {
  return git(repo, "rev-parse", `refs/heads/${ref}`);
}

async function expectPristine(repo: string): Promise<void> {
  expect(await git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(await git(repo, "status", "--porcelain")).toBe("");
  const worktrees = (await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm);
  expect(worktrees).toHaveLength(1);
}

type Resolver = (options: AgentRunOptions) => Promise<void>;

const resolveShared: Resolver = async ({ cwd }) => {
  writeRepoFile(cwd, "shared.txt", "resolved\n");
  await git(cwd, "add", "shared.txt");
};

const doNothing: Resolver = async () => {};

const stageMarkers: Resolver = async ({ cwd }) => {
  await git(cwd, "add", "shared.txt");
};

function stubAdapters(resolver: Resolver, calls: AgentRunOptions[] = []): AdapterRegistry {
  return new AdapterRegistry([
    {
      name: "pi",
      async run(options: AgentRunOptions): Promise<AgentRunResult> {
        calls.push(options);
        await resolver(options);
        return { exitCode: 0, timedOut: false, rawOutput: "done" };
      },
    },
  ]);
}

function makeConfig(): PatoConfig {
  const empty = makeTempDir("pato-sync-config-");
  const config = loadConfig({
    repoRoot: empty,
    globalConfigPath: join(empty, "config.yaml"),
    warn: () => {},
  });
  return {
    ...config,
    engine: { ...config.engine, worktree_root: makeTempDir("pato-sync-worktrees-") },
  };
}

function target(path: string, alias = "default"): RepoSyncTarget {
  return { alias, repo: { path, base_branch: "main", feature_branch: "feature" } };
}

function options(
  targets: RepoSyncTarget[],
  overrides: Partial<SyncRunOptions> = {},
): SyncRunOptions {
  return {
    runId: "run-1",
    runDir: makeTempDir("pato-sync-run-"),
    targets,
    baseConfig: makeConfig(),
    adapters: stubAdapters(resolveShared),
    warn: () => {},
    ...overrides,
  };
}

describe("isBranchUpToDate", () => {
  test("reports whether the base branch is contained in the feature branch", async () => {
    const behind = await initRepo();
    const current = await initRepo({ upToDate: true });
    expect(await isBranchUpToDate(behind, "main", "feature")).toBe(false);
    expect(await isBranchUpToDate(current, "main", "feature")).toBe(true);
  });
});

describe("syncRun clean syncs", () => {
  for (const strategy of STRATEGIES) {
    test(`${strategy} updates a single repo and leaves the primary checkout untouched`, async () => {
      const marker = join(makeTempDir("pato-sync-marker-"), "ran");
      const repo = await initRepo({ gates: gatesYaml([`echo ran >> ${marker}`]) });
      const previous = await sha(repo);
      const opts = options([target(repo)], { strategy });

      const result = await syncRun(opts);

      expect(result.ok).toBe(true);
      const [synced] = result.repos;
      expect(synced?.status).toBe("synced");
      expect(synced?.previousSha).toBe(previous);
      expect(synced?.newSha).toBe(await sha(repo));
      expect(synced?.newSha).not.toBe(previous);
      expect(await isBranchUpToDate(repo, "main", "feature")).toBe(true);
      expect(synced?.gates).toMatchObject({ ran: true, skipped: false, passed: true });
      expect(readFileSync(marker, "utf-8")).toBe("ran\n");
      const parents = (await git(repo, "rev-list", "--parents", "-1", "feature")).split(" ");
      expect(parents).toHaveLength(strategy === "merge" ? 3 : 2);
      expect(result.syncLogPath).toBe(join(opts.runDir, "logs", "sync.log"));
      expect(readFileSync(result.syncLogPath!, "utf-8")).toContain("status=synced");
      expect(formatSyncSummary(result)).toContain("default: synced");
      await expectPristine(repo);
    });

    test(`${strategy} updates every repo of a multi-repo run`, async () => {
      const api = await initRepo();
      const web = await initRepo();

      const result = await syncRun(options([target(api, "api"), target(web, "web")], { strategy }));

      expect(result.repos.map((r) => r.status)).toEqual(["synced", "synced"]);
      for (const repo of [api, web]) {
        expect(await isBranchUpToDate(repo, "main", "feature")).toBe(true);
        await expectPristine(repo);
      }
    });
  }

  test("up-to-date branches are a no-op without gates or worktrees", async () => {
    const repo = await initRepo({ upToDate: true, gates: gatesYaml(["false"]) });
    const previous = await sha(repo);
    const opts = options([target(repo)]);

    const result = await syncRun(opts);

    expect(result.ok).toBe(true);
    expect(result.repos[0]).toMatchObject({
      status: "up_to_date",
      previousSha: previous,
      newSha: previous,
      gates: { ran: false, skipped: true, passed: true, commands: [] },
    });
    expect(await sha(repo)).toBe(previous);
    expect(readdirSync(opts.baseConfig.engine.worktree_root)).toEqual([]);
    await expectPristine(repo);
  });

  test("appends e2e gates once, after worktree setup", async () => {
    const repo = await initRepo({
      gates: gatesYaml(
        ["test -f setup-done"],
        'worktree_setup:\n  - "touch setup-done"\ne2e_gates:\n  - "test -f setup-done"\n  - "test -f main.txt"\n',
      ),
    });

    const result = await syncRun(options([target(repo)]));

    expect(result.repos[0]?.gates.commands.map((c) => c.command)).toEqual([
      "test -f setup-done",
      "test -f main.txt",
    ]);
    expect(result.ok).toBe(true);
  });

  // Every task belongs to the synced repo, so only run metadata says it is multi-repo.
  const ownTasks = [{ id: "t1", title: "web", repo: "web" }] as never;
  const repoCounts: Array<[string, Partial<SyncRunOptions>]> = [
    ["isMultiRepo", { isMultiRepo: true, tasksFile: { tasks: ownTasks } }],
    [
      "tasksFile.repos",
      {
        tasksFile: {
          tasks: ownTasks,
          repos: { api: target("/api").repo, web: target("/web").repo },
        },
      },
    ],
  ];
  for (const [source, metadata] of repoCounts) {
    test(`a filtered multi-repo run (${source}) ignores gatesConfigPath and base gates`, async () => {
      const repo = await initRepo();
      const gatesConfigPath = join(makeTempDir("pato-sync-gates-"), "gates.yaml");
      writeFileSync(gatesConfigPath, gatesYaml(["false"]), "utf-8");
      const baseConfig = { ...makeConfig(), gates: { "**/*": ["false"] } };

      const result = await syncRun(
        options([target(repo, "web")], { ...metadata, gatesConfigPath, baseConfig }),
      );

      expect(result.repos[0]?.status).toBe("synced");
      expect(result.repos[0]?.gates.commands).toEqual([]);
    });
  }

  test("single-repo runs apply gatesConfigPath and inherit base gates", async () => {
    const overridden = await initRepo();
    const inherited = await initRepo();
    const gatesConfigPath = join(makeTempDir("pato-sync-gates-"), "gates.yaml");
    writeFileSync(gatesConfigPath, gatesYaml(["false"]), "utf-8");

    const override = await syncRun(options([target(overridden)], { gatesConfigPath }));
    expect(override.repos[0]?.gates.commands.map((c) => c.command)).toEqual(["false"]);

    // A single repo may use a custom alias.
    const base = await syncRun(
      options([target(inherited, "web")], {
        isMultiRepo: false,
        baseConfig: { ...makeConfig(), gates: { "**/*": ["false"] } },
      }),
    );
    expect(base.repos[0]?.gates.commands.map((c) => c.command)).toEqual(["false"]);
  });

  test("ignores rebase.updateRefs so no other ref is moved", async () => {
    const repo = await initRepo();
    await git(repo, "config", "rebase.updateRefs", "true");
    const previous = await sha(repo);
    await git(repo, "branch", "bookmark", "feature");

    const dry = await syncRun(options([target(repo)], { dryRun: true }));
    expect(dry.repos[0]?.status).toBe("synced");
    expect(await sha(repo)).toBe(previous);

    await syncRun(options([target(repo)]));
    expect(await sha(repo, "bookmark")).toBe(previous);
  });

  test("reports missing branches", async () => {
    const repo = await initRepo();
    const result = await syncRun(
      options([
        { alias: "default", repo: { path: repo, base_branch: "nope", feature_branch: "feature" } },
        { alias: "other", repo: { path: repo, base_branch: "main", feature_branch: "gone" } },
      ]),
    );

    expect(result.ok).toBe(false);
    expect(result.repos.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(result.repos[0]?.error).toContain('Base branch "nope" does not exist');
    expect(result.repos[1]?.error).toContain('Feature branch "gone" does not exist');
  });
});

describe("syncRun checkout safety", () => {
  test("refuses when the feature branch is checked out in the primary checkout", async () => {
    const repo = await initRepo();
    await git(repo, "checkout", "feature");
    const previous = await sha(repo);

    const result = await syncRun(options([target(repo)]));

    expect(result.repos[0]?.status).toBe("failed");
    expect(result.repos[0]?.error).toContain(repo);
    expect(await sha(repo)).toBe(previous);
    expect(await git(repo, "status", "--porcelain")).toBe("");

    const dry = await syncRun(options([target(repo)], { dryRun: true }));
    expect(dry.repos[0]?.status).toBe("synced");
  });

  test("refuses when the feature branch is checked out in a linked worktree", async () => {
    const repo = await initRepo();
    const linked = join(makeTempDir("pato-sync-linked-"), "wt");
    await git(repo, "worktree", "add", linked, "feature");
    const previous = await sha(repo);

    const result = await syncRun(options([target(repo)]));

    expect(result.repos[0]?.status).toBe("failed");
    expect(result.repos[0]?.error).toContain(linked);
    expect(await sha(repo)).toBe(previous);
  });

  const pausedRebases: Array<[string, (repo: string) => Promise<string>]> = [
    [
      "in the primary checkout",
      async (repo) => {
        await runGit(["rebase", "--exec", "false", "main", "feature"], repo);
        return repo;
      },
    ],
    [
      "in a linked worktree",
      async (repo) => {
        const linked = join(makeTempDir("pato-sync-linked-"), "wt");
        await git(repo, "worktree", "add", linked, "feature");
        await runGit(["rebase", "--exec", "false", "main"], linked);
        return linked;
      },
    ],
    [
      "as part of a stacked --update-refs rebase",
      async (repo) => {
        await git(repo, "checkout", "-b", "top", "feature");
        writeRepoFile(repo, "top.txt", "top\n");
        await commitAll(repo, "top change");
        await runGit(["rebase", "--update-refs", "--exec", "false", "main"], repo);
        return repo;
      },
    ],
  ];
  for (const [where, pauseRebase] of pausedRebases) {
    test(`refuses while the feature branch is being rebased ${where}`, async () => {
      const repo = await initRepo();
      const checkout = await pauseRebase(repo);
      const snapshot = async () => [
        await git(repo, "show-ref"),
        await git(checkout, "rev-parse", "HEAD"),
        await git(checkout, "status"),
      ];
      const before = await snapshot();
      expect(before[2]).toContain("rebas");
      const opts = options([target(repo)]);

      const result = await syncRun(opts);

      expect(result.repos[0]?.status).toBe("failed");
      expect(result.repos[0]?.error).toContain(`being rebased at ${checkout}`);
      expect(await snapshot()).toEqual(before);
      expect(readdirSync(opts.baseConfig.engine.worktree_root)).toEqual([]);
    });
  }

  test("does not publish and reports failure when the worktree cannot be removed", async () => {
    // Root can delete from read-only directories.
    if (process.getuid?.() === 0) {
      return;
    }
    const repo = await initRepo({
      gates: gatesYaml(["mkdir stuck && touch stuck/file && chmod 500 stuck"]),
    });
    const previous = await sha(repo);
    const opts = options([target(repo)]);
    const root = opts.baseConfig.engine.worktree_root;

    try {
      const result = await syncRun(opts);

      expect(result.ok).toBe(false);
      expect(result.repos[0]).toMatchObject({ status: "failed", newSha: null });
      expect(result.repos[0]?.gates.passed).toBe(true);
      expect(result.repos[0]?.error).toContain("Failed to remove temporary sync worktree");
      expect(await sha(repo)).toBe(previous);
    } finally {
      for (const name of readdirSync(root)) {
        chmodSync(join(root, name, "stuck"), 0o700);
      }
    }
  });

  test("does not overwrite a branch that moved during the sync", async () => {
    const repo = await initRepo({ conflict: true });
    let moved = "";
    const adapters = stubAdapters(async (run) => {
      await resolveShared(run);
      moved = await git(repo, "commit-tree", "feature^{tree}", "-p", "feature", "-m", "concurrent");
      await git(repo, "update-ref", "refs/heads/feature", moved);
    });

    const result = await syncRun(options([target(repo)], { adapters }));

    expect(result.repos[0]?.status).toBe("failed");
    expect(result.repos[0]?.error).toContain("may have moved");
    expect(await sha(repo)).toBe(moved);
    await expectPristine(repo);
  });
});

describe("syncRun dry run", () => {
  for (const strategy of STRATEGIES) {
    test(`${strategy} reports status without mutating anything`, async () => {
      const current = await initRepo({ upToDate: true });
      const behind = await initRepo({ gates: gatesYaml(["false"]) });
      const conflicted = await initRepo({ conflict: true });
      const repos = [current, behind, conflicted];
      const refs = () => Promise.all(repos.map((repo) => git(repo, "show-ref")));
      const before = await refs();
      const calls: AgentRunOptions[] = [];
      const opts = options([target(current, "a"), target(behind, "b"), target(conflicted, "c")], {
        strategy,
        dryRun: true,
        adapters: stubAdapters(resolveShared, calls),
      });

      const result = await syncRun(opts);

      expect(result.repos.map((r) => r.status)).toEqual(["up_to_date", "synced", "conflict"]);
      expect(result.repos[1]?.newSha).toBeNull();
      expect(result.repos[2]?.conflictedFiles).toEqual(["shared.txt"]);
      expect(result.syncLogPath).toBeNull();
      expect(existsSync(join(opts.runDir, "logs"))).toBe(false);
      expect(calls).toHaveLength(0);
      expect(await refs()).toEqual(before);
      for (const repo of repos) {
        await expectPristine(repo);
      }
    });
  }
});

describe("syncRun conflicts", () => {
  for (const strategy of STRATEGIES) {
    test(`${strategy} with resolveConflicts: false aborts cleanly`, async () => {
      const repo = await initRepo({ conflict: true });
      const previous = await sha(repo);
      const calls: AgentRunOptions[] = [];

      const result = await syncRun(
        options([target(repo)], {
          strategy,
          resolveConflicts: false,
          adapters: stubAdapters(resolveShared, calls),
        }),
      );

      expect(result.ok).toBe(false);
      expect(result.repos[0]).toMatchObject({
        status: "conflict",
        conflictedFiles: ["shared.txt"],
        newSha: null,
      });
      expect(result.repos[0]?.error).toContain("shared.txt");
      expect(calls).toHaveLength(0);
      expect(await sha(repo)).toBe(previous);
      await expectPristine(repo);
    });

    test(`${strategy} resolves conflicts, verifies gates, and advances the branch`, async () => {
      const repo = await initRepo({
        conflict: true,
        // Fails if the resolver's untracked leftovers reach the gates.
        gates: gatesYaml(["grep -q resolved shared.txt", "test ! -f scratch.txt"]),
      });
      const previous = await sha(repo);
      const calls: AgentRunOptions[] = [];
      const opts = options([target(repo)], {
        strategy,
        specContent: `Build the thing. ${"x".repeat(5_000)}`,
        tasksFile: {
          tasks: [{ id: "t1", title: "Change shared file" }] as never,
        },
        adapters: stubAdapters(async (run) => {
          writeRepoFile(run.cwd, "scratch.txt", "leftover\n");
          await resolveShared(run);
        }, calls),
      });

      const result = await syncRun(opts);

      expect(result.ok).toBe(true);
      const [resolved] = result.repos;
      expect(resolved).toMatchObject({
        status: "resolved",
        conflictedFiles: ["shared.txt"],
        resolvedFiles: ["shared.txt"],
        previousSha: previous,
        gates: { ran: true, passed: true },
      });
      expect(resolved?.gates.commands).toHaveLength(2);
      expect(resolved?.newSha).toBe(await sha(repo));
      expect(await git(repo, "show", "feature:shared.txt")).toBe("resolved");
      expect(await isBranchUpToDate(repo, "main", "feature")).toBe(true);
      expect(calls[0]?.prompt).toContain("Change shared file");
      expect(calls[0]?.prompt).toContain("truncated");
      expect(calls[0]?.prompt).not.toContain("x".repeat(1_600));
      expect(resolved?.logPaths.length).toBeGreaterThan(0);
      for (const logPath of resolved!.logPaths) {
        expect(dirname(logPath)).toBe(join(opts.runDir, "logs"));
        expect(logPath.endsWith(".jsonl")).toBe(true);
        expect(existsSync(logPath)).toBe(true);
      }
      expect(readFileSync(join(opts.runDir, "logs", "sync.log"), "utf-8")).toContain(
        "status=resolved",
      );
      await expectPristine(repo);
    });

    const failures: Array<[string, Resolver, string[]]> = [
      ["the resolver fails", doNothing, ["true"]],
      ["the resolver leaves conflict markers", stageMarkers, ["true"]],
      ["post-resolution gates fail", resolveShared, ["echo gate-broke; false"]],
    ];
    for (const [name, resolver, commands] of failures) {
      test(`${strategy} rolls back when ${name}`, async () => {
        const repo = await initRepo({ conflict: true, gates: gatesYaml(commands) });
        const previous = await sha(repo);
        const opts = options([target(repo)], { strategy, adapters: stubAdapters(resolver) });

        const result = await syncRun(opts);

        expect(result.ok).toBe(false);
        expect(result.repos[0]?.status).toBe("failed");
        expect(result.repos[0]?.conflictedFiles).toEqual(["shared.txt"]);
        expect(result.repos[0]?.error).toBeTruthy();
        expect(result.repos[0]?.newSha).toBeNull();
        expect(await sha(repo)).toBe(previous);
        expect(readdirSync(opts.baseConfig.engine.worktree_root)).toEqual([]);
        await expectPristine(repo);
      });
    }
  }

  test("reports gate output when gates fail after a clean sync", async () => {
    const repo = await initRepo({ gates: gatesYaml(["echo gate-broke; false"]) });
    const previous = await sha(repo);

    const result = await syncRun(options([target(repo)]));

    expect(result.repos[0]?.status).toBe("failed");
    expect(result.repos[0]?.gates).toMatchObject({ ran: true, passed: false });
    expect(result.repos[0]?.error).toContain("gate-broke");
    expect(await sha(repo)).toBe(previous);
    await expectPristine(repo);
  });

  test("fails cleanly when worktree setup fails", async () => {
    const repo = await initRepo({
      gates: gatesYaml(["true"], 'worktree_setup:\n  - "exit 3"\n'),
    });
    const previous = await sha(repo);

    const result = await syncRun(options([target(repo)]));

    expect(result.repos[0]?.status).toBe("failed");
    expect(result.repos[0]?.error).toContain("worktree_setup");
    expect(result.repos[0]?.gates).toMatchObject({ ran: false, passed: false });
    expect(await sha(repo)).toBe(previous);
    await expectPristine(repo);
  });

  test("runGates: false skips gate commands", async () => {
    const marker = join(makeTempDir("pato-sync-marker-"), "ran");
    const repo = await initRepo({
      conflict: true,
      gates: gatesYaml([`touch ${marker}; false`]),
    });

    const result = await syncRun(options([target(repo)], { runGates: false }));

    expect(result.repos[0]?.status).toBe("resolved");
    expect(result.repos[0]?.gates).toEqual({
      ran: false,
      skipped: true,
      passed: true,
      commands: [],
    });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("syncRun multi-repo rollback", () => {
  const failures: Array<[string, RepoSetup, Resolver]> = [
    ["resolution", { conflict: true }, doNothing],
    ["gates", { gates: gatesYaml(["false"]) }, resolveShared],
  ];
  for (const [name, setup, resolver] of failures) {
    test(`restores updated repos when a later repo fails ${name}`, async () => {
      const api = await initRepo();
      const web = await initRepo(setup);
      const docs = await initRepo();
      const before = await Promise.all([api, web, docs].map((repo) => sha(repo)));
      const opts = options([target(api, "api"), target(web, "web"), target(docs, "docs")], {
        rollbackAllOnFailure: true,
        adapters: stubAdapters(resolver),
      });

      const result = await syncRun(opts);

      expect(result.ok).toBe(false);
      expect(result.repos.map((r) => r.alias)).toEqual(["api", "web"]);
      expect(result.repos[0]).toMatchObject({ status: "failed", newSha: null });
      expect(result.repos[0]?.error).toContain('repo "web" failed');
      expect(await Promise.all([api, web, docs].map((repo) => sha(repo)))).toEqual(before);
      expect(readFileSync(result.syncLogPath!, "utf-8")).toContain("Rolled back");
      for (const repo of [api, web, docs]) {
        await expectPristine(repo);
      }
    });
  }

  test("does not roll back a branch that was checked out during the run", async () => {
    const api = await initRepo();
    const web = await initRepo({ conflict: true });
    const previous = await sha(api);
    let synced = "";
    const adapters = stubAdapters(async () => {
      synced = await sha(api);
      await git(api, "checkout", "feature");
    });

    const result = await syncRun(
      options([target(api, "api"), target(web, "web")], { rollbackAllOnFailure: true, adapters }),
    );

    expect(result.ok).toBe(false);
    expect(synced).not.toBe(previous);
    expect(result.repos[0]).toMatchObject({ status: "failed", newSha: synced });
    expect(result.repos[0]?.error).toContain("Rollback incomplete");
    expect(result.repos[0]?.error).toContain(`checked out at ${api}`);
    expect(await sha(api)).toBe(synced);
    expect(await git(api, "status", "--porcelain")).toBe("");
  });

  test("keeps successful repos and continues without rollbackAllOnFailure", async () => {
    const api = await initRepo({ gates: gatesYaml(["false"]) });
    const web = await initRepo();

    const result = await syncRun(options([target(api, "api"), target(web, "web")]));

    expect(result.ok).toBe(false);
    expect(result.repos.map((r) => r.status)).toEqual(["failed", "synced"]);
    expect(await isBranchUpToDate(web, "main", "feature")).toBe(true);
  });
});

describe("syncRun base branch remote updates", () => {
  for (const strategy of STRATEGIES) {
    for (const checkedOut of [true, false]) {
      const where = checkedOut ? "checked-out" : "not checked-out";
      test(`${strategy} fast-forwards a ${where} base branch before syncing`, async () => {
        // Locally up to date, so only the remote commit gives the sync anything to do.
        const repo = await initRepo({ upToDate: true });
        const publish = await addRemote(repo);
        const remoteSha = await publish("remote.txt");
        if (!checkedOut) {
          await git(repo, "checkout", "-b", "other");
        }
        const previous = await sha(repo);

        const result = await syncRun(options([target(repo)], { strategy }));

        expect(result.ok).toBe(true);
        expect(result.repos[0]).toMatchObject({ status: "synced", previousSha: previous });
        expect(await sha(repo, "main")).toBe(remoteSha);
        expect(result.repos[0]?.newSha).toBe(await sha(repo));
        expect(await isBranchUpToDate(repo, "main", "feature")).toBe(true);
        expect(await git(repo, "show", "feature:remote.txt")).toBe("remote.txt");
        expect(existsSync(join(repo, "remote.txt"))).toBe(checkedOut);
        expect(await git(repo, "status", "--porcelain")).toBe("");
      });
    }
  }

  const localBase: Array<[string, (repo: string) => Promise<void>]> = [
    ["there is no remote", async () => {}],
    [
      "the remote lacks the base branch",
      async (repo) => {
        await addRemote(repo, "feature:feature");
      },
    ],
    [
      "the local base branch is ahead",
      async (repo) => {
        await addRemote(repo, "main~1:refs/heads/main");
      },
    ],
    [
      "the remotes are ambiguous",
      async (repo) => {
        const publish = await addRemote(repo);
        await publish("ignored.txt");
        await git(repo, "remote", "rename", "origin", "first");
        await git(repo, "remote", "add", "second", await git(repo, "remote", "get-url", "first"));
      },
    ],
  ];
  for (const [when, setupRemote] of localBase) {
    test(`syncs against the local base branch when ${when}`, async () => {
      const repo = await initRepo();
      await setupRemote(repo);
      const base = await sha(repo, "main");

      const result = await syncRun(options([target(repo)]));

      expect(result.ok).toBe(true);
      expect(result.repos[0]?.status).toBe("synced");
      expect(await sha(repo, "main")).toBe(base);
      expect(await isBranchUpToDate(repo, "main", "feature")).toBe(true);
      await expectPristine(repo);
    });
  }

  const remoteFailures: Array<[string, (repo: string) => Promise<void>, string]> = [
    [
      "the base branch has diverged",
      async (repo) => {
        // The remote starts behind the local "main change" and gains its own commit.
        const publish = await addRemote(repo, "main~1:refs/heads/main");
        await publish("remote.txt");
      },
      'has diverged from "origin/main"',
    ],
    [
      "the remote is unreachable",
      async (repo) => {
        await git(repo, "remote", "add", "origin", join(makeTempDir("pato-sync-gone-"), "no.git"));
      },
      'Failed to query remote "origin"',
    ],
  ];
  for (const [when, setupRemote, error] of remoteFailures) {
    test(`fails without touching the feature branch when ${when}`, async () => {
      // Would invoke the resolver if the sync went ahead.
      const repo = await initRepo({ conflict: true });
      await setupRemote(repo);
      const previous = await sha(repo);
      const base = await sha(repo, "main");
      const calls: AgentRunOptions[] = [];
      const opts = options([target(repo)], { adapters: stubAdapters(resolveShared, calls) });

      const result = await syncRun(opts);

      expect(result.ok).toBe(false);
      expect(result.repos[0]).toMatchObject({
        status: "failed",
        previousSha: previous,
        newSha: null,
      });
      expect(result.repos[0]?.error).toContain(error);
      expect(calls).toHaveLength(0);
      expect(await sha(repo)).toBe(previous);
      expect(await sha(repo, "main")).toBe(base);
      expect(readdirSync(opts.baseConfig.engine.worktree_root)).toEqual([]);
      await expectPristine(repo);
    });
  }

  const disabled: Array<[string, Partial<SyncRunOptions>]> = [
    ["dryRun: true", { dryRun: true }],
    ["syncRemote: false", { syncRemote: false }],
  ];
  for (const [name, overrides] of disabled) {
    test(`${name} neither fetches nor moves the base branch`, async () => {
      const repo = await initRepo({ upToDate: true });
      const publish = await addRemote(repo);
      await publish("remote.txt");
      const before = await git(repo, "show-ref");

      const result = await syncRun(options([target(repo)], overrides));

      expect(result.repos[0]?.status).toBe("up_to_date");
      expect(await git(repo, "show-ref")).toBe(before);
      await expectPristine(repo);
    });
  }
});
