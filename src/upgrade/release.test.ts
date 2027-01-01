import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  fetchChecksumsText,
  fetchTargetRelease,
  type ReleaseEndpoints,
  resolveReleaseEndpoints,
} from "./release.ts";

const routes = new Map<string, () => Response>();
let requests: { path: string; headers: Headers }[] = [];

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    requests.push({ path, headers: req.headers });
    return routes.get(path)?.() ?? new Response("Not Found", { status: 404 });
  },
});
const origin = `http://localhost:${server.port}`;

const endpoints: ReleaseEndpoints = {
  repo: "acme/widget",
  githubApiUrl: `${origin}/api`,
  releaseBaseUrl: `${origin}/dl`,
};
const API = "/api/repos/acme/widget/releases";
const LATEST = `${API}/latest`;

function json(path: string, body: unknown): void {
  routes.set(path, () => Response.json(body));
}

function status(path: string, code: number, headers?: Record<string, string>): void {
  routes.set(path, () => new Response("nope", { status: code, headers }));
}

const githubRelease = {
  tag_name: "v0.3.0",
  published_at: "2026-02-03T04:05:06Z",
  target_commitish: "cccc333dddd444",
  assets: [{ name: "pato-linux-x64" }, { name: "checksums.txt" }],
};

const metadata = {
  version: "0.4.0",
  channel: "stable",
  tag: "v0.4.0",
  commit: "dddd444eeee555",
  shortCommit: "dddd444",
  publishedAt: "2026-03-04T05:06:07Z",
  assets: ["pato-darwin-arm64"],
};

beforeEach(() => {
  routes.clear();
  requests = [];
});

afterAll(() => {
  server.stop(true);
});

describe("resolveReleaseEndpoints", () => {
  test("defaults to the public repository without a token", () => {
    expect(resolveReleaseEndpoints({ GITHUB_TOKEN: "", GH_TOKEN: "" })).toEqual({
      repo: "robby-barton/pato",
      githubApiUrl: "https://api.github.com",
      releaseBaseUrl: "https://github.com/robby-barton/pato/releases",
      authToken: undefined,
    });
  });

  test("derives the release base URL from PATO_REPO", () => {
    expect(resolveReleaseEndpoints({ PATO_REPO: "acme/widget/" })).toMatchObject({
      repo: "acme/widget",
      releaseBaseUrl: "https://github.com/acme/widget/releases",
    });
  });

  test("respects URL overrides, trims slashes, and prefers GITHUB_TOKEN", () => {
    const env = {
      PATO_GITHUB_API_URL: "http://api.test/v3//",
      PATO_RELEASE_BASE_URL: "http://dl.test/releases/",
      GITHUB_TOKEN: "primary",
      GH_TOKEN: "secondary",
    };
    expect(resolveReleaseEndpoints(env)).toMatchObject({
      githubApiUrl: "http://api.test/v3",
      releaseBaseUrl: "http://dl.test/releases",
      authToken: "primary",
    });
    expect(resolveReleaseEndpoints({ GH_TOKEN: "secondary" }).authToken).toBe("secondary");
  });
});

describe("fetchTargetRelease stable", () => {
  test("reads release-metadata.json from the latest release tag", async () => {
    json(LATEST, { tag_name: "v0.4.0" });
    json("/dl/download/v0.4.0/release-metadata.json", metadata);

    const result = await fetchTargetRelease({ kind: "stable" }, { endpoints });

    expect(result).toEqual({
      metadata: { ...metadata, channel: "stable" },
      downloadBaseUrl: `${origin}/dl/download/v0.4.0`,
    });
    expect(requests.map((r) => r.path)).toEqual([
      LATEST,
      "/dl/download/v0.4.0/release-metadata.json",
    ]);
  });

  test("builds metadata from the API release when the asset is missing", async () => {
    json(LATEST, githubRelease);

    const result = await fetchTargetRelease({ kind: "stable" }, { endpoints });

    expect(result).toEqual({
      metadata: {
        version: "0.3.0",
        channel: "stable",
        tag: "v0.3.0",
        commit: "cccc333dddd444",
        publishedAt: "2026-02-03T04:05:06Z",
        assets: ["pato-linux-x64", "checksums.txt"],
      },
      downloadBaseUrl: `${origin}/dl/download/v0.3.0`,
    });
  });

  test("omits a branch-name target_commitish", async () => {
    json(LATEST, { ...githubRelease, target_commitish: "master", published_at: null });

    const { metadata } = await fetchTargetRelease({ kind: "stable" }, { endpoints });

    expect(metadata.commit).toBeUndefined();
    expect(metadata.publishedAt).toBeUndefined();
  });

  test("does not fall back on errors other than 404", async () => {
    json(LATEST, githubRelease);
    status("/dl/download/v0.3.0/release-metadata.json", 500);

    await expect(fetchTargetRelease({ kind: "stable" }, { endpoints })).rejects.toThrow(
      "Failed to download release metadata (HTTP 500",
    );
  });

  test("rejects invalid release-metadata.json", async () => {
    json(LATEST, githubRelease);
    json("/dl/download/v0.3.0/release-metadata.json", { version: "0.3.0" });

    await expect(fetchTargetRelease({ kind: "stable" }, { endpoints })).rejects.toThrow(
      "Invalid release data from",
    );
  });

  test("reports a repository without a stable release", async () => {
    await expect(fetchTargetRelease({ kind: "stable" }, { endpoints })).rejects.toThrow(
      "No stable release found for acme/widget (HTTP 404",
    );
  });

  test.each([
    [401, "GitHub rejected the token"],
    [403, "rate limit exceeded or access denied; set a valid GITHUB_TOKEN or GH_TOKEN"],
    [429, "rate limit exceeded"],
    [502, "GitHub API request failed (HTTP 502"],
  ])("explains an API HTTP %i", async (code, message) => {
    status(LATEST, code);

    await expect(fetchTargetRelease({ kind: "stable" }, { endpoints })).rejects.toThrow(message);
  });
});

