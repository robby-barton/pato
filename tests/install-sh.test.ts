/** Runs `install.sh` against a local mock of the GitHub Releases download URLs. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "..", "install.sh");
const ASSETS = ["pato-linux-x64", "pato-linux-arm64", "pato-darwin-arm64", "pato-darwin-x64"];
const ASSET = `pato-${process.platform}-${process.arch}`;

/** A distinct mock binary for every release and platform. */
function mockBinary(release: string, asset: string = ASSET): string {
  return `#!/bin/sh\necho "mock ${asset} from ${release}"\n`;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

const routes = new Map<string, string>();

function publish(
  prefix: string,
  release: string,
  checksumLine = (hash: string, asset: string) => `${hash}  ${asset}`,
): void {
  for (const asset of ASSETS) routes.set(`${prefix}/${asset}`, mockBinary(release, asset));
  const lines = ASSETS.map((asset) => checksumLine(sha256(mockBinary(release, asset)), asset));
  routes.set(`${prefix}/checksums.txt`, `${lines.join("\n")}\n`);
}

publish("/latest/download", "latest");
publish("/download/v0.1.0", "v0.1.0");
publish("/download/v0.2.0", "v0.2.0");
// Binary-mode markers and upper-case digests are valid `checksums.txt` content too.
publish("/download/unstable", "unstable", (hash, asset) => `${hash.toUpperCase()} *${asset}`);

publish("/download/bad-checksum", "bad-checksum");
routes.set(`/download/bad-checksum/${ASSET}`, "tampered bytes");
publish("/download/unlisted", "unlisted");
// Near-miss names must not be accepted in place of the exact asset name.
routes.set(
  "/download/unlisted/checksums.txt",
  `${sha256(mockBinary("unlisted"))}  ${ASSET}.sig\n${sha256(mockBinary("unlisted"))}  dist/${ASSET}\n`,
);
publish("/download/no-asset", "no-asset");
routes.delete(`/download/no-asset/${ASSET}`);

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let tmp: string;
let installDir: string;
let scratchDir: string;
let target: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const body = routes.get(new URL(request.url).pathname);
      return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pato-install-sh-"));
  installDir = join(tmp, "nested", "bin");
  scratchDir = join(tmp, "scratch");
  mkdirSync(scratchDir);
  target = join(installDir, "pato");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function install(args: string[] = [], env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn(["sh", SCRIPT, ...args], {
    cwd: tmp,
    env: {
      PATH: process.env.PATH,
      HOME: join(tmp, "home"),
      TMPDIR: scratchDir,
      PATO_RELEASE_BASE_URL: baseUrl,
      PATO_INSTALL_DIR: installDir,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

/** Writes an executable that shadows a system command, returning a PATH that finds it first. */
function shadow(name: string, body: string): string {
  const dir = join(tmp, "shadow");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return `${dir}${delimiter}${process.env.PATH}`;
}

function expectInstalled(release: string, dir: string = installDir): void {
  const binary = join(dir, "pato");
  expect(readFileSync(binary, "utf-8")).toBe(mockBinary(release));
  expect(statSync(binary).mode & 0o777).toBe(0o755);
  expect(readdirSync(dir)).toEqual(["pato"]);
  expect(readdirSync(scratchDir)).toEqual([]);
}

test("is an executable, syntactically valid POSIX script", async () => {
  // The umask of the checkout decides whether group write is set, so only require these bits.
  expect(statSync(SCRIPT).mode & 0o755).toBe(0o755);
  expect(readFileSync(SCRIPT, "utf-8").startsWith("#!/bin/sh\n")).toBe(true);
  expect(await Bun.spawn(["sh", "-n", SCRIPT]).exited).toBe(0);
});

describe("installing", () => {
  test.each<[string, string[], Record<string, string>, string]>([
    ["the latest stable release by default", [], {}, "latest"],
    ["--version <tag>", ["--version", "v0.1.0"], {}, "v0.1.0"],
    ["--version=<tag>", ["--version=v0.1.0"], {}, "v0.1.0"],
    ["PATO_VERSION", [], { PATO_VERSION: "v0.1.0" }, "v0.1.0"],
    ["--unstable", ["--unstable"], {}, "unstable"],
    ["PATO_CHANNEL=unstable", [], { PATO_CHANNEL: "unstable" }, "unstable"],
    ["--version over PATO_VERSION", ["--version", "v0.2.0"], { PATO_VERSION: "v0.1.0" }, "v0.2.0"],
    ["--version over PATO_CHANNEL", ["--version=v0.2.0"], { PATO_CHANNEL: "unstable" }, "v0.2.0"],
    ["--unstable over PATO_VERSION", ["--unstable"], { PATO_VERSION: "v0.1.0" }, "unstable"],
  ])("selects %s", async (_name, args, env, release) => {
    const result = await install(args, env);

    expect(result.code).toBe(0);
    expect(result.out).toContain(`mock ${ASSET} from ${release}\n`);
    expect(result.err).toContain(`export PATH="${installDir}:$PATH"`);
    expectInstalled(release);
  });

  test("replaces an existing binary", async () => {
    mkdirSync(installDir, { recursive: true });
    writeFileSync(target, "old binary", { mode: 0o700 });
    const oldInode = statSync(target).ino;

    expect((await install()).code).toBe(0);

    expectInstalled("latest");
    expect(statSync(target).ino).not.toBe(oldInode);
  });

  test("defaults to $HOME/.local/bin", async () => {
    const result = await install([], { PATO_INSTALL_DIR: undefined });

    expect(result.code).toBe(0);
    expectInstalled("latest", join(tmp, "home", ".local", "bin"));
  });

  test.each([
    ["--install-dir <dir>", (dir: string) => ["--install-dir", dir]],
    ["--install-dir=<dir>", (dir: string) => [`--install-dir=${dir}`]],
  ])("%s overrides PATO_INSTALL_DIR", async (_name, args) => {
    const flagDir = join(tmp, "from flag");

    expect((await install(args(flagDir))).code).toBe(0);

    expectInstalled("latest", flagDir);
    expect(readdirSync(tmp)).not.toContain("nested");
  });

  test.each(["", "/"])("omits the PATH hint when PATH lists the directory%s", async (suffix) => {
    const result = await install(["--install-dir", `${installDir}/`], {
      PATH: `${installDir}${suffix}${delimiter}${process.env.PATH}`,
      PATO_RELEASE_BASE_URL: `${baseUrl}/`,
    });

    expect(result).toMatchObject({ code: 0, err: "" });
    expectInstalled("latest");
  });

  test("succeeds even when the installed binary's --version fails", async () => {
    const binary = "#!/bin/sh\nexit 7\n";
    routes.set(`/download/broken-version/${ASSET}`, binary);
    routes.set("/download/broken-version/checksums.txt", `${sha256(binary)}  ${ASSET}\n`);

    expect((await install(["--version", "broken-version"])).code).toBe(0);
    expect(readFileSync(target, "utf-8")).toBe(binary);
  });
});

test.each(["-h", "--help"])("%s prints usage without installing", async (flag) => {
  const result = await install([flag]);

  expect(result).toMatchObject({ code: 0, err: "" });
  expect(result.out).toStartWith("Usage: install.sh");
  expect(readdirSync(tmp)).not.toContain("nested");
});

describe("failing", () => {
  test.each([
    ["bad-checksum", `checksum mismatch for ${ASSET}`],
    ["unlisted", `${ASSET} is not listed in checksums.txt`],
    ["no-asset", `/download/no-asset/${ASSET}`],
  ])("%s leaves the existing binary untouched", async (version, message) => {
    mkdirSync(installDir, { recursive: true });
    writeFileSync(target, "old binary");
    chmodSync(target, 0o700);
    const before = statSync(target);

    const result = await install(["--version", version]);

    expect(result.code).not.toBe(0);
    expect(result.err).toContain("install.sh: error: ");
    expect(result.err).toContain(message);
    expect(readFileSync(target, "utf-8")).toBe("old binary");
    expect(statSync(target).ino).toBe(before.ino);
    expect(statSync(target).mode).toBe(before.mode);
    expect(readdirSync(installDir)).toEqual(["pato"]);
    expect(readdirSync(scratchDir)).toEqual([]);
  });

  test.each<[string, string[], Record<string, string>, string]>([
    ["an unknown flag", ["--nightly"], {}, "unknown argument: --nightly"],
    ["a missing version", ["--version"], {}, "--version requires a value"],
    ["an empty version", ["--version="], {}, "--version requires a value"],
    ["a flag as a value", ["--install-dir", "--unstable"], {}, "--install-dir requires a value"],
    ["a bad channel", [], { PATO_CHANNEL: "beta" }, "invalid PATO_CHANNEL: beta"],
    ["conflicting flags", ["--unstable", "--version", "v0.1.0"], {}, "cannot combine"],
    ["conflicting env", [], { PATO_CHANNEL: "unstable", PATO_VERSION: "v0.1.0" }, "cannot combine"],
  ])("rejects %s", async (_name, args, env, message) => {
    const result = await install(args, env);

    expect(result.code).not.toBe(0);
    expect(result.err).toContain(message);
    expect(readdirSync(tmp)).not.toContain("nested");
  });

  test.each([
    ["-s", "FreeBSD", "unsupported operating system: FreeBSD"],
    ["-m", "riscv64", "unsupported architecture: riscv64"],
  ])("rejects an unsupported `uname %s`", async (flag, value, message) => {
    const path = shadow(
      "uname",
      `if [ "$1" = ${flag} ]; then echo ${value}; elif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi`,
    );

    const result = await install([], { PATH: path });

    expect(result.code).not.toBe(0);
    expect(result.err).toContain(message);
  });
});

describe("release URLs", () => {
  test.each<[string, string, string, string]>([
    ["Linux", "x86_64", "robby-barton/pato", "pato-linux-x64"],
    ["Linux", "aarch64", "someone/fork", "pato-linux-arm64"],
    ["Darwin", "arm64", "someone/fork", "pato-darwin-arm64"],
    ["Darwin", "amd64", "someone/fork", "pato-darwin-x64"],
  ])("point at GitHub for %s %s", async (os, arch, repo, asset) => {
    shadow("uname", `if [ "$1" = -s ]; then echo ${os}; else echo ${arch}; fi`);
    // Fails every download after recording the URL, so nothing touches the network.
    const path = shadow("curl", 'echo "requested $4" >&2; exit 22');

    const result = await install([], {
      PATH: path,
      PATO_RELEASE_BASE_URL: undefined,
      PATO_REPO: repo === "robby-barton/pato" ? undefined : repo,
    });

    expect(result.code).not.toBe(0);
    expect(result.err).toContain(
      `requested https://github.com/${repo}/releases/latest/download/${asset}\n`,
    );
  });
});
