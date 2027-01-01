import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  "working-directory"?: string;
}

const workflow = parseYaml(
  readFileSync(resolve(import.meta.dir, "../.github/workflows/release.yml"), "utf8"),
);
const steps: Step[] = workflow.jobs.release.steps;

const TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];
const BINARIES = TARGETS.map((target) => `pato-${target}`);
const UPLOADS = ["checksums.txt", ...BINARIES, "release-metadata.json"]
  .sort()
  .map((name) => `dist/release/${name}`)
  .join(" ");
const SHA = "0123456789abcdef0123456789abcdef01234567";

function stepIndex(command: string): number {
  const index = steps.findIndex((step) => step.run?.includes(command));
  if (index === -1) throw new Error(`No step runs "${command}"`);
  return index;
}

function stepScript(name: string): string {
  const script = steps.find((step) => step.name === name)?.run;
  if (!script) throw new Error(`No step named "${name}"`);
  return script;
}

describe("release workflow structure", () => {
  test("triggers on version tags, master, and manual dispatch", () => {
    expect(workflow.on.push).toEqual({ branches: ["master"], tags: ["v*"] });
    expect(workflow.on.workflow_dispatch.inputs.channel).toMatchObject({
      type: "choice",
      options: ["unstable", "stable"],
      default: "unstable",
      required: false,
    });
  });

  test("can write releases and only cancels superseded unstable runs", () => {
    const stable =
      "((github.event_name == 'push' && github.ref_type == 'tag') || inputs.channel == 'stable')";

    expect(workflow.permissions).toEqual({ contents: "write" });
    expect(workflow.concurrency).toEqual({
      group: `release-\${{ ${stable} && github.ref || 'unstable' }}`,
      "cancel-in-progress": `\${{ !${stable} }}`,
    });
  });

  test("gates a single ubuntu job before building and publishing", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["release"]);
    expect(workflow.jobs.release["runs-on"]).toBe("ubuntu-latest");
    expect(steps.slice(0, 7).map((step) => step.uses ?? step.run)).toEqual([
      "actions/checkout@v4",
      "oven-sh/setup-bun@v2",
      "bun install --frozen-lockfile",
      "bun run lint",
      "bun run typecheck",
      "bun run ui:typecheck",
      "bun test",
    ]);

    const order = [
      stepIndex("bun run ui:build"),
      stepIndex("scripts/build-binary.ts"),
      stepIndex("sha256sum"),
      stepIndex("release-metadata.json"),
      stepIndex("gh release"),
    ];
    expect(order[0]).toBeGreaterThanOrEqual(7);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(steps.filter((step) => step.run?.includes("ui:build"))).toHaveLength(1);
    expect(steps[stepIndex("gh release")]!.env).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
  });
});

