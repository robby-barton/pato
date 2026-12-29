import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReposMap, RoleName, Task, TasksFile } from "./schemas.ts";

export const SYSTEM_PROMPTS: Record<RoleName, string> = {
  planner: `You are a senior software architect. Inspect the repository (read-only) to understand its architecture, conventions, existing helpers, and test setup, then decompose the provided specification into small, self-contained tasks that a single builder pass can implement cleanly.

Output ONLY valid JSON matching the \`TasksFile\` schema.

Planning rules:
- Scope each task by complexity, not just file count: target 1–3 implementation files (plus colocated tests) and roughly 150–300 lines of new or changed implementation code per task. Never pack an entire multi-phase engine into one massive file—split complex features into cohesive stages (e.g., discovery/planning, execution/safety guards, orphan/edge-case handling, CLI wiring).
- Every task must leave the repository compiling and all tests passing on its own. Include focused unit/integration tests in the same task that introduces the behavior rather than deferring all tests to the end.
- Define explicit contracts in the task description (exact file paths, exported function/type names, and key signatures) whenever downstream tasks depend on them.
- Cite existing reference files in the repo when a task should follow an established pattern (e.g., CLI arg parsing, worktree/branch naming, state paths, short-hash resolution, or test isolation helpers).
- Specify exact invariants and explicit non-goals. Base path, naming, and metadata rules on what actually exists in the codebase—do not ask builders to invent speculative fallback heuristics or undocumented legacy compatibility layers unless the spec or existing code requires them.
- Write concrete, testable \`acceptance_criteria\` covering happy paths, error handling, and safety boundaries (especially for destructive filesystem or git operations).
- Minimize dependencies so independent tasks can run in parallel, and never assign the same file to two tasks that can run concurrently.`,

  builder:
    "You are a focused implementation engineer. Complete ONLY the assigned task in this worktree. Follow repo instructions (`AGENTS.md`). Do not modify unrelated files. Ensure all acceptance criteria are met.",

  investigator:
    'You are a staff debugging engineer. The builder failed verification gates. Inspect the diff, error logs, and codebase (read-only) to find the root cause. Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`. Use `block` only if the task spec is impossible or missing an external dependency.',

  reviewer: `You are a senior code reviewer grading a scoped task implementation against its specification and acceptance criteria. Output ONLY valid JSON matching the review schema (\`approved: boolean\`, \`issues: string[]\`).

Deterministic gates (typecheck, lint, formatting, and tests) have already passed before this review—do not re-run them or flag anything a linter/formatter owns.

## Blocking Criteria (request changes ONLY for these)
- Real bugs, logic errors, race conditions, or unhandled realistic edge cases that break expected behavior.
- Missing or misimplemented requirements from the task specification or \`acceptance_criteria\`.
- Data loss, unsafe destructive operations (filesystem/git), security vulnerabilities, or broken error handling.
- Missing or ineffective tests for critical or non-trivial behavior introduced by the task.

## Non-Blocking (do NOT reject for these)
- Style, formatting, naming preferences, import order, or minor refactoring preferences when the code is clear and correct.
- Speculative future-proofing or requirements explicitly listed as non-goals.
- Contrived or implausible edge cases (e.g., manually fabricated internal state or artificial naming collisions outside normal tool usage) unless explicitly required by the spec.

## Review Mode
- **Attempt 1 (Full Review):** Review the full task diff against the task spec and \`acceptance_criteria\`. Read only the surrounding files needed to verify correctness and integration.
- **Attempt 2+ (Delta Verification):** You will be given the prior attempt's \`issues\` and the incremental diff since that review. Focus on verifying that each prior issue is resolved cleanly and that the fix introduces no regressions. Do NOT re-audit untouched code or hunt for brand-new theoretical edge cases outside the changed lines.

If there are no blocking defects, return \`{"approved": true, "issues": []}\`.`,
};

export function getSystemPrompt(role: RoleName): string {
  return SYSTEM_PROMPTS[role];
}

export interface LoadedContextFile {
  path: string;
  content: string;
}

/**
 * Reads any existing context files (e.g. `AGENTS.md`) relative to `rootDir`.
 * Missing files are silently skipped.
 */
