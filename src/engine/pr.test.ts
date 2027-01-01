import { describe, expect, test } from "bun:test";
import { type StateFile, StateFileSchema } from "../schemas.ts";
import type { CommandResult } from "./git.ts";
import {
  checkRunPrs,
  evaluateRequiredPrChecks,
  executePrMerge,
  formatRequiredChecksReason,
  type PrCheckBucket,
  type PrCommandRunner,
  PrPreflightError,
  type PrRequiredCheck,
} from "./pr.ts";

const PR_URL = "https://github.com/acme/api/pull/31";
const CHECKS_ARGS = ["pr", "checks", "31", "--repo", "github.com/acme/api", "--required"];
const JSON_CHECKS_ARGS = [...CHECKS_ARGS, "--json", "name,state,bucket"];

const result = (exitCode: number, stdout = "", stderr = ""): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});

/** What `gh < 2.50` prints for `gh pr checks --json`. */
const NO_JSON_FLAG = result(1, "", "unknown flag: --json\n\nUsage:  gh pr checks [flags]\n");

const row = (name: string, bucket: string) =>
  `${name}\t${bucket}\t1m2s\thttps://github.com/acme/api/runs/7\tsome description`;
const rows = (...checks: Array<[string, string]>) =>
  `${checks.map(([name, bucket]) => row(name, bucket)).join("\n")}\n`;
const check = (name: string, bucket: PrCheckBucket, state = ""): PrRequiredCheck => ({
  name,
  state,
  bucket,
});

const state: StateFile = StateFileSchema.parse({
  run_id: "run-1",
  status: "completed",
  stage: "done",
  pid: null,
  started_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  tasks: {},
});

const targets = [
  {
    alias: "default",
    repo: { path: "/repos/api", base_branch: "main", feature_branch: "feat/x" },
  },
];

interface GitHubStub {
  json: CommandResult;
  plain?: CommandResult;
  /** Omitted from `gh pr view` when undefined. */
  baseRefName?: string;
  /** What `gh api` answers. */
  rules?: CommandResult;
  pushUrl?: string;
}

/** A runner for one open PR that records every `gh` call. */
function stubGitHub({
  json,
  plain = result(1, "", "not expected"),
  baseRefName,
  rules = result(0, "[]"),
  pushUrl = "https://github.com/acme/api.git",
}: GitHubStub) {
  const ghCalls: string[][] = [];
  const runner: PrCommandRunner = {
    async runGit() {
      return result(0, `${pushUrl}\n`);
    },
    async runGh(args) {
      ghCalls.push(args);
      if (args[0] === "api") {
        return rules;
      }
      if (args[1] === "checks") {
        return args.includes("--json") ? json : plain;
      }
      const view = { number: 31, url: PR_URL, state: "OPEN", mergeCommit: null, baseRefName };
      return args[1] === "view" ? result(0, JSON.stringify(view)) : result(0);
    },
  };
  return { runner, ghCalls };
}

/** Checks one open PR, answering `gh` as the stub describes. */
async function checkStubbedPr(stub: GitHubStub) {
  const { runner, ghCalls } = stubGitHub(stub);
  const checked = await checkRunPrs({ runId: "run-1", state, targets, runner });
  return {
    checked,
    checksCalls: ghCalls.filter((args) => args[1] === "checks"),
    apiCalls: ghCalls.filter((args) => args[0] === "api"),
    viewCalls: ghCalls.filter((args) => args[1] === "view"),
  };
}

/** Checks one open PR, answering `gh pr checks` with or without `--json` as given. */
const checkPr = (json: CommandResult, plain?: CommandResult) => checkStubbedPr({ json, plain });

describe("required checks with gh --json support", () => {
  test.each([
    ["success", result(0, JSON.stringify([check("build", "pass", "SUCCESS")])), "passed"],
    ["pending exit 8", result(8, JSON.stringify([check("lint", "pending", "QUEUED")])), "pending"],
    ["no required checks", result(1, "", "no required checks reported"), "passed"],
    ["an HTTP error", result(1, "", "HTTP 502: bad gateway"), "unavailable"],
    ["another unknown flag", result(1, "", "unknown flag: --required"), "unavailable"],
    ["unreadable output", result(0, row("build", "pass")), "unavailable"],
  ] as const)("runs gh pr checks once on %s", async (_label, json, status) => {
    const { checked, checksCalls } = await checkPr(json);

    expect(checked.status).toBe(status);
    expect(checksCalls).toEqual([JSON_CHECKS_ARGS]);
  });
});

