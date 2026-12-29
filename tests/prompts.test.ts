import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_DIFF_CHARS,
  DEFAULT_MAX_FAILURE_OUTPUT_CHARS,
  buildBuilderPrompt,
  buildInvestigatorPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  truncatePromptContext,
} from "../src/prompts.ts";
import type { CrossRepoUpstreamChange } from "../src/prompts.ts";
import type { ReposMap, Task } from "../src/schemas.ts";

const task: Task = {
  id: "t1",
  title: "Test task",
  depends_on: [],
  files: ["src/example.ts"],
  instructions: "Implement the example behavior.",
  acceptance_criteria: ["It works"],
};

const baseOptions = {
  task,
  diff: "diff --git a/src/example.ts b/src/example.ts\n+const ok = true;",
};

const normalPrompt = buildReviewerPrompt(baseOptions);

describe("buildPlannerPrompt", () => {
  const plannerBaseOptions = {
    runId: "20261228-000000-test",
    baseBranch: "main",
    featureBranch: "feat/20261228-000000-test",
    spec: "Implement the feature across repositories.",
  };

  test("preserves the existing single-repo prompt when repos is omitted", () => {
    const prompt = buildPlannerPrompt(plannerBaseOptions);

    expect(prompt).toContain("Decompose the following specification into a valid `TasksFile` JSON object.");
    expect(prompt).toContain('- `run_id`: "20261228-000000-test"');
    expect(prompt).toContain('- `base_branch`: "main"');
    expect(prompt).toContain('- `feature_branch`: "feat/20261228-000000-test"');
    expect(prompt).toContain("## Specification\n\nImplement the feature across repositories.");
    expect(prompt).toContain('"depends_on": []');
    expect(prompt).not.toContain("## Target Repositories");
    expect(prompt).not.toContain('"repo"');
    expect(prompt).not.toContain('"repos"');
  });

  test("includes single default repo metadata and task repo guidance when provided", () => {
    const repos: ReposMap = {
      default: {
        path: "/tmp/repos/app",
        base_branch: "main",
        feature_branch: "feat/20261228-000000-test",
      },
    };
    const prompt = buildPlannerPrompt({ ...plannerBaseOptions, repos });

    expect(prompt).toContain("## Target Repositories");
    expect(prompt).toContain("`default`");
    expect(prompt).toContain("/tmp/repos/app");
    expect(prompt).toContain("base_branch=`main`");
    expect(prompt).toContain("feature_branch=`feat/20261228-000000-test`");
    expect(prompt).toContain('"repos"');
    expect(prompt).toContain('"repo": "default"');
    expect(prompt).toContain('Assign each task');
  });

  test("includes all repositories and task repo schema guidance for multiple repos", () => {
    const repos: ReposMap = {
      api: {
        path: "/tmp/repos/api",
        base_branch: "main",
        feature_branch: "feat/20261228-000000-test",
      },
      web: {
        path: "/tmp/repos/web",
        base_branch: "develop",
        feature_branch: "feat/20261228-000000-test",
      },
    };
    const prompt = buildPlannerPrompt({ ...plannerBaseOptions, repos });

    expect(prompt).toContain("## Target Repositories");
    expect(prompt).toContain("`api`");
    expect(prompt).toContain("`web`");
    expect(prompt).toContain("/tmp/repos/api");
    expect(prompt).toContain("/tmp/repos/web");
    expect(prompt).toContain("base_branch=`main`");
    expect(prompt).toContain("base_branch=`develop`");
    expect(prompt).toContain("feature_branch=`feat/20261228-000000-test`");
    expect(prompt).toContain("Assign each task to a repository by setting its `\"repo\"` field");
    expect(prompt).toContain('"repo": "api"');
    expect(prompt).toContain('"repos":');
    expect(prompt).toContain('relative to that repository');
  });

  test("escapes the example task repo alias so the JSON example stays valid", () => {
    const repos: ReposMap = {
      "team\\api": {
        path: "/tmp/repos/api",
        base_branch: "main",
        feature_branch: "feat/20261228-000000-test",
      },
    };
    const prompt = buildPlannerPrompt({ ...plannerBaseOptions, repos });

    const match = prompt.match(/```json\n([\s\S]*?)\n```/);
    expect(match).not.toBeNull();
    const example = JSON.parse(match![1]!);
    expect(example.tasks[0].repo).toBe("team\\api");
    expect(example.repos["team\\api"].path).toBe("/tmp/repos/api");
  });
});

