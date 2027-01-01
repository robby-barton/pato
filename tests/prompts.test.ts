import { describe, expect, test } from "bun:test";
import type { CrossRepoUpstreamChange, E2ePlanContext } from "../src/prompts.ts";
import {
  buildBuilderPrompt,
  buildE2eBuilderPrompt,
  buildE2eInvestigatorPrompt,
  buildE2eReviewerPrompt,
  buildInvestigatorPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  DEFAULT_MAX_CROSS_REPO_DIFF_CHARS,
  DEFAULT_MAX_DIFF_CHARS,
  DEFAULT_MAX_FAILURE_OUTPUT_CHARS,
  formatApproachAndConstraints,
  SYSTEM_PROMPTS,
  truncatePromptContext,
} from "../src/prompts.ts";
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

    expect(prompt).toContain(
      "Decompose the following specification into a valid `TasksFile` JSON object.",
    );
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
    expect(prompt).toContain("Assign each task");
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
    expect(prompt).toContain('Assign each task to a repository by setting its `"repo"` field');
    expect(prompt).toContain('"repo": "api"');
    expect(prompt).toContain('"repos":');
    expect(prompt).toContain("relative to that repository");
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
    expect(prompt).toContain(
      "### Upstream Task: t1 (repo: `api`, commit: `abcdef1`) — Add API endpoint",
    );
    expect(prompt).toContain(
      "```diff\ndiff --git a/src/api.ts b/src/api.ts\n+export const version = 2;\n```",
    );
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
      "diff --git a/README.md b/README.md\n" + "\n" + " ```ts\n" + "+const value = 1;\n" + " ```\n";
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
    const secondIndex = prompt.indexOf(
      "### Upstream Task: t2 (repo: `shared`, commit: `2222222`) — Update shared types",
    );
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

  test("retry attempt > 1 without prior issues uses full-review mode", () => {
    for (const previousReviewIssues of [undefined, []]) {
      const prompt = buildReviewerPrompt({ ...baseOptions, attempt: 2, previousReviewIssues });
      expect(prompt).toContain("## Review Mode: Full Review");
      expect(prompt).toContain("## Git Diff");
      expect(prompt).not.toContain("Attempt 1");
      expect(prompt).not.toContain("Retry Review Scope");
      expect(prompt).not.toContain("This is retry attempt");
      expect(prompt).not.toContain("Previously reported issues");
    }
  });

  test("truncates large diffs and includes omitted bytes/lines, base ref, and full diff path", () => {
    const bigDiff = Array.from(
      { length: 2_500 },
      (_, i) => `+export const line_${i} = "${"x".repeat(40)}";`,
    ).join("\n");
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

describe("reviewer system prompt", () => {
  const system = SYSTEM_PROMPTS.reviewer;

  test("defines the blocking and non-blocking severity bar", () => {
    const [blocking, nonBlocking] = system.split("## Non-Blocking");
    for (const term of [
      "## Blocking Criteria",
      "Real bugs",
      "logic errors",
      "`acceptance_criteria`",
      "Realistic data loss",
      "unsafe destructive operations",
      "security",
      "Missing or ineffective tests",
      "Major unnecessary complexity",
      "`Approach & Constraints`",
    ]) {
      expect(blocking).toContain(term);
    }
    for (const term of [
      "Style, formatting, naming preferences, import order",
      "minor refactoring",
      "non-goals",
      "Speculative future-proofing",
      "Adversarial, exotic, or second-order edge cases",
      "Exotic Git topologies or configs",
      "Unusual OS/filesystem anomalies",
      "Narrow sub-second TOCTOU race windows",
      "Artificial naming collisions",
    ]) {
      expect(nonBlocking).toContain(term);
    }
  });

  test("covers passed gates, review modes, and anti-rabbit-hole guidance", () => {
    expect(system).toContain("(typecheck, lint, formatting, build, and tests) have already passed");
    expect(system).toContain("do not re-run them or flag anything a linter/formatter owns");
    expect(system).toContain("Attempt 1 (Full Review)");
    expect(system).toContain("Attempt 2+ (Delta Verification & Anti-Rabbit-Hole Rule)");
    expect(system).toContain("Do NOT re-audit untouched code");
    expect(system).toContain("do NOT invent new second-order edge cases");
    expect(system).toContain(
      "Read only the surrounding files needed to verify correctness and integration",
    );
  });
});

describe("buildReviewerPrompt review modes", () => {
  const fullDiffPath = "/tmp/run/prompts/t1.reviewer.2.diff";
  const deltaOptions = {
    ...baseOptions,
    spec: "Overall run spec.",
    attempt: 2,
    previousReviewIssues: ["Missing test coverage", "Broken error handling"],
    deltaDiff: "diff --git a/src/fix.ts b/src/fix.ts\n+const fixed = true;",
    passedGates: ["bun test", "bun run typecheck"],
    fullDiffPath,
  };

  test("attempt 1 includes spec, criteria, gates, full diff, and mode instructions", () => {
    const prompt = buildReviewerPrompt({
      ...baseOptions,
      attempt: 1,
      spec: "Overall run spec.",
      passedGates: ["bun test", "bun run typecheck"],
    });

    expect(prompt).toContain("## Review Mode: Attempt 1 (Full Review)");
    expect(prompt).toContain(
      "Review the full diff against the task spec and `acceptance_criteria`",
    );
    expect(prompt).toContain("## Task Instructions\n\nImplement the example behavior.");
    expect(prompt).toContain("## Acceptance Criteria\n\n- It works");
    expect(prompt).toContain("## Overall Specification (Context Only)\n\nOverall run spec.");
    expect(prompt).toContain("## Verification Gates Passed");
    expect(prompt).toContain("must not be re-run unless investigating a concrete defect");
    expect(prompt).toContain("- `bun test`\n- `bun run typecheck`");
    expect(prompt).toContain(baseOptions.diff);
    expect(prompt).not.toContain("Retry Review Scope");
    expect(prompt).not.toContain("This is retry attempt");
    expect(prompt).toEndWith(
      'Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.',
    );
  });

  test("renders an empty gate list and omits the section when undefined", () => {
    const empty = buildReviewerPrompt({ ...baseOptions, passedGates: [] });
    expect(empty).toContain(
      "Deterministic verification gates completed with no failures (no path-scoped gate commands matched the changed files).",
    );
    expect(normalPrompt).not.toContain("## Verification Gates Passed");
  });

  test("attempt 2+ includes prior issues and delta diff without inlining the full diff", () => {
    const prompt = buildReviewerPrompt(deltaOptions);

    expect(prompt).toContain("## Retry Review Scope (Attempt 2 — Delta Verification)");
    expect(prompt).toContain("Do not re-audit untouched code");
    expect(prompt).toContain("- Missing test coverage\n- Broken error handling");
    expect(prompt).toContain("## Acceptance Criteria\n\n- It works");
    expect(prompt).toContain("- `bun test`");
    expect(prompt).toContain("## Incremental Delta Diff");
    expect(prompt).toContain("+const fixed = true;");
    expect(prompt).toContain("## Full Diff Reference");
    expect(prompt).toContain(`\`${fullDiffPath}\``);
    expect(prompt).not.toContain("## Git Diff");
    expect(prompt).not.toContain("+const ok = true;");
    expect(prompt).not.toContain("Overall run spec.");
    expect(prompt).toEndWith(
      'Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.',
    );
  });

  test("attempt 2+ with an empty delta does not fall back to the full diff", () => {
    const prompt = buildReviewerPrompt({ ...deltaOptions, deltaDiff: "" });

    expect(prompt).toContain("(no changes since previous review)");
    expect(prompt).not.toContain("## Git Diff");
    expect(prompt).not.toContain("+const ok = true;");
  });

  test("attempt 2+ without a delta falls back to the full diff with a note", () => {
    const prompt = buildReviewerPrompt({
      ...deltaOptions,
      deltaDiff: undefined,
      deltaFallbackReason: "previous reviewed ref abc123 is unreachable",
    });

    expect(prompt).toContain("previous reviewed ref abc123 is unreachable");
    expect(prompt).toContain("provided below as a fallback");
    expect(prompt).toContain("scoped strictly to verifying the prior issues and regressions");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("+const ok = true;");
    expect(prompt).toContain("- Missing test coverage");
    expect(prompt).not.toContain("## Incremental Delta Diff");
  });

  test("truncates oversized delta diffs with ref and path hints", () => {
    const bigDelta = Array.from(
      { length: 2_500 },
      (_, i) => `+const v${i} = "${"x".repeat(40)}";`,
    ).join("\n");
    expect(bigDelta.length).toBeGreaterThan(DEFAULT_MAX_DIFF_CHARS);

    for (const maxDiffChars of [undefined, 1_000]) {
      const prompt = buildReviewerPrompt({
        ...deltaOptions,
        deltaDiff: bigDelta,
        previousReviewRef: "486dcfd8701e97d2c65618d9671c372f91fa6ebc",
        deltaDiffPath: "/tmp/run/prompts/t1.reviewer.2.delta.diff",
        maxDiffChars,
      });

      expect(prompt.length).toBeLessThan((maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS) + 2_000);
      expect(prompt).toMatch(/truncated: omitted \d+ bytes \/ \d+ lines of delta diff/);
      expect(prompt).toContain("ref: `486dcfd8701e`");
      expect(prompt).toContain("full delta diff: `/tmp/run/prompts/t1.reviewer.2.delta.diff`");
    }
  });

  test("keeps the omission notice and recovery hints intact when maxDiffChars is too small", () => {
    const delta = Array.from({ length: 200 }, (_, i) => `+line ${i}`).join("\n");
    const deltaDiffPath = "/tmp/run/prompts/t1.reviewer.2.delta.diff";
    const prompt = buildReviewerPrompt({
      task: {
        id: "t1",
        title: "Small cap",
        depends_on: [],
        files: [],
        instructions: "Do it.",
        acceptance_criteria: [],
      },
      diff: "full",
      attempt: 2,
      previousReviewIssues: ["bug"],
      deltaDiff: delta,
      previousReviewRef: "0123456789abcdef",
      deltaDiffPath,
      maxDiffChars: 100,
    });

    const omitted = delta.slice(100);
    expect(prompt).toContain(`\`\`\`diff\n${delta.slice(0, 100)}\n\`\`\``);
    expect(prompt).not.toContain(delta.slice(0, 101));
    expect(prompt).toContain(
      `...[truncated: omitted ${omitted.length} bytes / ${omitted.replace(/^\n/, "").split("\n").length} lines of delta diff (ref: \`0123456789ab\`, full delta diff: \`${deltaDiffPath}\`)]`,
    );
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
    const bigDiff = Array.from(
      { length: 2_000 },
      (_, i) => `+const d${i} = "${"d".repeat(30)}";`,
    ).join("\n");
    const bigFailure = Array.from(
      { length: 1_000 },
      (_, i) => `FAIL test ${i}: ${"e".repeat(30)}`,
    ).join("\n");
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
    expect(prompt).toContain(
      "lines of git diff (ref: `55f8bbd`, full git diff: `/tmp/run/prompts/t3.investigator.1.diff`)",
    );
    expect(prompt).toContain(
      "lines of failure output (full failure output: `/tmp/run/logs/t3.builder.2.jsonl`)",
    );
  });

  test("buildBuilderPrompt caps previousError with truncation marker and previousLogPath", () => {
    const bigError = Array.from({ length: 1_000 }, (_, i) => `ERR ${i}: ${"z".repeat(30)}`).join(
      "\n",
    );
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

describe("approach and constraints", () => {
  const constrainedTask: Task = {
    ...task,
    approach_and_constraints: ["Reuse parseWidget", "Do not build a replay engine"],
  };
  const section =
    "### Approach & Constraints\n\n- Reuse parseWidget\n- Do not build a replay engine";
  const aboveCriteria = `${section}\n\n## Acceptance Criteria\n\n- It works`;
  const exoticRule =
    "Never reject over exotic Git/OS edge cases (e.g., `diff.ignoreSubmodules=all`, symlinks to FIFOs, root-owned container files, or narrow TOCTOU races) unless the task spec explicitly requires them.";

  test("formatApproachAndConstraints renders trimmed bullets and drops blank items", () => {
    expect(
      formatApproachAndConstraints(["  Reuse parseWidget ", "  ", "Do not build a replay engine"]),
    ).toBe(section);
  });

  test("formatApproachAndConstraints returns an empty string without usable items", () => {
    for (const items of [undefined, [], ["", "  \n\t "]]) {
      expect(formatApproachAndConstraints(items)).toBe("");
    }
  });

  test("planner prompt examples are valid JSON containing the field", () => {
    const options = {
      runId: "run-1",
      baseBranch: "main",
      featureBranch: "feat/run-1",
      spec: "Spec",
    };
    const repos: ReposMap = {
      api: { path: "/tmp/repos/api", base_branch: "main", feature_branch: "feat/run-1" },
    };

    for (const prompt of [buildPlannerPrompt(options), buildPlannerPrompt({ ...options, repos })]) {
      const example = JSON.parse(prompt.match(/```json\n([\s\S]*?)\n```/)![1]!);
      expect(example.tasks[0].approach_and_constraints).toEqual(["..."]);
      expect(prompt).toContain(
        '"approach_and_constraints": ["..."],\n      "acceptance_criteria": ["..."]',
      );
    }
  });

  test("system prompts describe how each role handles the field", () => {
    for (const term of [
      "senior software architect",
      "`approach_and_constraints`",
      "3–5 concise bullets",
      "max 6 items",
      "max 800 characters",
      "Reuse",
      "Simplest mechanism",
      "what NOT to build",
      "~150–300 LOC excluding tests",
      "Guardrails / non-goals",
    ]) {
      expect(SYSTEM_PROMPTS.planner).toContain(term);
    }
    expect(SYSTEM_PROMPTS.builder).toContain("Treat `Approach & Constraints` as binding");

    const [blocking] = SYSTEM_PROMPTS.reviewer.split("## Non-Blocking");
    expect(SYSTEM_PROMPTS.reviewer).toContain("code reviewer");
    expect(blocking).toContain("Major unnecessary complexity");
    expect(blocking).toContain("`Approach & Constraints`");
    expect(blocking).toContain("Never reject purely for minor LOC budget overruns");
    expect(SYSTEM_PROMPTS.reviewer).toContain(exoticRule);
  });

  test("builder injects the section above the criteria on first and retry attempts", () => {
    for (const attempt of [1, 2]) {
      const prompt = buildBuilderPrompt({ task: constrainedTask, spec: "Spec", attempt });
      expect(prompt).toContain(aboveCriteria);
    }
  });

  test("reviewer injects the section above the criteria in every review mode", () => {
    const first = buildReviewerPrompt({ ...baseOptions, task: constrainedTask });
    expect(first).toContain(aboveCriteria);
    expect(first).toContain("major unnecessary complexity violating `Approach & Constraints`");
    expect(first).not.toContain(exoticRule);

    for (const deltaDiff of ["+const fixed = true;", undefined]) {
      const retry = buildReviewerPrompt({
        ...baseOptions,
        task: constrainedTask,
        attempt: 2,
        previousReviewIssues: ["Broken error handling"],
        deltaDiff,
        deltaFallbackReason: deltaDiff === undefined ? "ref is unreachable" : undefined,
      });
      expect(retry).toContain(aboveCriteria);
      expect(retry).toContain(exoticRule);
    }
  });

  test("builder and reviewer omit the section when absent or empty", () => {
    for (const items of [undefined, [], ["   "]]) {
      const plain: Task = { ...task, approach_and_constraints: items };
      for (const attempt of [1, 2]) {
        expect(buildBuilderPrompt({ task: plain, spec: "Spec", attempt })).not.toContain(
          "### Approach & Constraints",
        );
        expect(
          buildReviewerPrompt({
            ...baseOptions,
            task: plain,
            attempt,
            previousReviewIssues: ["Broken error handling"],
          }),
        ).not.toContain("### Approach & Constraints");
      }
    }
  });
});

describe("E2E healing prompts", () => {
  const plan: E2ePlanContext = {
    spec: "Ship the checkout flow.",
    legacyGoal: "Original goal: sell widgets.",
    targetRepoAlias: "web",
    repos: {
      api: { path: "/tmp/repos/api", base_branch: "main", feature_branch: "feat/api-run" },
      web: { path: "/tmp/repos/web", base_branch: "develop", feature_branch: "feat/web-run" },
    },
    tasks: [
      {
        task: {
          id: "t1",
          title: "Add orders endpoint",
          repo: "api",
          depends_on: [],
          files: ["src/orders.ts"],
          instructions: "Expose POST /orders.",
          approach_and_constraints: ["Reuse the router"],
          acceptance_criteria: ["POST /orders returns 201"],
        },
        commitSha: "aaaa1111bbbb2222",
      },
      {
        task: {
          id: "t2",
          title: "Add checkout page",
          repo: "web",
          depends_on: ["t1"],
          files: ["src/checkout.tsx"],
          instructions: "Render the checkout form.",
          approach_and_constraints: ["Reuse the form kit"],
          acceptance_criteria: ["Submitting shows a receipt"],
        },
        commitSha: "cccc3333dddd4444",
      },
    ],
    targetRepoDiff: { repoAlias: "web", diff: "+web feature line" },
    otherRepoDiffs: [{ repoAlias: "api", diff: "+api feature line" }],
  };
  const reviewerOptions = {
    plan,
    fixDiff: "+the e2e fix line",
    baselineFailure: "baseline: receipt missing",
    passedGates: ["bun run e2e"],
  };
  const investigatorOptions = {
    plan,
    fixDiff: "+the e2e fix line",
    baselineFailure: "baseline: receipt missing",
    latestFailure: "latest: button not found",
  };
  const builderOptions = { plan, attempt: 1, baselineFailure: "baseline: receipt missing" };

  /** Returns the body of a `## heading` section up to the next `## ` heading. */
  const sectionBody = (prompt: string, heading: string) => {
    const start = prompt.indexOf(`## ${heading}\n`);
    expect(start).toBeGreaterThan(-1);
    const end = prompt.indexOf("\n## ", start + 3);
    return prompt.slice(start, end === -1 ? undefined : end);
  };
  const hasLoneSurrogate = (text: string) => /\p{Surrogate}/u.test(text);

  test("all roles render the spec, goal, repo targets, and every task", () => {
    const prompts = [
      buildE2eBuilderPrompt(builderOptions),
      buildE2eInvestigatorPrompt(investigatorOptions),
      buildE2eReviewerPrompt(reviewerOptions),
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("## Original Specification (spec.md)\n\nShip the checkout flow.");
      expect(prompt).toContain("Original goal: sell widgets.");
      expect(prompt).toContain("- `api`: base_branch=`main`, feature_branch=`feat/api-run`");
      expect(prompt).toContain(
        "- `web` (target): base_branch=`develop`, feature_branch=`feat/web-run`",
      );
      expect(prompt).toContain(
        "## Planned Task: t1 — Add orders endpoint\n\n- repo: `api`\n- depends_on: (none)\n- files: `src/orders.ts`\n- commit_sha: `aaaa1111bbbb2222`\n\n### Instructions\n\nExpose POST /orders.\n\n### Approach & Constraints\n\n- Reuse the router\n\n### Acceptance Criteria\n\n- POST /orders returns 201",
      );
      expect(prompt).toContain(
        "## Planned Task: t2 — Add checkout page\n\n- repo: `web`\n- depends_on: t1\n- files: `src/checkout.tsx`\n- commit_sha: `cccc3333dddd4444`\n\n### Instructions\n\nRender the checkout form.\n\n### Approach & Constraints\n\n- Reuse the form kit\n\n### Acceptance Criteria\n\n- Submitting shows a receipt",
      );
      expect(prompt).toContain("## Feature Diff (Context): `web` (`develop..feat/web-run`)");
      expect(prompt).toContain("+web feature line");
      expect(prompt).toContain("## Feature Diff (Context): `api` (`main..feat/api-run`)");
      expect(prompt).toContain("+api feature line");
    }
  });

  test("omits the legacy goal and unknown commit SHAs", () => {
    const prompt = buildE2eBuilderPrompt({
      ...builderOptions,
      plan: {
        ...plan,
        legacyGoal: undefined,
        tasks: plan.tasks.map(({ task: planned }) => ({ task: planned, commitSha: null })),
      },
    });

    expect(prompt).not.toContain("## Original Goal");
    expect(prompt).not.toContain("commit_sha:");
  });

  test("builder separates baseline, latest failure, review issues, and steering", () => {
    const prompt = buildE2eBuilderPrompt({
      ...builderOptions,
      attempt: 3,
      latestFailure: "latest: button not found",
      reviewIssues: ["Handle empty cart"],
      investigatorGuidance: { rootCause: "Wrong route", guidance: "Use /orders" },
    });

    expect(prompt).toContain("(Attempt 3)");
    expect(prompt).toContain("strictly in the `web` repository");
    expect(prompt).toContain("Do not weaken");
    const baseline = sectionBody(prompt, "Baseline E2E Failure");
    expect(baseline).toContain("baseline: receipt missing");
    expect(baseline).not.toContain("latest: button not found");
    const latest = sectionBody(prompt, "Latest Attempt Failure");
    expect(latest).toContain("latest: button not found");
    expect(latest).not.toContain("baseline: receipt missing");
    expect(sectionBody(prompt, "Code Review Issues to Address")).toContain("- Handle empty cart");
    expect(sectionBody(prompt, "Investigator Steering Guidance")).toContain("Use /orders");

    const first = buildE2eBuilderPrompt(builderOptions);
    expect(first).not.toContain("## Latest Attempt Failure");
    expect(first).not.toContain("## Code Review Issues");
    expect(first).not.toContain("## Investigator Steering Guidance");
  });

  test("investigator is read-only over the fix diff and asks for its JSON schema", () => {
    const prompt = buildE2eInvestigatorPrompt(investigatorOptions);

    expect(prompt).toContain("read-only");
    expect(sectionBody(prompt, "Current Fix Diff")).toContain("+the e2e fix line");
    expect(sectionBody(prompt, "Baseline E2E Failure")).toContain("baseline: receipt missing");
    expect(sectionBody(prompt, "Latest Attempt Failure")).toContain("latest: button not found");
    expect(prompt).toEndWith(
      'Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`.',
    );
  });

  test("reviewer reviews the full fix diff with passed gates on attempt 1", () => {
    const prompt = buildE2eReviewerPrompt({
      ...reviewerOptions,
      attempt: 1,
      previousReviewIssues: ["stale issue"],
      deltaDiff: "+delta line",
    });

    expect(prompt).toContain("ONLY the fix diff");
    expect(sectionBody(prompt, "Fix Diff")).toContain("+the e2e fix line");
    expect(sectionBody(prompt, "Verification Gates Passed")).toContain("- `bun run e2e`");
    expect(prompt).not.toContain("stale issue");
    expect(prompt).not.toContain("+delta line");
    expect(prompt).toEndWith(
      'Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.',
    );
  });

  test("reviewer retry uses the delta diff, or falls back to the fix diff with a notice", () => {
    const retry = {
      ...reviewerOptions,
      attempt: 2,
      previousReviewIssues: ["Handle empty cart"],
      fullFixDiffPath: "/tmp/run/prompts/e2e.fix.diff",
    };
    const delta = buildE2eReviewerPrompt({ ...retry, deltaDiff: "+delta line" });
    expect(delta).toContain("- Handle empty cart");
    expect(sectionBody(delta, "Incremental Delta Diff")).toContain("+delta line");
    expect(delta).toContain("saved at `/tmp/run/prompts/e2e.fix.diff`");
    expect(delta).not.toContain("+the e2e fix line");

    const fallback = buildE2eReviewerPrompt({ ...retry, deltaFallbackReason: "snapshot failed" });
    expect(sectionBody(fallback, "Delta Diff Unavailable")).toContain("snapshot failed");
    expect(sectionBody(fallback, "Fix Diff")).toContain("+the e2e fix line");
    expect(fallback).toContain("- Handle empty cart");
    expect(fallback).not.toContain("## Incremental Delta Diff");
  });

  test("truncates large Unicode diffs and outputs safely with artifact paths", () => {
    // Odd and even offsets guarantee that one of the two cuts would land mid-pair.
    for (const pad of ["", "x"]) {
      const prompt = buildE2eInvestigatorPrompt({
        ...investigatorOptions,
        plan: {
          ...plan,
          targetRepoDiff: {
            repoAlias: "web",
            diff: `${pad}${"🎯".repeat(20_000)}`,
            baseRef: "0123456789abcdef",
            fullDiffPath: "/tmp/run/prompts/web.diff",
          },
        },
        fixDiff: `${pad}${"🔧".repeat(20_000)}`,
        fullFixDiffPath: "/tmp/run/prompts/fix.diff",
        baselineFailure: `${pad}${"💥".repeat(8_000)}`,
        baselineLogPath: "/tmp/run/logs/baseline.log",
        latestFailure: `${pad}${"🔥".repeat(8_000)}`,
        latestFailureLogPath: "/tmp/run/logs/latest.log",
      });

      expect(hasLoneSurrogate(prompt)).toBe(false);
      expect(prompt).toContain(
        "lines of web feature diff (ref: `0123456789ab`, full web feature diff: `/tmp/run/prompts/web.diff`)",
      );
      expect(prompt).toContain("full fix diff: `/tmp/run/prompts/fix.diff`");
      expect(prompt).toContain("full baseline e2e failure: `/tmp/run/logs/baseline.log`");
      expect(prompt).toContain("full latest attempt failure: `/tmp/run/logs/latest.log`");
      for (const emoji of ["🎯", "🔧"]) {
        const kept = prompt.split(emoji).length - 1;
        expect(kept).toBeGreaterThan(15_000);
        expect(kept * emoji.length).toBeLessThanOrEqual(DEFAULT_MAX_DIFF_CHARS);
      }
      for (const emoji of ["💥", "🔥"]) {
        const kept = prompt.split(emoji).length - 1;
        expect(kept).toBeGreaterThan(5_000);
        expect(kept * emoji.length).toBeLessThanOrEqual(DEFAULT_MAX_FAILURE_OUTPUT_CHARS);
      }
    }
  });

  test("keeps surrogate pairs intact when the cap is smaller than the notice", () => {
    for (const maxChars of [10, 11]) {
      expect(hasLoneSurrogate(truncatePromptContext("🎯".repeat(100), maxChars).text)).toBe(false);
      const prompt = buildE2eReviewerPrompt({
        ...reviewerOptions,
        fixDiff: "🎯".repeat(100),
        maxDiffChars: maxChars,
      });
      expect(hasLoneSurrogate(prompt)).toBe(false);
    }
  });

  test("shares the 24k budget sequentially across other repo diffs", () => {
    const other = (repoAlias: string, char: string, length: number) => ({
      repoAlias,
      diff: char.repeat(length),
      fullDiffPath: `/tmp/run/prompts/${repoAlias}.diff`,
    });
    const prompt = buildE2eBuilderPrompt({
      ...builderOptions,
      plan: {
        ...plan,
        targetRepoDiff: other("web", "§", 30_000),
        otherRepoDiffs: [
          other("api", "¤", 14_000),
          other("docs", "¶", 20_000),
          other("ops", "µ", 500),
        ],
      },
    });
    const count = (char: string) => prompt.split(char).length - 1;

    expect(count("§")).toBe(30_000);
    expect(count("¤")).toBe(14_000);
    expect(count("¶")).toBeGreaterThan(9_000);
    expect(count("¤") + count("¶")).toBeLessThanOrEqual(DEFAULT_MAX_CROSS_REPO_DIFF_CHARS);
    expect(count("µ")).toBe(0);
    expect(prompt).toContain("full docs feature diff: `/tmp/run/prompts/docs.diff`");
    expect(prompt).toContain(
      "...[truncated: omitted 1000 bytes / 1 lines of ops feature diff (full ops feature diff: `/tmp/run/prompts/ops.diff`)]",
    );
  });
});
