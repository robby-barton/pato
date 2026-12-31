import { describe, expect, test } from "bun:test";
import {
  fallbackRecentRepos,
  filterDiscoveredRepos,
  findRepoByPath,
  getDefaultSelectedRepo,
} from "./repo-picker-utils.ts";
import type { DiscoveredRepo } from "./types.ts";

const repo = (
  name: string,
  path: string,
  displayPath: string,
  isRecent: boolean,
): DiscoveredRepo => ({ name, path, displayPath, isRecent });

const docs = repo("docs", "/srv/sites/docs", "/srv/sites/docs", false);
const zeta = repo("Zeta", "/home/dev/src/Zeta", "~/src/Zeta", true);
const alpha = repo("alpha", "/home/dev/oss/alpha", "~/oss/alpha", false);
const api = repo("api", "/home/dev/src/api", "~/src/api", true);
// Recent and discovered repos are interleaved, so grouping cannot pass by input order alone.
const REPOS = [docs, zeta, alpha, api];

describe("repo-picker-utils", () => {
  test("fallbackRecentRepos builds deduplicated recent repos in input order", () => {
    expect(
      fallbackRecentRepos(["/work/zeta", "/work/nested/api/", "/work/zeta", "solo"]),
    ).toStrictEqual([
      repo("zeta", "/work/zeta", "/work/zeta", true),
      repo("api", "/work/nested/api/", "/work/nested/api/", true),
      repo("solo", "solo", "solo", true),
    ]);
    expect(fallbackRecentRepos([])).toEqual([]);
  });

  test("getDefaultSelectedRepo picks the first recent repo, or nothing", () => {
    expect(getDefaultSelectedRepo(REPOS)).toBe("/home/dev/src/Zeta");
    expect(getDefaultSelectedRepo([docs, alpha])).toBe("");
    expect(getDefaultSelectedRepo([])).toBe("");
  });

  test("filterDiscoveredRepos groups recent and discovered repos, preserving order", () => {
    expect(filterDiscoveredRepos(REPOS, "  ")).toEqual({
      recent: [zeta, api],
      discovered: [docs, alpha],
      customPath: null,
    });
  });

  test.each([
    ["name", "zETA", [zeta], []],
    ["displayPath", "~/OSS", [], [alpha]],
    ["path", "/HOME/dev/", [zeta, api], [alpha]],
  ])("filterDiscoveredRepos matches the %s case-insensitively", (_, query, recent, discovered) => {
    expect(filterDiscoveredRepos(REPOS, query)).toMatchObject({ recent, discovered });
  });

  test("filterDiscoveredRepos matches a name that appears in neither path", () => {
    const renamed = repo("Widget", "/work/w1", "~/w1", false);

    expect(filterDiscoveredRepos([...REPOS, renamed], "widg").discovered).toEqual([renamed]);
  });

  test("filterDiscoveredRepos offers the trimmed query as a custom path", () => {
    expect(filterDiscoveredRepos(REPOS, "  /tmp/elsewhere \n")).toEqual({
      recent: [],
      discovered: [],
      customPath: "/tmp/elsewhere",
    });
    // A partial match and a repo name are still not exact paths.
    expect(filterDiscoveredRepos(REPOS, "~/src").customPath).toBe("~/src");
    expect(filterDiscoveredRepos(REPOS, "api").customPath).toBe("api");
  });

  test("filterDiscoveredRepos offers no custom path for an exact path or displayPath", () => {
    for (const exact of ["/home/dev/src/api", " ~/src/api ", "/srv/sites/docs"]) {
      expect(filterDiscoveredRepos(REPOS, exact).customPath).toBeNull();
    }
  });

  test("findRepoByPath returns only the repo with that path", () => {
    expect(findRepoByPath(REPOS, "/home/dev/oss/alpha")).toBe(alpha);
    expect(findRepoByPath(REPOS, "~/oss/alpha")).toBeUndefined();
    expect(findRepoByPath(REPOS, "")).toBeUndefined();
  });
});