describe("buildBuilderPrompt", () => {
  const builderBaseOptions = {
    task,
    spec: "Implement the feature across repositories.",
    attempt: 1,
  };

  test("preserves the existing single-repo prompt when crossRepoChanges is omitted", () => {
    const prompt = buildBuilderPrompt(builderBaseOptions);

    expect(prompt).toContain("# Assigned Task: t1 — Test task (Attempt 1)");
    expect(prompt).toContain("## Task Instructions");
    expect(prompt).toContain("## Overall Specification (Context Only)");
    expect(prompt).not.toContain("## Cross-Repo Upstream Changes");
  });

  test("preserves the existing single-repo prompt when crossRepoChanges is empty", () => {
    const omitted = buildBuilderPrompt(builderBaseOptions);
    const empty = buildBuilderPrompt({ ...builderBaseOptions, crossRepoChanges: [] });

    expect(empty).toBe(omitted);
    expect(empty).not.toContain("## Cross-Repo Upstream Changes");
  });

  test("renders a single cross-repo upstream diff with task ID, repo alias, short SHA, and diff", () => {
    const changes: CrossRepoUpstreamChange[] = [
      {
        taskId: "t1",
        taskTitle: "Add API endpoint",
        repoAlias: "api",
        commitSha: "abcdef1234567890",
        diff: "diff --git a/src/api.ts b/src/api.ts\n+export const version = 2;",
      },
    ];
    const prompt = buildBuilderPrompt({ ...builderBaseOptions, crossRepoChanges: changes });

    expect(prompt).toContain("## Cross-Repo Upstream Changes");
    expect(prompt).toContain("### Upstream Task: t1 (repo: `api`, commit: `abcdef1`) — Add API endpoint");
    expect(prompt).toContain("```diff\ndiff --git a/src/api.ts b/src/api.ts\n+export const version = 2;\n```");
    expect(prompt).not.toContain("abcdef1234567890");
  });

  test("preserves the original diff text, including trailing whitespace and blank context lines", () => {
    const diff =
      "diff --git a/src/api.ts b/src/api.ts\n" +
      "@@ -1,2 +1,2 @@\n" +
      " \n" +
      "-export const version = 1;\n" +
      "+export const version = 2;  \n";
    const prompt = buildBuilderPrompt({
      ...builderBaseOptions,
      crossRepoChanges: [
        {
          taskId: "t1",
          repoAlias: "api",
          commitSha: "abcdef1234567890",
          diff,
        },
      ],
    });

    expect(prompt).toContain(`\`\`\`diff\n${diff}\`\`\``);
  });

  test("uses a fence longer than any backtick run in the diff", () => {
    const diff =
      "diff --git a/README.md b/README.md\n" +
      "\n" +
      " ```ts\n" +
      "+const value = 1;\n" +
      " ```\n";
    const prompt = buildBuilderPrompt({
      ...builderBaseOptions,
      crossRepoChanges: [
        {
          taskId: "t1",
          repoAlias: "docs",
          commitSha: "abcdef1234567890",
          diff,
        },
      ],
    });

    expect(prompt).toContain(`\`\`\`\`diff\n${diff}\`\`\`\``);
    expect(prompt).not.toContain(`\`\`\`diff\n${diff}\`\`\`\n`);
  });

  test("renders multiple upstream cross-repo diffs in order", () => {
    const changes: CrossRepoUpstreamChange[] = [
      {
        taskId: "t1",
        repoAlias: "api",
        commitSha: "1111111aaaaaaa",
        diff: "diff --git a/api.ts b/api.ts\n+api change",
      },
      {
        taskId: "t2",
        taskTitle: "Update shared types",
        repoAlias: "shared",
        commitSha: "2222222bbbbbbb",
        diff: "diff --git a/types.ts b/types.ts\n+type change",
      },
    ];
    const prompt = buildBuilderPrompt({ ...builderBaseOptions, crossRepoChanges: changes });

    expect(prompt).toContain("## Cross-Repo Upstream Changes");
    const firstIndex = prompt.indexOf("### Upstream Task: t1 (repo: `api`, commit: `1111111`)");
    const secondIndex = prompt.indexOf("### Upstream Task: t2 (repo: `shared`, commit: `2222222`) — Update shared types");
    expect(firstIndex).toBeGreaterThan(-1);
    expect(secondIndex).toBeGreaterThan(firstIndex);
    expect(prompt).toContain("commit: `1111111`");
    expect(prompt).toContain("+api change");
    expect(prompt).toContain("+type change");
  });
});

