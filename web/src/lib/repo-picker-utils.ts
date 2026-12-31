/** Pure helpers for the searchable repository picker. */
import type { DiscoveredRepo } from "./types.ts";

/** Stands in for `GET /api/repos` while it loads or when it fails. */
export function fallbackRecentRepos(recentPaths: readonly string[]): DiscoveredRepo[] {
  return [...new Set(recentPaths)].map((path) => ({
    name: path.split("/").filter(Boolean).at(-1) ?? path,
    path,
    displayPath: path,
    isRecent: true,
  }));
}

export function getDefaultSelectedRepo(repos: readonly DiscoveredRepo[]): string {
  return repos.find((repo) => repo.isRecent)?.path ?? "";
}

/** `customPath` offers the typed text when it does not name a listed repo exactly. */
export function filterDiscoveredRepos(
  repos: readonly DiscoveredRepo[],
  query: string,
): { recent: DiscoveredRepo[]; discovered: DiscoveredRepo[]; customPath: string | null } {
  const typed = query.trim();
  const needle = typed.toLowerCase();
  const matches = repos.filter((repo) =>
    [repo.name, repo.displayPath, repo.path].some((field) => field.toLowerCase().includes(needle)),
  );
  const listed = repos.some((repo) => repo.path === typed || repo.displayPath === typed);
  return {
    recent: matches.filter((repo) => repo.isRecent),
    discovered: matches.filter((repo) => !repo.isRecent),
    customPath: typed && !listed ? typed : null,
  };
}

export function findRepoByPath(
  repos: readonly DiscoveredRepo[],
  path: string,
): DiscoveredRepo | undefined {
  return repos.find((repo) => repo.path === path);
}
