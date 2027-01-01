#!/usr/bin/env bun
/** Compiles `pato` into a standalone Bun executable with the web UI embedded. */
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import pkg from "../package.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dir, "..");
const CHANNELS = ["stable", "unstable", "local"] as const;
const VALUE_FLAGS = ["--target", "--outfile", "--version", "--channel", "--commit"];

export interface BuildBinaryOptions {
  /** A `bun build --target` value; the host platform when omitted. */
  target?: string;
  /** Relative paths are resolved against the repository root. */
  outfile: string;
  version: string;
  channel: (typeof CHANNELS)[number];
  commit: string;
  skipUiBuild: boolean;
}

export function getShortGitCommit(cwd: string = REPO_ROOT): string {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
      cwd,
      stderr: "ignore",
    });
    return (result.success && result.stdout.toString().trim()) || "unknown";
  } catch {
    // `git` is not installed, or `cwd` does not exist.
    return "unknown";
  }
}

export function parseBuildBinaryArgs(argv: string[]): BuildBinaryOptions {
  const values = new Map<string, string>();
  let skipUiBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--skip-ui-build") {
      skipUiBuild = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(flag)) throw new Error(`Unknown argument "${flag}"`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    values.set(flag, value);
  }

  const requestedChannel = values.get("--channel") ?? "local";
  const channel = CHANNELS.find((candidate) => candidate === requestedChannel);
  if (!channel) {
    throw new Error(
      `Invalid --channel "${requestedChannel}"; expected one of: ${CHANNELS.join(", ")}`,
    );
  }

  return {
    target: values.get("--target"),
    outfile: values.get("--outfile") ?? "dist/pato",
    version: values.get("--version") ?? pkg.version,
    channel,
    commit: values.get("--commit") ?? getShortGitCommit(),
    skipUiBuild,
  };
}

/** Maps each file of the built UI, keyed by its URL path in sorted order, to its path on disk. */
export function collectUiAssets(uiDir: string): Record<string, string> {
  if (!existsSync(join(uiDir, "index.html"))) {
    throw new Error(`UI bundle not found: ${join(uiDir, "index.html")} does not exist`);
  }
  const entries = readdirSync(uiDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry): [string, string] => {
      const path = join(entry.parentPath, entry.name);
      return [`/${relative(uiDir, path).split(sep).join("/")}`, path];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(entries);
}

/** The entrypoint, written to `entryDir`, that embeds `assets` and then runs the CLI. */
export function generateCompiledEntrySource(
  assets: Record<string, string>,
  entryDir: string = join(REPO_ROOT, ".build"),
  repoRoot: string = REPO_ROOT,
): string {
  const specifier = (path: string) => {
    const relPath = relative(entryDir, path).split(sep).join("/");
    return JSON.stringify(relPath.startsWith("../") ? relPath : `./${relPath}`);
  };
  const files = Object.entries(assets);
  const imports = files.map(
    ([, path], i) => `import asset_${i} from ${specifier(path)} with { type: "file" };`,
  );
  const registrations = files.map(([url], i) => `  ${JSON.stringify(url)}: asset_${i},`);

  return `${imports.join("\n")}
import { runCli } from ${specifier(join(repoRoot, "src/cli.ts"))};
import { registerEmbeddedUiAssets } from ${specifier(join(repoRoot, "src/ui/embedded-assets.ts"))};

registerEmbeddedUiAssets({
${registrations.join("\n")}
});

runCli(process.argv.slice(2))
  .then((code) => {
    if (code !== 0) {
      process.exit(code);
    }
  })
  .catch((err) => {
    process.stderr.write(\`Error: \${err instanceof Error ? err.message : String(err)}\\n\`);
    process.exit(1);
  });
`;
}

function run(command: string[], cwd: string): void {
  const result = Bun.spawnSync(command, { cwd, stdout: "inherit", stderr: "inherit" });
  if (!result.success) {
    throw new Error(`"${command.slice(1, 3).join(" ")}" failed with exit code ${result.exitCode}`);
  }
}

/** Builds the binary and returns its absolute path. */
export function buildBinary(options: BuildBinaryOptions, repoRoot: string = REPO_ROOT): string {
  if (!options.skipUiBuild) run([process.execPath, "run", "ui:build"], repoRoot);
  const assets = collectUiAssets(join(repoRoot, "dist/ui"));
  const outfile = resolve(repoRoot, options.outfile);
  const defines = {
    PATO_BUILD_VERSION: options.version,
    PATO_BUILD_CHANNEL: options.channel,
    PATO_BUILD_COMMIT: options.commit,
    PATO_BUILD_DATE: new Date().toISOString(),
  };

  const buildDir = join(repoRoot, ".build");
  const entryPath = join(buildDir, `compiled-entry-${process.pid}-${Date.now()}.ts`);
  mkdirSync(buildDir, { recursive: true });
  try {
    writeFileSync(entryPath, generateCompiledEntrySource(assets, buildDir, repoRoot));
    mkdirSync(dirname(outfile), { recursive: true });
    run(
      [
        process.execPath,
        "build",
        entryPath,
        "--compile",
        "--outfile",
        outfile,
        ...(options.target ? ["--target", options.target] : []),
        ...Object.entries(defines).flatMap(([name, value]) => [
          "--define",
          `${name}=${JSON.stringify(value)}`,
        ]),
      ],
      repoRoot,
    );
  } finally {
    rmSync(entryPath, { force: true });
    // Leave the directory alone if another build is still using it.
    if (readdirSync(buildDir).length === 0) rmdirSync(buildDir);
  }
  return outfile;
}

if (import.meta.main) {
  try {
    const outfile = buildBinary(parseBuildBinaryArgs(process.argv.slice(2)));
    process.stdout.write(`Built ${outfile}\n`);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
