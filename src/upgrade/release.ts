/**
 * GitHub Releases client for `pato upgrade`: endpoint configuration, release metadata lookup,
 * and `checksums.txt` retrieval.
 */
import { z } from "zod";
import {
  DEFAULT_GITHUB_API_URL,
  DEFAULT_PATO_REPO,
  type ReleaseMetadata,
  ReleaseMetadataSchema,
  type UpgradeTarget,
} from "./core.ts";

export interface ReleaseEndpoints {
  repo: string;
  githubApiUrl: string;
  releaseBaseUrl: string;
  authToken?: string;
}

export interface ResolvedRelease {
  metadata: ReleaseMetadata;
  downloadBaseUrl: string;
}

export interface FetchReleaseOptions {
  env?: NodeJS.ProcessEnv;
  endpoints?: ReleaseEndpoints;
  fetchFn?: typeof fetch;
}

/** The subset of the GitHub REST release object used here. */
const GitHubReleaseSchema = z.object({
  tag_name: z.string().min(1),
  published_at: z.string().nullish(),
  target_commitish: z.string().optional(),
  assets: z.array(z.object({ name: z.string() })).default([]),
});

type GitHubRelease = z.infer<typeof GitHubReleaseSchema>;

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

export function resolveReleaseEndpoints(env: NodeJS.ProcessEnv = process.env): ReleaseEndpoints {
  const repo = trimTrailingSlashes(env.PATO_REPO || DEFAULT_PATO_REPO);
  return {
    repo,
    githubApiUrl: trimTrailingSlashes(env.PATO_GITHUB_API_URL || DEFAULT_GITHUB_API_URL),
    releaseBaseUrl: trimTrailingSlashes(
      env.PATO_RELEASE_BASE_URL || `https://github.com/${repo}/releases`,
    ),
    authToken: env.GITHUB_TOKEN || env.GH_TOKEN || undefined,
  };
}

async function request(
  url: string,
  fetchFn: typeof fetch,
  headers?: Record<string, string>,
): Promise<Response> {
  try {
    return await fetchFn(url, { headers });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Network request to ${url} failed: ${reason}`);
  }
}

function httpError(response: Response, url: string, summary: string): Error {
  return new Error(`${summary} (HTTP ${response.status} from ${url})`);
}

async function parseJson<S extends z.ZodTypeAny>(
  response: Response,
  url: string,
  schema: S,
): Promise<z.output<S>> {
  try {
    return schema.parse(await response.json());
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid release data from ${url}: ${reason}`);
  }
}

/** The only place the auth token is sent: release asset URLs must never receive it. */
async function fetchGitHubRelease(
  endpoints: ReleaseEndpoints,
  path: string,
  notFoundMessage: string,
  fetchFn: typeof fetch,
): Promise<GitHubRelease> {
  const url = `${endpoints.githubApiUrl}/repos/${endpoints.repo}/releases/${path}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "pato-cli",
  };
  if (endpoints.authToken) headers.Authorization = `Bearer ${endpoints.authToken}`;

  const response = await request(url, fetchFn, headers);
  if (response.ok) return parseJson(response, url, GitHubReleaseSchema);

  if (response.status === 404) throw httpError(response, url, notFoundMessage);
  if (response.status === 401) {
    throw httpError(response, url, "GitHub rejected the token; check GITHUB_TOKEN or GH_TOKEN");
  }
  if (response.status === 403 || response.status === 429) {
    throw httpError(
      response,
      url,
      "GitHub API rate limit exceeded or access denied; " +
        "set a valid GITHUB_TOKEN or GH_TOKEN, or retry later",
    );
  }
  throw httpError(response, url, "GitHub API request failed");
}

/** Returns null when the release has no `release-metadata.json` (HTTP 404). */
async function fetchMetadataAsset(
  downloadBaseUrl: string,
  fetchFn: typeof fetch,
): Promise<ReleaseMetadata | null> {
  const url = `${downloadBaseUrl}/release-metadata.json`;
  const response = await request(url, fetchFn);
  if (response.status === 404) return null;
  if (!response.ok) throw httpError(response, url, "Failed to download release metadata");
  return parseJson(response, url, ReleaseMetadataSchema);
}

/** Stands in for `release-metadata.json` on releases published without it. */
function metadataFromGitHubRelease(release: GitHubRelease): ReleaseMetadata {
  const { tag_name: tag, published_at, target_commitish, assets } = release;
  // `target_commitish` may be a branch name rather than a commit SHA.
  const isSha = /^[0-9a-f]{7,40}$/i.test(target_commitish ?? "");
  return ReleaseMetadataSchema.parse({
    version: tag.replace(/^v/, ""),
    channel: "stable",
    tag,
    commit: isSha ? target_commitish : undefined,
    publishedAt: published_at ?? undefined,
    assets: assets.map((asset) => asset.name),
  });
}

export async function fetchTargetRelease(
  target: UpgradeTarget,
  options: FetchReleaseOptions = {},
): Promise<ResolvedRelease> {
  const endpoints = options.endpoints ?? resolveReleaseEndpoints(options.env);
  const fetchFn = options.fetchFn ?? fetch;
  const downloadUrl = (tag: string) => `${endpoints.releaseBaseUrl}/download/${tag}`;

  if (target.kind === "stable") {
    const latest = await fetchGitHubRelease(
      endpoints,
      "latest",
      `No stable release found for ${endpoints.repo}`,
      fetchFn,
    );
    const downloadBaseUrl = downloadUrl(latest.tag_name);
    const metadata = await fetchMetadataAsset(downloadBaseUrl, fetchFn);
    return { metadata: metadata ?? metadataFromGitHubRelease(latest), downloadBaseUrl };
  }

  const tag = target.kind === "unstable" ? "unstable" : target.tag;
  const downloadBaseUrl = downloadUrl(tag);
  const metadata = await fetchMetadataAsset(downloadBaseUrl, fetchFn);
  if (metadata) return { metadata, downloadBaseUrl };

  if (target.kind === "unstable") {
    throw new Error(
      `No unstable release metadata found at ${downloadBaseUrl}/release-metadata.json (HTTP 404)`,
    );
  }
  const release = await fetchGitHubRelease(
    endpoints,
    `tags/${encodeURIComponent(tag)}`,
    `Release ${tag} not found in ${endpoints.repo}`,
    fetchFn,
  );
  return { metadata: metadataFromGitHubRelease(release), downloadBaseUrl };
}

export async function fetchChecksumsText(
  downloadBaseUrl: string,
  options: Pick<FetchReleaseOptions, "fetchFn"> = {},
): Promise<string> {
  const url = `${downloadBaseUrl}/checksums.txt`;
  const response = await request(url, options.fetchFn ?? fetch);
  if (!response.ok) throw httpError(response, url, "Failed to download checksums.txt");
  return response.text();
}