describe("fetchTargetRelease authorization", () => {
  test.each(["GITHUB_TOKEN", "GH_TOKEN"])("sends %s to the API only", async (name) => {
    json(LATEST, githubRelease);
    const env = {
      PATO_REPO: endpoints.repo,
      PATO_GITHUB_API_URL: endpoints.githubApiUrl,
      PATO_RELEASE_BASE_URL: endpoints.releaseBaseUrl,
      [name]: "s3cret",
    };

    await fetchTargetRelease({ kind: "stable" }, { env });

    const [api, asset] = requests;
    expect(api!.headers.get("authorization")).toBe("Bearer s3cret");
    expect(api!.headers.get("accept")).toBe("application/vnd.github+json");
    expect(api!.headers.get("user-agent")).toBe("pato-cli");
    expect(asset!.headers.get("authorization")).toBeNull();
  });

  test("omits Authorization without a token", async () => {
    json(LATEST, githubRelease);

    await fetchTargetRelease({ kind: "stable" }, { endpoints });

    expect(requests[0]!.headers.get("authorization")).toBeNull();
  });
});

describe("fetchTargetRelease unstable", () => {
  test("reads the rolling release without calling the API", async () => {
    const unstable = { ...metadata, channel: "unstable", tag: "unstable" };
    json("/dl/download/unstable/release-metadata.json", unstable);

    const result = await fetchTargetRelease({ kind: "unstable" }, { endpoints });

    expect(result.metadata).toMatchObject({ channel: "unstable", shortCommit: "dddd444" });
    expect(result.downloadBaseUrl).toBe(`${origin}/dl/download/unstable`);
    expect(requests).toHaveLength(1);
  });

  test("fails when the metadata asset is missing", async () => {
    await expect(fetchTargetRelease({ kind: "unstable" }, { endpoints })).rejects.toThrow(
      "No unstable release metadata found",
    );
  });
});

describe("fetchTargetRelease version", () => {
  const target = { kind: "version", tag: "v0.3.0" } as const;

  test("reads release-metadata.json from the requested tag", async () => {
    json("/dl/download/v0.3.0/release-metadata.json", { ...metadata, tag: "v0.3.0" });

    const result = await fetchTargetRelease(target, { endpoints });

    expect(result.metadata.tag).toBe("v0.3.0");
    expect(result.downloadBaseUrl).toBe(`${origin}/dl/download/v0.3.0`);
    expect(requests).toHaveLength(1);
  });

  test("falls back to the API release for the tag", async () => {
    json(`${API}/tags/v0.3.0`, githubRelease);

    const result = await fetchTargetRelease(target, { endpoints });

    expect(result.metadata).toMatchObject({ version: "0.3.0", tag: "v0.3.0" });
    expect(result.downloadBaseUrl).toBe(`${origin}/dl/download/v0.3.0`);
  });

  test("reports a tag that does not exist", async () => {
    await expect(fetchTargetRelease(target, { endpoints })).rejects.toThrow(
      "Release v0.3.0 not found in acme/widget (HTTP 404",
    );
  });
});

describe("fetchChecksumsText", () => {
  test("returns the body of checksums.txt", async () => {
    const body = `${"a".repeat(64)}  pato-linux-x64\n`;
    routes.set("/dl/download/v0.3.0/checksums.txt", () => new Response(body));

    expect(await fetchChecksumsText(`${origin}/dl/download/v0.3.0`)).toBe(body);
  });

  test("throws on a non-2xx status", async () => {
    await expect(fetchChecksumsText(`${origin}/dl/download/v9.9.9`)).rejects.toThrow(
      `Failed to download checksums.txt (HTTP 404 from ${origin}/dl/download/v9.9.9/checksums.txt)`,
    );
  });

  test("names the URL when the injected fetch cannot connect", async () => {
    const fetchFn = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    await expect(fetchChecksumsText("http://dl.test/x", { fetchFn })).rejects.toThrow(
      "Network request to http://dl.test/x/checksums.txt failed: connection refused",
    );
  });
});