describe("required checks with gh lacking --json", () => {
  test.each([
    ["pass", 0, "passed"],
    ["skipping", 0, "passed"],
    ["pending", 8, "pending"],
    ["fail", 1, "failing"],
    ["cancel", 1, "failing"],
  ] as const)("reads a %s row (exit %i) as %s", async (bucket, exitCode, status) => {
    const { checked, checksCalls } = await checkPr(
      NO_JSON_FLAG,
      result(exitCode, rows(["CI / unit tests", bucket])),
    );

    expect(checksCalls).toEqual([JSON_CHECKS_ARGS, CHECKS_ARGS]);
    expect(checked).toMatchObject({ status, mergeable: status === "passed" });
    expect(checked.checks).toEqual([check("CI / unit tests", bucket)]);
  });

  test("pending outranks failed and cancelled rows", async () => {
    const stdout = rows(
      ["build", "pass"],
      ["docs", "skipping"],
      ["unit", "fail"],
      ["lint", "pending"],
      ["e2e", "cancel"],
    );
    const { checked } = await checkPr(NO_JSON_FLAG, result(1, stdout.replace(/\n/g, "\r\n")));

    expect(checked).toMatchObject({ status: "pending", mergeable: false });
    expect(checked.checks).toEqual([
      check("build", "pass"),
      check("docs", "skipping"),
      check("unit", "fail"),
      check("lint", "pending"),
      check("e2e", "cancel"),
    ]);
    expect(checked.pendingChecks).toEqual([check("lint", "pending")]);
    expect(checked.failingChecks).toEqual([check("unit", "fail"), check("e2e", "cancel")]);
    expect(checked.reason).toContain("have not completed: lint (pending)");
    expect(checked.reason).toContain("failed or were cancelled: unit (fail), e2e (cancel)");
  });

  test("falls back when the unknown flag message is on stdout", async () => {
    const { checked, checksCalls } = await checkPr(
      result(1, "unknown flag: --json\n"),
      result(0, rows(["build", "pass"])),
    );

    expect(checksCalls).toEqual([JSON_CHECKS_ARGS, CHECKS_ARGS]);
    expect(checked).toMatchObject({ status: "passed", mergeable: true });
  });

  test.each(["no required checks reported", "no checks reported"])(
    "passes when gh says %s",
    async (message) => {
      const { checked } = await checkPr(
        NO_JSON_FLAG,
        result(1, "", `${message} on the 'feat/x' branch`),
      );

      expect(checked).toMatchObject({ status: "passed", mergeable: true, checks: [] });
      expect(checked.reason).toBeNull();
    },
  );

  test.each([
    ["the command fails", result(1, "", "HTTP 502: bad gateway"), "exit 1: HTTP 502: bad gateway"],
    ["output is empty", result(0, "\n"), "unexpected output: (empty)"],
    ["a row has no tabs", result(0, "build pass"), "unexpected output: build pass"],
    ["a name is blank", result(0, row(" ", "pass")), "unexpected output"],
    ["a bucket is unknown", result(1, row("build", "success")), "exit 1: build\tsuccess"],
    [
      "one row of several is malformed",
      result(0, `${rows(["build", "pass"])}truncated`),
      "unexpected output",
    ],
  ])("is unavailable when %s", async (_label, plain, message) => {
    const { checked } = await checkPr(NO_JSON_FLAG, plain);

    expect(checked).toMatchObject({ status: "unavailable", mergeable: false, checks: [] });
    expect(checked.reason).toContain(`could not verify required checks of ${PR_URL}`);
    expect(checked.reason).toContain(message);
  });

  test.each([0, 1])("redacts credentials in unreadable output (exit %i)", async (exitCode) => {
    const { checked } = await checkPr(
      NO_JSON_FLAG,
      result(exitCode, "see https://user:s3cret@github.com/acme/api"),
    );

    expect(checked.reason).toContain("https://***@github.com/acme/api");
    expect(checked.reason).not.toContain("s3cret");
  });
});

describe("formatRequiredChecksReason without check states", () => {
  test("names blocking checks by bucket", () => {
    const evaluation = evaluateRequiredPrChecks([
      check("build", "pass"),
      check("lint", "pending"),
      check("unit", "fail"),
      check("e2e", "cancel"),
    ]);

    expect(formatRequiredChecksReason(PR_URL, evaluation)).toBe(
      `pull request ${PR_URL} is not mergeable: required checks have not completed: lint (pending); required checks failed or were cancelled: unit (fail), e2e (cancel)`,
    );
  });

  test("is null when every check passed or was skipped", () => {
    const evaluation = evaluateRequiredPrChecks([
      check("build", "pass"),
      check("docs", "skipping"),
    ]);

    expect(formatRequiredChecksReason(PR_URL, evaluation)).toBeNull();
  });
});

