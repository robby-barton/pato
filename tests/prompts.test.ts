import { describe, expect, test } from "bun:test";
import { buildPlannerPrompt, buildReviewerPrompt } from "../src/prompts.ts";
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
});