describe("release workflow scripts", () => {
  let tmp: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "pato-release-workflow-"));
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A scratch checkout whose `git`, `gh`, and `bun run` only record how they were called. */
  function createSandbox(releaseExists = false) {
    const root = mkdtempSync(join(tmp, "case-"));
    const log = join(root, "calls.log");
    const githubEnv = join(root, "github-env");
    const write = (path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    const stub = (name: string, body: string) => {
      write(`bin/${name}`, `#!/bin/sh\n${body}\n`);
      chmodSync(join(root, "bin", name), 0o755);
    };
    const record = (name: string) => `echo "${name} $*" >> "${log}"`;

    write("package.json", JSON.stringify({ version: "4.5.6" }));
    stub("git", `if [ "$1" = rev-parse ]; then echo 0123abc; else ${record("git")}; fi`);
    stub("gh", `${record("gh")}\n[ "$2" != view ] || exit ${releaseExists ? 0 : 1}`);
    stub("bun", `[ "$1" = run ] || exec "${process.execPath}" "$@"\n${record("bun")}`);

    let env: Record<string, string> = {};
    return {
      root,
      write,
      run(script: string, extraEnv: Record<string, string> = {}, cwd = root): string[] {
        writeFileSync(log, "");
        const result = Bun.spawnSync(["bash", "-e", "-c", script], {
          cwd,
          env: {
            PATH: `${join(root, "bin")}:${process.env.PATH}`,
            GITHUB_ENV: githubEnv,
            GITHUB_SHA: SHA,
            ...env,
            ...extraEnv,
          },
        });
        expect(result.stderr.toString()).toBe("");
        expect(result.exitCode).toBe(0);
        return readFileSync(log, "utf8").split("\n").filter(Boolean);
      },
      resolveMetadata(event: string, ref: string, inputChannel = ""): Record<string, string> {
        writeFileSync(githubEnv, "");
        this.run(stepScript("Resolve release metadata"), {
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          GITHUB_REF_NAME: ref.replace(/^refs\/(heads|tags)\//, ""),
          GITHUB_REF_TYPE: ref.startsWith("refs/tags/") ? "tag" : "branch",
          INPUT_CHANNEL: inputChannel,
        });
        const lines = readFileSync(githubEnv, "utf8").trim().split("\n");
        env = Object.fromEntries(lines.map((line) => line.split("=")));
        return env;
      },
    };
  }

  const unstable = { CHANNEL: "unstable", PRERELEASE: "true", TAG: "unstable", VERSION: "4.5.6" };
  const tagged = { CHANNEL: "stable", PRERELEASE: "false", TAG: "v7.8.9", VERSION: "7.8.9" };
  const untagged = { CHANNEL: "stable", PRERELEASE: "false", TAG: "v4.5.6", VERSION: "4.5.6" };

  test.each([
    ["a v* tag push", "push", "refs/tags/v7.8.9", "", tagged],
    ["a master push", "push", "refs/heads/master", "", unstable],
    ["an unstable dispatch", "workflow_dispatch", "refs/heads/master", "unstable", unstable],
    [
      "an unstable dispatch on a tag",
      "workflow_dispatch",
      "refs/tags/v7.8.9",
      "unstable",
      unstable,
    ],
    ["a stable dispatch on a tag", "workflow_dispatch", "refs/tags/v7.8.9", "stable", tagged],
    ["a stable dispatch on a branch", "workflow_dispatch", "refs/heads/master", "stable", untagged],
  ])("resolves metadata for %s", (_, event, ref, inputChannel, expected) => {
    expect(createSandbox().resolveMetadata(event, ref, inputChannel)).toEqual({
      ...expected,
      FULL_COMMIT: SHA,
      SHORT_COMMIT: "0123abc",
      PUBLISHED_AT: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    });
  });

  test("cross-compiles every target with the resolved version metadata", () => {
    const sandbox = createSandbox();
    sandbox.resolveMetadata("push", "refs/tags/v7.8.9");

    expect(sandbox.run(stepScript("Cross-compile binaries"))).toEqual(
      TARGETS.map(
        (target) =>
          `bun run scripts/build-binary.ts --skip-ui-build --target bun-${target} ` +
          `--outfile dist/release/pato-${target} --version 7.8.9 --channel stable --commit 0123abc`,
      ),
    );
  });

  test.skipIf(!Bun.which("sha256sum"))("writes checksums and release metadata", () => {
    const sandbox = createSandbox();
    for (const name of BINARIES) sandbox.write(`dist/release/${name}`, `bytes of ${name}`);
    const { PUBLISHED_AT } = sandbox.resolveMetadata("push", "refs/tags/v7.8.9");
    const releaseDir = join(sandbox.root, "dist/release");
    const checksums = steps.find((step) => step.name === "Generate checksums")!;

    expect(checksums["working-directory"]).toBe("dist/release");
    sandbox.run(checksums.run!, {}, releaseDir);
    sandbox.run(stepScript("Generate release metadata"));

    expect(readFileSync(join(releaseDir, "checksums.txt"), "utf8")).toBe(
      BINARIES.map(
        (name) =>
          `${new Bun.CryptoHasher("sha256").update(`bytes of ${name}`).digest("hex")}  ${name}\n`,
      ).join(""),
    );
    expect(JSON.parse(readFileSync(join(releaseDir, "release-metadata.json"), "utf8"))).toEqual({
      version: "7.8.9",
      channel: "stable",
      tag: "v7.8.9",
      commit: SHA,
      shortCommit: "0123abc",
      publishedAt: PUBLISHED_AT,
      assets: [...BINARIES, "checksums.txt"],
    });
  });

  function publish(ref: string, releaseExists: boolean) {
    const sandbox = createSandbox(releaseExists);
    for (const name of [...BINARIES, "checksums.txt", "release-metadata.json"]) {
      sandbox.write(`dist/release/${name}`, name);
    }
    const { PUBLISHED_AT } = sandbox.resolveMetadata("push", ref);
    return { calls: sandbox.run(stepScript("Publish GitHub release")), publishedAt: PUBLISHED_AT };
  }

  test("creates a missing stable release", () => {
    expect(publish("refs/tags/v7.8.9", false).calls).toEqual([
      "gh release view v7.8.9",
      `gh release create v7.8.9 ${UPLOADS} --prerelease=false --generate-notes --title v7.8.9 --target ${SHA}`,
    ]);
  });

  test("updates an existing stable release", () => {
    expect(publish("refs/tags/v7.8.9", true).calls).toEqual([
      "gh release view v7.8.9",
      "gh release edit v7.8.9 --prerelease=false",
      `gh release upload v7.8.9 ${UPLOADS} --clobber`,
    ]);
  });

  test.each([false, true])("moves the unstable tag and publishes (exists: %p)", (exists) => {
    const { calls, publishedAt } = publish("refs/heads/master", exists);
    const details =
      `--prerelease --target ${SHA} --title unstable (0123abc, ${publishedAt}) ` +
      `--notes Rolling prerelease of pato 4.5.6, built from commit ${SHA} at ${publishedAt}.`;

    expect(calls).toEqual([
      `git tag -f unstable ${SHA}`,
      "git push -f origin refs/tags/unstable",
      "gh release view unstable",
      ...(exists
        ? [`gh release edit unstable ${details}`, `gh release upload unstable ${UPLOADS} --clobber`]
        : [`gh release create unstable ${UPLOADS} ${details}`]),
    ]);
  });
});