describe("ruleset required checks", () => {
  /** A `rules/branches` response with one `required_status_checks` rule per context group. */
  const rulesRequiring = (...groups: string[][]) =>
    result(
      0,
      JSON.stringify([
        { type: "deletion" },
        ...groups.map((contexts) => ({
          type: "required_status_checks",
          parameters: { required_status_checks: contexts.map((context) => ({ context })) },
        })),
      ]),
    );
  const NONE_REPORTED = result(1, "", "no required checks reported on the 'feat/x' branch");
  const expected = (name: string) => check(name, "pending", "EXPECTED");

  test("requests the PR's base branch from gh pr view", async () => {
    const { viewCalls } = await checkStubbedPr({ json: NONE_REPORTED, baseRefName: "main" });

    expect(viewCalls).toEqual([
      [
        "pr",
        "view",
        "feat/x",
        "--repo",
        "github.com/acme/api",
        "--json",
        "number,url,state,mergeCommit,baseRefName",
      ],
    ]);
  });

  test.each([
    ["--json", { json: NONE_REPORTED }],
    ["non-JSON", { json: NO_JSON_FLAG, plain: NONE_REPORTED }],
  ])("is pending while a required check is unreported (%s gh)", async (_label, answers) => {
    const { checked } = await checkStubbedPr({
      ...answers,
      baseRefName: "main",
      rules: rulesRequiring(["verify"]),
    });

    expect(checked).toMatchObject({ status: "pending", mergeable: false });
    expect(checked.checks).toEqual([expected("verify")]);
    expect(checked.pendingChecks).toEqual([expected("verify")]);
    expect(checked.reason).toContain("have not completed: verify (EXPECTED)");
  });

  test("adds only the unreported check to the reported ones", async () => {
    const reported = check("build", "pass", "SUCCESS");
    const { checked } = await checkStubbedPr({
      json: result(0, JSON.stringify([reported])),
      baseRefName: "main",
      rules: rulesRequiring(["build", "verify"]),
    });

    expect(checked).toMatchObject({ status: "pending", mergeable: false });
    expect(checked.checks).toEqual([reported, expected("verify")]);
    expect(checked.pendingChecks).toEqual([expected("verify")]);
  });

  test("does not duplicate checks across rules or reported states", async () => {
    const reported = [
      check("build", "pass", "SUCCESS"),
      check("lint", "pending", "QUEUED"),
      check("unit", "fail", "FAILURE"),
    ];
    const { checked } = await checkStubbedPr({
      json: result(1, JSON.stringify(reported)),
      baseRefName: "main",
      rules: rulesRequiring(["unit", "lint", "verify"], ["build", "verify", ""]),
    });

    expect(checked.checks).toEqual([...reported, expected("verify")]);
  });

  test("passes a branch with no rules when nothing is reported", async () => {
    const { checked, apiCalls } = await checkStubbedPr({
      json: NONE_REPORTED,
      baseRefName: "develop",
    });

    expect(checked).toMatchObject({ status: "passed", mergeable: true, checks: [] });
    expect(apiCalls).toEqual([
      ["api", "--hostname", "github.com", "repos/acme/api/rules/branches/develop"],
    ]);
  });

  test("passes once the required check is reported passing", async () => {
    const reported = check("verify", "pass", "SUCCESS");
    const { checked } = await checkStubbedPr({
      json: result(0, JSON.stringify([reported])),
      baseRefName: "main",
      rules: rulesRequiring(["verify"]),
    });

    expect(checked).toMatchObject({ status: "passed", mergeable: true });
    expect(checked.checks).toEqual([reported]);
  });

  test.each([
    ["gh api fails", { ...rulesRequiring(["verify"]), exitCode: 1 }],
    ["the response is not JSON", result(0, "<html>")],
    ["the response is not an array", result(0, '{"message":"Not Found"}')],
    ["a rule lacks parameters", result(0, '[{"type":"required_status_checks"}]')],
  ])("ignores rulesets when %s", async (_label, rules) => {
    const { checked } = await checkStubbedPr({ json: NONE_REPORTED, baseRefName: "main", rules });

    expect(checked).toMatchObject({ status: "passed", mergeable: true, checks: [] });
  });

  test("does not read rulesets when gh pr checks fails", async () => {
    const { checked, apiCalls } = await checkStubbedPr({
      json: result(1, "", "HTTP 502: bad gateway"),
      baseRefName: "main",
    });

    expect(checked.status).toBe("unavailable");
    expect(apiCalls).toEqual([]);
  });

  test("executePrMerge refuses to merge, reading an encoded branch on the PR's host", async () => {
    const { runner, ghCalls } = stubGitHub({
      json: NONE_REPORTED,
      baseRefName: "release/2.x",
      rules: rulesRequiring(["verify"]),
      pushUrl: "https://ghe.example.com/acme/api.git",
    });
    const merge = executePrMerge({
      runId: "run-1",
      state,
      statePath: "/repos/api/state.json",
      targets,
      runner,
    });

    await expect(merge).rejects.toThrow(PrPreflightError);
    await expect(merge).rejects.toThrow("have not completed: verify (EXPECTED)");
    expect(ghCalls.filter((args) => args[0] === "api")).toEqual([
      ["api", "--hostname", "ghe.example.com", "repos/acme/api/rules/branches/release%2F2.x"],
    ]);
    expect(ghCalls.some((args) => args[1] === "merge")).toBe(false);
  });
});
