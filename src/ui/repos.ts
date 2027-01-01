/**
 * Local git repository discovery for `pato ui`: merges repos used by recent runs with those
 * found directly under the configured `repo_roots`. Filesystem reads only.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { expandTilde, resolveGlobalRepoRoots } from "../config.ts";
import { readStateFile } from "../engine/runner.ts";

export interface DiscoveredRepo {
  name: string;
  path: string;
  displayPath: string;
  isRecent: boolean;
  lastUsedAt?: string;
}

export interface DiscoverReposOptions {
  runsRoot: string;
  globalConfigPath?: string;
  repoRoots?: string[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function hasGitEntry(dir: string): boolean {
  try {
    const stats = statSync(join(dir, ".git"));
    return stats.isDirectory() || stats.isFile();
  } catch {
    return false;
  }
}

/** Maps each canonical repo path used by a run to the latest timestamp of those runs. */
function readRecentRepos(runsRoot: string): Map<string, string> {
  const recent = new Map<string, string>();
  for (const runName of listDir(runsRoot)) {
    try {
      const state = readStateFile(join(runsRoot, runName, "state.json"));
      const usedAt = [state.started_at, state.updated_at].sort()[1]!;
      const paths = Object.values(state.repos ?? {}).map((repo) => repo.path);
      if (state.repo_root) {
        paths.push(state.repo_root);
      }
      for (const path of paths.map(canonicalPath)) {
        const previous = recent.get(path);
        if (previous === undefined || usedAt > previous) {
          recent.set(path, usedAt);
        }
      }
    } catch {
      // Skip entries without a readable, valid state.json.
    }
  }
  return recent;
}

export function discoverUiRepos(options: DiscoverReposOptions): DiscoveredRepo[] {
  const home = options.homeDir ?? homedir();
  const recent = readRecentRepos(options.runsRoot);
  const paths = new Set(recent.keys());

  for (const rawRoot of options.repoRoots ?? resolveGlobalRepoRoots(options)) {
    const root = expandTilde(rawRoot, home);
    for (const entry of listDir(root)) {
      const candidate = join(root, entry);
      if (hasGitEntry(candidate)) {
        paths.add(canonicalPath(candidate));
      }
    }
  }

  const canonicalHome = canonicalPath(home);
  const repos = Array.from(paths, (path): DiscoveredRepo => {
    const lastUsedAt = recent.get(path);
    const underHome = path === canonicalHome || path.startsWith(`${canonicalHome}${sep}`);
    return {
      name: basename(path),
      path,
      displayPath: underHome ? `~${path.slice(canonicalHome.length)}` : path,
      isRecent: lastUsedAt !== undefined,
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    };
  });

  // Only recent repos have lastUsedAt, so descending order also puts them first.
  return repos.sort(
    (a, b) =>
      (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "") ||
      a.name.localeCompare(b.name) ||
      a.path.localeCompare(b.path),
  );
}