describe("buildReviewerPrompt", () => {
  test("attempt 1 does not include retry review context", () => {
    const prompt = buildReviewerPrompt({
      ...baseOptions,
      attempt: 1,
      previousReviewIssues: ["Missing test coverage"],
    });

    expect(prompt).toBe(normalPrompt);
    expect(prompt).not.toContain("This is retry attempt 1.");
    expect(prompt).not.toContain("Missing test coverage");
  });

  test("omitted attempt does not include retry review context", () => {
    const prompt = buildReviewerPrompt({
      ...baseOptions,
      previousReviewIssues: ["Missing test coverage"],
    });

    expect(prompt).toBe(normalPrompt);
    expect(prompt).not.toContain("This is retry attempt");
    expect(prompt).not.toContain("Missing test coverage");
  });

  test("retry attempt > 1 with prior issues includes scoped instructions and issues", () => {
    const prompt = buildReviewerPrompt({
      ...baseOptions,
      attempt: 3,
      previousReviewIssues: ["Missing test coverage", "Broken error handling"],
    });

    expect(prompt).toContain(
      "This is retry attempt 3. Focus only on verifying that the previously reported issues are resolved and that no new functional bugs or regressions were introduced. Do not raise new style, hardening, or minor edge-case nitpicks.",
    );
    expect(prompt).toContain("- Missing test coverage");
    expect(prompt).toContain("- Broken error handling");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("Implement the example behavior.");
  });

  test("retry attempt > 1 without prior issues preserves normal prompt", () => {
    const omitted = buildReviewerPrompt({ ...baseOptions, attempt: 2 });
    expect(omitted).toBe(normalPrompt);
    expect(omitted).not.toContain("This is retry attempt");
    expect(omitted).not.toContain("Previously reported issues");

    const empty = buildReviewerPrompt({
      ...baseOptions,
      attempt: 2,
      previousReviewIssues: [],
    });
    expect(empty).toBe(normalPrompt);
    expect(empty).not.toContain("This is retry attempt");
    expect(empty).not.toContain("Previously reported issues");
  });

  test("truncates large diffs and includes omitted bytes/lines, base ref, and full diff path", () => {
    const bigDiff = Array.from({ length: 2_500 }, (_, i) => `+export const line_${i} = "${"x".repeat(40)}";`).join("\n");
    expect(bigDiff.length).toBeGreaterThan(DEFAULT_MAX_DIFF_CHARS);

    const prompt = buildReviewerPrompt({
      task,
      diff: bigDiff,
      diffBaseRef: "486dcfd8701e97d2c65618d9671c372f91fa6ebc",
      fullDiffPath: "/tmp/run/prompts/t3.reviewer.1.diff",
    });

    expect(prompt.length).toBeLessThan(DEFAULT_MAX_DIFF_CHARS + 2_000);
    expect(prompt).toContain("...[truncated: omitted ");
    expect(prompt).toContain("bytes / ");
    expect(prompt).toContain("lines of git diff");
    expect(prompt).toContain("ref: `486dcfd8701e`");
    expect(prompt).toContain("full git diff: `/tmp/run/prompts/t3.reviewer.1.diff`");
  });
});