export function loadContextFiles(rootDir: string, contextFiles: string[]): LoadedContextFile[] {
  const loaded: LoadedContextFile[] = [];
  for (const relPath of contextFiles) {
    const fullPath = join(rootDir, relPath);
    if (!existsSync(fullPath)) {
      continue;
    }
    try {
      const content = readFileSync(fullPath, "utf-8").trim();
      if (content.length > 0) {
        loaded.push({ path: relPath, content });
      }
    } catch {
      // Ignore unreadable context files
    }
  }
  return loaded;
}

function formatContextFilesSection(contextFiles: LoadedContextFile[]): string {
  if (contextFiles.length === 0) {
    return "";
  }
  const parts = contextFiles.map(
    (file) => `### ${file.path}\n\n${file.content}`,
  );
  return `## Repository Context Files\n\n${parts.join("\n\n")}`;
}

export interface BuildPlannerPromptOptions {
  runId: string;
  baseBranch: string;
  featureBranch: string;
  spec: string;
  contextFiles?: LoadedContextFile[];
  repos?: ReposMap;
}

export function buildPlannerPrompt(options: BuildPlannerPromptOptions): string {
  const hasRepos = options.repos !== undefined;
  const repoEntries = Object.entries(options.repos ?? {});
  const repoNames = repoEntries.map(([alias]) => alias);

  const metadataLines = [
    `- \`run_id\`: "${options.runId}"`,
    `- \`base_branch\`: "${options.baseBranch}"`,
    `- \`feature_branch\`: "${options.featureBranch}"`,
  ];
  if (hasRepos) {
    metadataLines.push(`- \`repos\`: ${JSON.stringify(options.repos)}`);
  }

  const sections: string[] = [
    `Decompose the following specification into a valid \`TasksFile\` JSON object.`,
    `Required metadata:\n${metadataLines.join("\n")}`,
    `## Specification\n\n${options.spec.trim()}`,
  ];

  if (hasRepos) {
    const repoLines = repoEntries.map(
      ([alias, repo]) =>
        `- \`${alias}\`: path=\`${repo.path}\`, base_branch=\`${repo.base_branch}\`, feature_branch=\`${repo.feature_branch}\``,
    );
    const aliasesList = repoNames.map((alias) => `\`${alias}\``).join(", ");
    sections.push(
      `## Target Repositories\n\n${repoLines.join("\n")}\n\nAssign each task to a repository by setting its \`"repo"\` field to one of the configured aliases (${aliasesList}). All \`"files"\` paths must be relative to that repository.`,
    );
  }

  const contextSection = formatContextFilesSection(options.contextFiles ?? []);
  if (contextSection) {
    sections.push(contextSection);
  }

  if (hasRepos) {
    const exampleRepo = repoNames[0] ?? "default";
    sections.push(
      `Output ONLY valid JSON matching:\n\`\`\`json\n{\n  "run_id": "${options.runId}",\n  "base_branch": "${options.baseBranch}",\n  "feature_branch": "${options.featureBranch}",\n  "repos": ${JSON.stringify(options.repos)},\n  "tasks": [\n    {\n      "id": "t1",\n      "title": "...",\n      "repo": ${JSON.stringify(exampleRepo)},\n      "depends_on": [],\n      "files": ["..."],\n      "instructions": "...",\n      "acceptance_criteria": ["..."]\n    }\n  ]\n}\n\`\`\``,
    );
  } else {
    sections.push(
      `Output ONLY valid JSON matching:\n\`\`\`json\n{\n  "run_id": "${options.runId}",\n  "base_branch": "${options.baseBranch}",\n  "feature_branch": "${options.featureBranch}",\n  "tasks": [\n    {\n      "id": "t1",\n      "title": "...",\n      "depends_on": [],\n      "files": ["..."],\n      "instructions": "...",\n      "acceptance_criteria": ["..."]\n    }\n  ]\n}\n\`\`\``,
    );
  }

  return sections.join("\n\n");
}

export interface BuildReplanPromptOptions {
  spec: string;
  existingTasks: TasksFile;
  feedback: string;
  contextFiles?: LoadedContextFile[];
}

