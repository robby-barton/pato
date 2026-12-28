import { describe, expect, test } from "bun:test";
import { buildReviewerPrompt } from "../src/prompts.ts";
import type { Task } from "../src/schemas.ts";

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