describe("prompt context truncation", () => {
  test("truncatePromptContext leaves text under the cap untouched", () => {
    const res = truncatePromptContext("short text", 100, { label: "diff" });
    expect(res).toEqual({
      text: "short text",
      truncated: false,
      omittedBytes: 0,
      omittedLines: 0,
    });
  });

  test("truncatePromptContext enforces maxChars and reports omitted bytes, lines, ref, and path", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line-${i}: ${"a".repeat(30)}`);
    const input = lines.join("\n");
    const res = truncatePromptContext(input, 500, {
      label: "git diff",
      ref: "abc1234",
      path: "/tmp/run/prompts/t1.diff",
    });

    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(500);
    expect(res.omittedBytes).toBeGreaterThan(0);
    expect(res.omittedLines).toBeGreaterThan(0);
    expect(res.text).toContain(
      `...[truncated: omitted ${res.omittedBytes} bytes / ${res.omittedLines} lines of git diff (ref: \`abc1234\`, full git diff: \`/tmp/run/prompts/t1.diff\`)]`,
    );
  });

  test("buildInvestigatorPrompt caps both diff and failureOutput with truncation markers", () => {
    const bigDiff = Array.from({ length: 2_000 }, (_, i) => `+const d${i} = "${"d".repeat(30)}";`).join("\n");
    const bigFailure = Array.from({ length: 1_000 }, (_, i) => `FAIL test ${i}: ${"e".repeat(30)}`).join("\n");
    expect(bigDiff.length).toBeGreaterThan(DEFAULT_MAX_DIFF_CHARS);
    expect(bigFailure.length).toBeGreaterThan(DEFAULT_MAX_FAILURE_OUTPUT_CHARS);

    const prompt = buildInvestigatorPrompt({
      task,
      spec: "Spec",
      diff: bigDiff,
      failureOutput: bigFailure,
      diffBaseRef: "55f8bbd",
      fullDiffPath: "/tmp/run/prompts/t3.investigator.1.diff",
      failureLogPath: "/tmp/run/logs/t3.builder.2.jsonl",
    });

    expect(prompt.length).toBeLessThan(
      DEFAULT_MAX_DIFF_CHARS + DEFAULT_MAX_FAILURE_OUTPUT_CHARS + 2_000,
    );
    expect(prompt).toContain("lines of git diff (ref: `55f8bbd`, full git diff: `/tmp/run/prompts/t3.investigator.1.diff`)");
    expect(prompt).toContain("lines of failure output (full failure output: `/tmp/run/logs/t3.builder.2.jsonl`)");
  });

  test("buildBuilderPrompt caps previousError with truncation marker and previousLogPath", () => {
    const bigError = Array.from({ length: 1_000 }, (_, i) => `ERR ${i}: ${"z".repeat(30)}`).join("\n");
    expect(bigError.length).toBeGreaterThan(DEFAULT_MAX_FAILURE_OUTPUT_CHARS);

    const prompt = buildBuilderPrompt({
      task,
      spec: "Spec",
      attempt: 2,
      previousError: bigError,
      previousLogPath: "/tmp/run/logs/t3.builder.1.jsonl",
    });

    expect(prompt.length).toBeLessThan(DEFAULT_MAX_FAILURE_OUTPUT_CHARS + 2_000);
    expect(prompt).toContain(
      "lines of previous attempt output (full previous attempt output: `/tmp/run/logs/t3.builder.1.jsonl`)",
    );
  });
});