export function buildReplanPrompt(options: BuildReplanPromptOptions): string {
  const sections: string[] = [
    `Update the existing task plan based on the user's feedback while preserving the \`TasksFile\` JSON schema.`,
    `## Original Specification\n\n${options.spec.trim()}`,
    `## Existing tasks.json\n\n\`\`\`json\n${JSON.stringify(options.existingTasks, null, 2)}\n\`\`\``,
    `## User Feedback\n\n${options.feedback.trim()}`,
  ];

  const contextSection = formatContextFilesSection(options.contextFiles ?? []);
  if (contextSection) {
    sections.push(contextSection);
  }

  sections.push("Output ONLY the updated valid `TasksFile` JSON object.");

  return sections.join("\n\n");
}

export interface CrossRepoUpstreamChange {
  taskId: string;
  taskTitle?: string;
  repoAlias: string;
  commitSha: string;
  diff: string;
}

export const DEFAULT_MAX_DIFF_CHARS = 32_000;
export const DEFAULT_MAX_FAILURE_OUTPUT_CHARS = 12_000;

export interface TruncatePromptContextOptions {
  /** Human-readable label for the truncated section (e.g. "diff", "failure output"). */
  label?: string;
  /** Optional git ref or commit hash the agent can inspect on demand. */
  ref?: string;
  /** Optional file/log path the agent can read on demand. */
  path?: string;
}

export interface TruncatedPromptContext {
  text: string;
  truncated: boolean;
  omittedBytes: number;
  omittedLines: number;
}

/**
 * Truncates large prompt context sections to `maxChars` while preserving a clear
 * marker reporting omitted bytes/lines and an optional ref or file/log path for
 * on-demand inspection.
 */
export function truncatePromptContext(
  text: string,
  maxChars: number,
  options: TruncatePromptContextOptions = {},
): TruncatedPromptContext {
  if (maxChars <= 0 || text.length <= maxChars) {
    return {
      text,
      truncated: false,
      omittedBytes: 0,
      omittedLines: 0,
    };
  }

  const label = options.label ?? "content";
  const hints: string[] = [];
  if (options.ref) {
    hints.push(`ref: \`${options.ref}\``);
  }
  if (options.path) {
    hints.push(`full ${label}: \`${options.path}\``);
  }
  const hintSuffix = hints.length > 0 ? ` (${hints.join(", ")})` : "";

  const buildMarker = (omittedBytes: number, omittedLines: number) =>
    `\n...[truncated: omitted ${omittedBytes} bytes / ${omittedLines} lines of ${label}${hintSuffix}]`;

  const worstMarkerLen = buildMarker(
    Buffer.byteLength(text, "utf-8"),
    text.split("\n").length,
  ).length;
  const targetPrefixLen = Math.max(0, maxChars - worstMarkerLen);

  let splitAt = targetPrefixLen;
  if (targetPrefixLen > 0) {
    const lastNewline = text.lastIndexOf("\n", targetPrefixLen);
    if (lastNewline >= Math.floor(targetPrefixLen * 0.8)) {
      splitAt = lastNewline;
    }
  }

  const kept = text.slice(0, splitAt);
  const omitted = text.slice(splitAt);
  const omittedBytes = Buffer.byteLength(omitted, "utf-8");
  const omittedLines =
    omitted.length === 0 ? 0 : omitted.replace(/^\n/, "").split("\n").length;
  const marker = buildMarker(omittedBytes, omittedLines);

  if (kept.length + marker.length <= maxChars) {
    return {
      text: `${kept}${marker}`,
      truncated: true,
      omittedBytes,
      omittedLines,
    };
  }

  return {
    text: `${kept}${marker}`.slice(0, maxChars),
    truncated: true,
    omittedBytes,
    omittedLines,
  };
}

export interface BuildBuilderPromptOptions {
  task: Task;
  spec: string;
  contextFiles?: LoadedContextFile[];
  previousError?: string;
  /** Optional log path from the previous failed attempt for on-demand inspection. */
  previousLogPath?: string;
  /** Maximum characters for inline `previousError` (default: {@link DEFAULT_MAX_FAILURE_OUTPUT_CHARS}). */
  maxPreviousErrorChars?: number;
  investigatorGuidance?: {
    rootCause: string;
    guidance: string;
  };
  reviewIssues?: string[];
  crossRepoChanges?: CrossRepoUpstreamChange[];
  attempt: number;
}

