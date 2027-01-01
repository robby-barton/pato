import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  buildBinary,
  collectUiAssets,
  generateCompiledEntrySource,
  getShortGitCommit,
  parseBuildBinaryArgs,
} from "../scripts/build-binary.ts";

let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "pato-build-binary-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeFixture(root: string, files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), file);
  }
}

describe("parseBuildBinaryArgs", () => {
  test("applies the defaults", () => {
    expect(parseBuildBinaryArgs([])).toEqual({
      target: undefined,
      outfile: "dist/pato",
      version: pkg.version,
      channel: "local",
      commit: getShortGitCommit(),
      skipUiBuild: false,
    });
  });

  test("reads every flag", () => {
    const argv = [
      ...["--target", "bun-linux-arm64", "--outfile", "out/pato-arm"],
      ...["--version", "9.8.7", "--channel", "unstable", "--commit", "f00dbab", "--skip-ui-build"],
    ];
    expect(parseBuildBinaryArgs(argv)).toEqual({
      target: "bun-linux-arm64",
      outfile: "out/pato-arm",
      version: "9.8.7",
      channel: "unstable",
      commit: "f00dbab",
      skipUiBuild: true,
    });
  });

  test.each([
    [["--channel", "dev"], 'Invalid --channel "dev"; expected one of: stable, unstable, local'],
    [["--outfile"], "Missing value for --outfile"],
    [["--version", "--skip-ui-build"], "Missing value for --version"],
    [["--sign"], 'Unknown argument "--sign"'],
  ])("rejects %j", (argv, message) => {
    expect(() => parseBuildBinaryArgs(argv)).toThrow(message);
  });
});

test("getShortGitCommit is 'unknown' outside a git repository", () => {
  expect(getShortGitCommit(tmp)).toBe("unknown");
});

describe("collectUiAssets", () => {
  test("maps nested files to sorted URL paths", () => {
    const uiDir = join(tmp, "ui");
    const files = [
      "sw.js",
      "manifest.webmanifest",
      "index.html",
      "icons/icon-192.png",
      "assets/index-abc.js",
    ];
    writeFixture(uiDir, files);

    const assets = collectUiAssets(uiDir);

    expect(Object.entries(assets)).toEqual(
      [...files].sort().map((file) => [`/${file}`, join(uiDir, file)]),
    );
  });

  test("requires index.html", () => {
    const uiDir = join(tmp, "no-index");
    writeFixture(uiDir, ["sw.js"]);
    expect(() => collectUiAssets(uiDir)).toThrow("UI bundle not found");
  });
});

test("generateCompiledEntrySource embeds, registers, then runs the CLI", () => {
  const source = generateCompiledEntrySource(
    { "/assets/app-1.js": "/repo/dist/ui/assets/app-1.js", "/index.html": "/repo/dist/ui/x.html" },
    "/repo/.build",
    "/repo",
  );

  expect(source).toContain(
    'import asset_0 from "../dist/ui/assets/app-1.js" with { type: "file" };\n' +
      'import asset_1 from "../dist/ui/x.html" with { type: "file" };\n' +
      'import { runCli } from "../src/cli.ts";\n' +
      'import { registerEmbeddedUiAssets } from "../src/ui/embedded-assets.ts";\n',
  );
  expect(source).toContain(
    'registerEmbeddedUiAssets({\n  "/assets/app-1.js": asset_0,\n  "/index.html": asset_1,\n});',
  );
  expect(source).toContain("runCli(process.argv.slice(2))");
});

test("buildBinary removes its temporary entrypoint when compilation fails", () => {
  // The fixture has no `src/`, so the generated entrypoint cannot be compiled.
  const repoRoot = join(tmp, "broken-repo");
  writeFixture(repoRoot, ["dist/ui/index.html"]);
  const options = parseBuildBinaryArgs(["--skip-ui-build"]);

  expect(() => buildBinary(options, repoRoot)).toThrow("failed with exit code");
  expect(existsSync(join(repoRoot, ".build"))).toBe(false);
});
