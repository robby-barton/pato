import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StateFileInput, StateFileSchema } from "../src/schemas.ts";
import { discoverUiRepos } from "../src/ui/repos.ts";

let base: string;
let home: string;
let runsRoot: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pato-ui-repos-")));
  home = join(base, "home");
  runsRoot = join(base, "runs");
  mkdirSync(home);
  mkdirSync(runsRoot);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function makeRepo(path: string): string {
  mkdirSync(join(path, ".git"), { recursive: true });
  return path;
}

function writeRun(runId: string, state: Partial<StateFileInput>): void {
  mkdirSync(join(runsRoot, runId));
  writeFileSync(
    join(runsRoot, runId, "state.json"),
    JSON.stringify(
      StateFileSchema.parse({
        run_id: runId,
        status: "completed",
        pid: null,
        started_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        tasks: {},
        ...state,
      }),
    ),
  );
}

describe("discoverUiRepos", () => {
  test("finds .git directories and files exactly one level under ~/ roots", () => {
    const src = join(home, "src");
    makeRepo(join(src, "alpha"));
    mkdirSync(join(src, "linked-worktree"));
    writeFileSync(join(src, "linked-worktree", ".git"), "gitdir: /elsewhere\n");
    mkdirSync(join(src, "plain"));
    writeFileSync(join(src, "notes.txt"), "not a repo");
    makeRepo(join(src, "group", "nested"));
    writeFileSync(join(base, "file-root"), "not a directory");

    const repos = discoverUiRepos({
      runsRoot,
      homeDir: home,
      repoRoots: [join(base, "missing"), join(base, "file-root"), "~/src"],
    });

    expect(repos).toEqual([
      { name: "alpha", path: join(src, "alpha"), displayPath: "~/src/alpha", isRecent: false },
      {
        name: "linked-worktree",
        path: join(src, "linked-worktree"),
        displayPath: "~/src/linked-worktree",
        isRecent: false,
      },
    ]);
  });

  test("reads repo_roots from the global config", () => {
    makeRepo(join(base, "code", "configured"));
    const globalConfigPath = join(base, "config.yaml");
    writeFileSync(globalConfigPath, "repo_roots: [code]\n");

    const repos = discoverUiRepos({ runsRoot, globalConfigPath, homeDir: home });

    expect(repos.map((repo) => repo.name)).toEqual(["configured"]);
  });

  test("merges recent and discovered repos, recent first then alphabetical", () => {
    const root = join(base, "root");
    const zulu = makeRepo(join(root, "zulu"));
    const mike = makeRepo(join(root, "mike"));
    makeRepo(join(root, "bravo"));
    makeRepo(join(root, "yankee"));
    const otherBravo = makeRepo(join(base, "second-root", "bravo"));
    const outside = makeRepo(join(base, "outside"));
    const zuluLink = join(base, "zulu-link");
    symlinkSync(zulu, zuluLink);

    // zulu: older run through a symlink, newer run through its real path.
    writeRun("run-a", { repo_root: zuluLink, updated_at: "2026-02-01T00:00:00.000Z" });
    writeRun("run-b", { repo_root: zulu, updated_at: "2026-05-01T00:00:00.000Z" });
    // Multi-repo run: started_at is the latest timestamp.
    writeRun("run-c", {
      repos: {
        one: { path: mike, base_branch: "main", feature_branch: "pato/one" },
        two: { path: outside, base_branch: "main", feature_branch: "pato/two" },
      },
      started_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-03-01T00:00:00.000Z",
    });
    mkdirSync(join(runsRoot, "no-state"));
    mkdirSync(join(runsRoot, "corrupt"));
    writeFileSync(join(runsRoot, "corrupt", "state.json"), "{nope");

    const repos = discoverUiRepos({
      runsRoot,
      homeDir: home,
      repoRoots: [join(base, "second-root"), root],
    });

    expect(repos.map((repo) => [repo.path, repo.isRecent, repo.lastUsedAt])).toEqual([
      [zulu, true, "2026-05-01T00:00:00.000Z"],
      [mike, true, "2026-04-01T00:00:00.000Z"],
      [outside, true, "2026-04-01T00:00:00.000Z"],
      [join(root, "bravo"), false, undefined],
      [otherBravo, false, undefined],
      [join(root, "yankee"), false, undefined],
    ]);
  });

  test("keeps vanished recent repos and only shortens paths inside the home directory", () => {
    const homeLink = join(base, "home-link");
    symlinkSync(home, homeLink);
    const sibling = join(base, "home-sibling", "gone");
    writeRun("run-home", { repo_root: home, updated_at: "2026-03-01T00:00:00.000Z" });
    writeRun("run-sibling", { repo_root: sibling, updated_at: "2026-02-01T00:00:00.000Z" });

    const repos = discoverUiRepos({ runsRoot, homeDir: homeLink, repoRoots: [] });

    expect(repos.map((repo) => repo.displayPath)).toEqual(["~", sibling]);
  });

  test("returns [] when the runs root and repo roots do not exist", () => {
    expect(
      discoverUiRepos({
        runsRoot: join(base, "no-runs"),
        repoRoots: [join(base, "no-root")],
      }),
    ).toEqual([]);
  });
});