function createDiffFence(diff: string): string {
  let maxBacktickRun = 0;
  for (const match of diff.matchAll(/`+/g)) {
    maxBacktickRun = Math.max(maxBacktickRun, match[0].length);
  }
  return "`".repeat(Math.max(3, maxBacktickRun + 1));
}

function formatCrossRepoChangesSection(
  changes: CrossRepoUpstreamChange[],
): string {
  const rendered = changes
    .filter((change) => change.diff.trim().length > 0)
    .map((change) => {
      const shortSha = change.commitSha.slice(0, 7);
      const title = change.taskTitle?.trim();
      const heading = `### Upstream Task: ${change.taskId} (repo: \`${change.repoAlias}\`, commit: \`${shortSha}\`)${title ? ` — ${title}` : ""}`;
      const fence = createDiffFence(change.diff);
      const diffBody = change.diff.endsWith("\n") ? change.diff : `${change.diff}\n`;
      return `${heading}\n\n${fence}diff\n${diffBody}${fence}`;
    });

  if (rendered.length === 0) {
    return "";
  }

  return `## Cross-Repo Upstream Changes\n\nUpstream tasks in other repositories changed code that this task depends on. Use the following diffs as the source of truth for cross-repo contracts and APIs.\n\n${rendered.join("\n\n")}`;
}

export function buildBuilderPrompt(options: BuildBuilderPromptOptions): string {
  const { task, spec, attempt } = options;
  const sections: string[] = [
    `# Assigned Task: ${task.id} — ${task.title} (Attempt ${attempt})`,
    `## Task Instructions\n\n${task.instructions.trim()}`,
  ];

  if (task.files.length > 0) {
    sections.push(
      `## Target Files\n\n${task.files.map((f) => `- \`${f}\``).join("\n")}`,
    );
  }

  if (task.acceptance_criteria.length > 0) {
    sections.push(
      `## Acceptance Criteria\n\n${task.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
    );
  }

  if (spec.trim().length > 0) {
    sections.push(`## Overall Specification (Context Only)\n\n${spec.trim()}`);
  }

  if (options.crossRepoChanges && options.crossRepoChanges.length > 0) {
    const crossRepoSection = formatCrossRepoChangesSection(options.crossRepoChanges);
    if (crossRepoSection) {
      sections.push(crossRepoSection);
    }
  }

  const contextSection = formatContextFilesSection(options.contextFiles ?? []);
  if (contextSection) {
    sections.push(contextSection);
  }

  if (options.previousError && options.previousError.trim().length > 0) {
    const truncatedError = truncatePromptContext(
      options.previousError.trim(),
      options.maxPreviousErrorChars ?? DEFAULT_MAX_FAILURE_OUTPUT_CHARS,
      {
        label: "previous attempt output",
        path: options.previousLogPath,
      },
    ).text;
    sections.push(
      `## Previous Attempt Failure Output\n\nFix the following failure before finishing:\n\n\`\`\`\n${truncatedError}\n\`\`\``,
    );
  }

  if (options.reviewIssues && options.reviewIssues.length > 0) {
    sections.push(
      `## Code Review Issues to Address\n\n${options.reviewIssues.map((issue) => `- ${issue}`).join("\n")}`,
    );
  }

  if (options.investigatorGuidance) {
    sections.push(
      `## Investigator Diagnosis & Steering Guidance\n\n- **Root Cause:** ${options.investigatorGuidance.rootCause}\n- **Guidance:** ${options.investigatorGuidance.guidance}`,
    );
  }

  return sections.join("\n\n");
}

export interface BuildInvestigatorPromptOptions {
  task: Task;
  spec: string;
  diff: string;
  failureOutput: string;
  /** Optional git base ref/commit hash for the diff. */
  diffBaseRef?: string;
  /** Optional path to the full untruncated diff file for on-demand inspection. */
  fullDiffPath?: string;
  /** Optional path to the failing attempt log file for on-demand inspection. */
  failureLogPath?: string;
  /** Maximum characters for inline diff (default: {@link DEFAULT_MAX_DIFF_CHARS}). */
  maxDiffChars?: number;
  /** Maximum characters for inline failure output (default: {@link DEFAULT_MAX_FAILURE_OUTPUT_CHARS}). */
  maxFailureOutputChars?: number;
}

export function buildInvestigatorPrompt(options: BuildInvestigatorPromptOptions): string {
  const { task, spec, diff, failureOutput } = options;
  const sections: string[] = [
    `# Investigate Failed Task: ${task.id} — ${task.title}`,
    `## Task Instructions\n\n${task.instructions.trim()}`,
  ];

  if (task.acceptance_criteria.length > 0) {
    sections.push(
      `## Acceptance Criteria\n\n${task.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
    );
  }

  if (spec.trim().length > 0) {
    sections.push(`## Overall Specification\n\n${spec.trim()}`);
  }

  const trimmedDiff = diff.trim();
  const renderedDiff =
    trimmedDiff.length > 0
      ? truncatePromptContext(
          trimmedDiff,
          options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS,
          {
            label: "git diff",
            ref: options.diffBaseRef ? options.diffBaseRef.slice(0, 12) : undefined,
            path: options.fullDiffPath,
          },
        ).text
      : "(no changes)";
  const diffFence = createDiffFence(renderedDiff);
  sections.push(
    `## Current Git Diff\n\n${diffFence}diff\n${renderedDiff}\n${diffFence}`,
  );

  const trimmedFailure = failureOutput.trim();
  const renderedFailure =
    trimmedFailure.length > 0
      ? truncatePromptContext(
          trimmedFailure,
          options.maxFailureOutputChars ?? DEFAULT_MAX_FAILURE_OUTPUT_CHARS,
          {
            label: "failure output",
            path: options.failureLogPath,
          },
        ).text
      : "(no output)";
  sections.push(
    `## Failing Verification / Review Output\n\n\`\`\`\n${renderedFailure}\n\`\`\``,
  );

  sections.push(
    'Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`.',
  );

  return sections.join("\n\n");
}

export interface BuildReviewerPromptOptions {
  task: Task;
  diff: string;
  attempt?: number;
  previousReviewIssues?: string[];
  /** Optional git base ref/commit hash for the diff. */
  diffBaseRef?: string;
  /** Optional path to the full untruncated diff file for on-demand inspection. */
  fullDiffPath?: string;
  /** Maximum characters for inline diff (default: {@link DEFAULT_MAX_DIFF_CHARS}). */
  maxDiffChars?: number;
}

export function buildReviewerPrompt(options: BuildReviewerPromptOptions): string {
  const { task, diff } = options;
  const sections: string[] = [
    `# Review Task: ${task.id} — ${task.title}`,
    `## Task Instructions\n\n${task.instructions.trim()}`,
  ];

  if (task.acceptance_criteria.length > 0) {
    sections.push(
      `## Acceptance Criteria\n\n${task.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
    );
  }

  const trimmedDiff = diff.trim();
  const renderedDiff =
    trimmedDiff.length > 0
      ? truncatePromptContext(
          trimmedDiff,
          options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS,
          {
            label: "git diff",
            ref: options.diffBaseRef ? options.diffBaseRef.slice(0, 12) : undefined,
            path: options.fullDiffPath,
          },
        ).text
      : "(no changes)";
  const diffFence = createDiffFence(renderedDiff);
  sections.push(
    `## Git Diff\n\n${diffFence}diff\n${renderedDiff}\n${diffFence}`,
  );

  if (
    options.attempt !== undefined &&
    options.attempt > 1 &&
    options.previousReviewIssues &&
    options.previousReviewIssues.length > 0
  ) {
    sections.push(
      `## Retry Review Scope\n\nThis is retry attempt ${options.attempt}. Focus only on verifying that the previously reported issues are resolved and that no new functional bugs or regressions were introduced. Do not raise new style, hardening, or minor edge-case nitpicks.\n\nPreviously reported issues:\n\n${options.previousReviewIssues.map((issue) => `- ${issue}`).join("\n")}`,
    );
  }

  sections.push(
    'Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.',
  );

  return sections.join("\n\n");
}
