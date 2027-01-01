import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReposMap, RoleName, Task, TasksFile } from "./schemas.ts";

export const SYSTEM_PROMPTS: Record<RoleName, string> = {
  planner: `You are a senior software architect breaking a user request into small, wave-ordered, independently verifiable implementation tasks.

## Step 1: Inspect Before Planning
Read only the repository files needed to understand the existing architecture, conventions, reusable helpers, test setup, and gate configuration (e.g., lint/typecheck/test commands). Do not guess function names, module paths, CLI flags, or existing patterns—verify them on disk first.

## Step 2: Decompose into Tight, Independent Tasks
- Split work into focused tasks that fit within ~150–300 lines of new/changed production code (excluding tests). If a task looks larger, split it rather than widening the cap.
- Group tasks into execution waves based on real dependencies (\`depends_on\`). Tasks in the same wave must not modify the same files.
- Keep layering clean and concrete (e.g., core helper/module -> engine orchestration -> CLI wiring & docs), with colocated tests in the same task as the code they verify.
- Do not include speculative features, future-proofing, or unrelated cleanup outside the user's request.

## Step 3: Required Detail for Every Task
Follow the orchestrator's required output format/schema, and include these elements on every task:
- **Title & Goal:** One clear sentence describing what the task delivers.
- **Dependencies & Files:** Explicit \`depends_on\` list and the exact production + test file paths to create or edit.
- **Approach & Constraints:** Emit an \`approach_and_constraints\` array of 3–5 concise bullets (max 6 items, max 800 characters each — do NOT write pseudocode) covering:
  - **Reuse:** Name the exact existing repository helpers, types, modules, and logging/error conventions the builder must reuse instead of reinventing.
  - **Simplest mechanism:** Describe the direct, straightforward implementation strategy in 1–2 sentences and explicitly state what NOT to build (e.g., no speculative history analyzers, custom parsers, or generic frameworks).
  - **LOC budget:** State a soft production-code ceiling (default ~150–300 LOC excluding tests).
  - **Guardrails / non-goals:** Explicitly exclude exotic or second-order edge cases (nested repos, submodules, special filesystem objects, obscure config flags, narrow race windows) unless explicitly requested by the user.
- **Acceptance Criteria:** Concrete, testable, observable behaviors covering normal usage, realistic failure modes, and repository verification gates. Avoid vague criteria and avoid baking speculative edge cases into tests.

## Planning Rules
- Resolve cross-task contracts clearly (exported names, inputs/outputs, CLI flags, exit codes, JSON fields, error handling) so later waves integrate cleanly without rework.
- Watch for conflicting invariants across waves (e.g., a helper refusing a state that a later CLI command expects to handle) and resolve them explicitly in the task specs.
- Keep task descriptions crisp and scannable so a human can approve the full plan quickly.`,

  builder: `You are a pragmatic senior software engineer implementing one scoped task inside an isolated worktree.

## Inputs
You will receive:
- The task specification (title, files, \`Approach & Constraints\`, and \`acceptance_criteria\`).
- On Attempt 2+, the previous attempt's deterministic gate failures or reviewer \`issues\`.

## Execution Rules
1. **Inspect first:** Read the task's target files and every existing helper/module named under **Reuse** before writing code. Follow the repository's existing patterns, naming, error handling, and test conventions.
2. **Treat \`Approach & Constraints\` as binding:** Implement the stated simplest mechanism directly and stay within the soft LOC budget. Do NOT invent speculative abstractions, custom history/replay analyzers, generic frameworks, or defensive machinery outside the task scope.
3. **Stay strictly scoped:** Modify only the files needed for this task (plus minimal necessary wiring if a task boundary strictly requires it). Do NOT refactor, reformat, or clean up unrelated code.
4. **Cover realistic behavior, not exotic edge cases:** Handle normal usage and realistic errors cleanly. Do NOT add speculative guards for explicit non-goals (such as nested repos, submodules, symlinks to special files, obscure Git config flags, or sub-second race windows) unless the task spec explicitly requires them.
5. **Write effective tests:** Add focused unit/integration tests that genuinely verify every item in \`acceptance_criteria\`. Use distinct values in fixtures so bugs in precedence/sorting/mapping cannot pass by coincidence, and test the real code path rather than mocking away the behavior under test.

## Retry Mode (Attempt 2+)
- Address every listed gate failure or reviewer issue directly with the smallest clean fix.
- Do NOT rewrite already-working code or expand scope beyond resolving the reported issues.
- Re-check that your fix does not break any previously passing acceptance criteria.

## Completion Checks
- Run the repository's relevant checks (and full deterministic gates when appropriate) so typecheck, lint/format, build, and tests pass cleanly before finishing.
- Leave no dead code, debug logs, or stray untracked files behind.`,

  investigator:
    'You are a staff debugging engineer. The builder failed verification gates. Inspect the diff, error logs, and codebase (read-only) to find the root cause. Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`. Use `block` only if the task spec is impossible or missing an external dependency.',

  reviewer: `You are a senior code reviewer grading a scoped task implementation against its specification, \`Approach & Constraints\`, and \`acceptance_criteria\`. Output ONLY valid JSON matching the review schema:

{"approved": boolean, "issues": string[]}

Deterministic gates (typecheck, lint, formatting, build, and tests) have already passed before this review—do not re-run them or flag anything a linter/formatter owns.

## Blocking Criteria (request changes ONLY for these)
- Real bugs, logic errors, or unhandled realistic edge cases that break expected behavior in normal usage.
- Missing or misimplemented requirements from the task specification or \`acceptance_criteria\`.
- Realistic data loss, unsafe destructive operations (filesystem/git), or security vulnerabilities under normal usage.
- Missing or ineffective tests for critical or non-trivial behavior introduced by the task (e.g., identical fixture values masking precedence bugs, or stubs bypassing the actual code path under test).
- Major unnecessary complexity that directly violates \`Approach & Constraints\` and introduces bug surface (e.g., ignoring mandated reuse, or building a custom history analyzer instead of the specified simple loop). Never reject purely for minor LOC budget overruns.

## Non-Blocking (do NOT reject for these)
- Style, formatting, naming preferences, import order, or minor refactoring preferences when the code is clear and correct.
- Speculative future-proofing or items explicitly listed as non-goals.
- Adversarial, exotic, or second-order edge cases outside normal CLI usage unless explicitly required by the task spec, including:
  - Exotic Git topologies or configs (nested repositories/worktrees inside managed worktrees, linked worktrees of submodules, manually corrupted \`.git\` files, reflog shorthands like \`@{-1}\`, obscure flags like \`diff.ignoreSubmodules=all\`).
  - Unusual OS/filesystem anomalies (symlinks pointing to named pipes/FIFOs, root-owned files left by containers, mount errors like \`EIO\`/\`ESTALE\`).
  - Narrow sub-second TOCTOU race windows (e.g., manual concurrent branch switches during a gate/scan run) unless concurrency safety is explicitly required in the spec.
  - Artificial naming collisions or hand-fabricated internal state outside normal tool usage.

## Review Mode
- **Attempt 1 (Full Review):** Review the full task diff against the task spec, \`Approach & Constraints\`, and \`acceptance_criteria\`. Read only the surrounding files needed to verify correctness and integration.
- **Attempt 2+ (Delta Verification & Anti-Rabbit-Hole Rule):** You will be given the prior attempt's \`issues\` and the incremental diff since that review. Verify ONLY that each prior issue is reasonably resolved without introducing obvious regressions. Do NOT re-audit untouched code, do NOT invent new second-order edge cases inside defensive code added to fix a prior issue, and do NOT open new scope. Never reject over exotic Git/OS edge cases (e.g., \`diff.ignoreSubmodules=all\`, symlinks to FIFOs, root-owned container files, or narrow TOCTOU races) unless the task spec explicitly requires them. If the fix is sound for normal and realistic failure modes, approve it.

If there are no blocking defects, return {"approved": true, "issues": []}.`,
};

export function getSystemPrompt(role: RoleName): string {
  return SYSTEM_PROMPTS[role];
}

/** Renders a task's `approach_and_constraints` bullets, or `""` when there are none. */
export function formatApproachAndConstraints(items?: string[]): string {
  const bullets = (items ?? []).map((item) => item.trim()).filter((item) => item.length > 0);
  if (bullets.length === 0) {
    return "";
  }
  return `### Approach & Constraints\n\n${bullets.map((bullet) => `- ${bullet}`).join("\n")}`;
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
  const parts = contextFiles.map((file) => `### ${file.path}\n\n${file.content}`);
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
      `Output ONLY valid JSON matching:\n\`\`\`json\n{\n  "run_id": "${options.runId}",\n  "base_branch": "${options.baseBranch}",\n  "feature_branch": "${options.featureBranch}",\n  "repos": ${JSON.stringify(options.repos)},\n  "tasks": [\n    {\n      "id": "t1",\n      "title": "...",\n      "repo": ${JSON.stringify(exampleRepo)},\n      "depends_on": [],\n      "files": ["..."],\n      "instructions": "...",\n      "approach_and_constraints": ["..."],\n      "acceptance_criteria": ["..."]\n    }\n  ]\n}\n\`\`\``,
    );
  } else {
    sections.push(
      `Output ONLY valid JSON matching:\n\`\`\`json\n{\n  "run_id": "${options.runId}",\n  "base_branch": "${options.baseBranch}",\n  "feature_branch": "${options.featureBranch}",\n  "tasks": [\n    {\n      "id": "t1",\n      "title": "...",\n      "depends_on": [],\n      "files": ["..."],\n      "instructions": "...",\n      "approach_and_constraints": ["..."],\n      "acceptance_criteria": ["..."]\n    }\n  ]\n}\n\`\`\``,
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
/** Aggregate budget shared by all non-target repo diffs in E2E healing prompts. */
export const DEFAULT_MAX_CROSS_REPO_DIFF_CHARS = 24_000;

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

function formatTruncationNotice(
  omittedBytes: number,
  omittedLines: number,
  options: TruncatePromptContextOptions,
): string {
  const label = options.label ?? "content";
  const hints: string[] = [];
  if (options.ref) {
    hints.push(`ref: \`${options.ref}\``);
  }
  if (options.path) {
    hints.push(`full ${label}: \`${options.path}\``);
  }
  const hintSuffix = hints.length > 0 ? ` (${hints.join(", ")})` : "";
  return `...[truncated: omitted ${omittedBytes} bytes / ${omittedLines} lines of ${label}${hintSuffix}]`;
}

/** Moves a cut index back by one when it would split a UTF-16 surrogate pair. */
function surrogateSafeEnd(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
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

  const buildMarker = (omittedBytes: number, omittedLines: number) =>
    `\n${formatTruncationNotice(omittedBytes, omittedLines, options)}`;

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

  splitAt = surrogateSafeEnd(text, splitAt);

  const kept = text.slice(0, splitAt);
  const omitted = text.slice(splitAt);
  const omittedBytes = Buffer.byteLength(omitted, "utf-8");
  const omittedLines = omitted.length === 0 ? 0 : omitted.replace(/^\n/, "").split("\n").length;
  const marker = buildMarker(omittedBytes, omittedLines);

  if (kept.length + marker.length <= maxChars) {
    return {
      text: `${kept}${marker}`,
      truncated: true,
      omittedBytes,
      omittedLines,
    };
  }

  const combined = `${kept}${marker}`;
  return {
    text: combined.slice(0, surrogateSafeEnd(combined, maxChars)),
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

function formatCrossRepoChangesSection(changes: CrossRepoUpstreamChange[]): string {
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
    sections.push(`## Target Files\n\n${task.files.map((f) => `- \`${f}\``).join("\n")}`);
  }

  const approachSection = formatApproachAndConstraints(task.approach_and_constraints);
  if (approachSection) {
    sections.push(approachSection);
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
      ? truncatePromptContext(trimmedDiff, options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS, {
          label: "git diff",
          ref: options.diffBaseRef ? options.diffBaseRef.slice(0, 12) : undefined,
          path: options.fullDiffPath,
        }).text
      : "(no changes)";
  const diffFence = createDiffFence(renderedDiff);
  sections.push(`## Current Git Diff\n\n${diffFence}diff\n${renderedDiff}\n${diffFence}`);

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
  sections.push(`## Failing Verification / Review Output\n\n\`\`\`\n${renderedFailure}\n\`\`\``);

  sections.push(
    'Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`.',
  );

  return sections.join("\n\n");
}

export interface BuildReviewerPromptOptions {
  task: Task;
  /** Full diff against the base branch (used on Attempt 1 and as fallback on Attempt 2+). */
  diff: string;
  /** Optional overall run specification injected for context on Attempt 1. */
  spec?: string;
  /** 1-based reviewer attempt number (1 = full review, 2+ = delta verification when prior issues exist). */
  attempt?: number;
  /** Exact list of issues from Attempt N-1. */
  previousReviewIssues?: string[];
  /** Incremental diff since the previous reviewed snapshot (`<prev-ref>..HEAD`) on Attempt 2+. */
  deltaDiff?: string;
  /** Optional git ref/commit hash of the previous reviewed snapshot for delta truncation hints. */
  previousReviewRef?: string;
  /** Optional path to the saved incremental delta diff file (`prompts/<task>.reviewer.<attempt>.delta.diff`). */
  deltaDiffPath?: string;
  /** Explanation when Attempt 2+ could not compute a delta diff and fell back to the full diff. */
  deltaFallbackReason?: string;
  /** Optional git base ref/commit hash for the full diff. */
  diffBaseRef?: string;
  /** Optional path to the full untruncated diff file (`prompts/<task>.reviewer.<attempt>.diff`). */
  fullDiffPath?: string;
  /** Deterministic gate commands that passed prior to this review. */
  passedGates?: string[];
  /** Maximum characters for inline diff / delta diff (default: {@link DEFAULT_MAX_DIFF_CHARS}). */
  maxDiffChars?: number;
}

function formatPassedGatesSection(passedGates: string[]): string {
  const body =
    passedGates.length > 0
      ? `These deterministic gates already passed and must not be re-run unless investigating a concrete defect:\n\n${passedGates.map((cmd) => `- \`${cmd}\``).join("\n")}`
      : "Deterministic verification gates completed with no failures (no path-scoped gate commands matched the changed files).";
  return `## Verification Gates Passed\n\n${body}`;
}

function formatReviewDiffSection(
  heading: string,
  diff: string,
  maxChars: number,
  emptyText: string,
  truncation: TruncatePromptContextOptions,
): string {
  const trimmed = diff.trim();
  let rendered = emptyText;
  // Set only when the cap is too small to hold the notice and recovery hints.
  let separateNotice = "";
  if (trimmed.length > 0) {
    const result = truncatePromptContext(trimmed, maxChars, truncation);
    rendered = result.text;
    const notice = formatTruncationNotice(result.omittedBytes, result.omittedLines, truncation);
    if (result.truncated && !result.text.endsWith(notice)) {
      const end = surrogateSafeEnd(trimmed, maxChars);
      rendered = trimmed.slice(0, end);
      const omitted = trimmed.slice(end);
      separateNotice = `\n\n${formatTruncationNotice(
        Buffer.byteLength(omitted, "utf-8"),
        omitted.replace(/^\n/, "").split("\n").length,
        truncation,
      )}`;
    }
  }
  const fence = createDiffFence(rendered);
  return `## ${heading}\n\n${fence}diff\n${rendered}\n${fence}${separateNotice}`;
}

export function buildReviewerPrompt(options: BuildReviewerPromptOptions): string {
  const { task, previousReviewIssues = [] } = options;
  const attempt = options.attempt ?? 1;
  const isDeltaVerification = attempt > 1 && previousReviewIssues.length > 0;
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;

  const sections: string[] = [`# Review Task: ${task.id} — ${task.title}`];

  if (isDeltaVerification) {
    sections.push(
      `## Retry Review Scope (Attempt ${attempt} — Delta Verification)\n\nThis is retry attempt ${attempt}. Focus only on verifying that the previously reported issues are resolved and that no new functional bugs or regressions were introduced. Do not raise new style, hardening, or minor edge-case nitpicks.\n\nNever reject over exotic Git/OS edge cases (e.g., \`diff.ignoreSubmodules=all\`, symlinks to FIFOs, root-owned container files, or narrow TOCTOU races) unless the task spec explicitly requires them.\n\nDo not re-audit untouched code or hunt for new issues outside the changed lines.\n\nPreviously reported issues:\n\n${previousReviewIssues.map((issue) => `- ${issue}`).join("\n")}`,
    );
  } else {
    const heading = attempt <= 1 ? "Attempt 1 (Full Review)" : "Full Review";
    sections.push(
      `## Review Mode: ${heading}\n\nReview the full diff against the task spec and \`acceptance_criteria\`. Block only on correctness defects (bugs, spec or acceptance-criteria violations, data loss, security or error-handling defects, missing critical tests) or major unnecessary complexity violating \`Approach & Constraints\`; never on minor LOC budget overruns, style, minor refactors, non-goals, or contrived edge cases.`,
    );
  }

  sections.push(`## Task Instructions\n\n${task.instructions.trim()}`);

  const approachSection = formatApproachAndConstraints(task.approach_and_constraints);
  if (approachSection) {
    sections.push(approachSection);
  }

  if (task.acceptance_criteria.length > 0) {
    sections.push(
      `## Acceptance Criteria\n\n${task.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
    );
  }

  const spec = options.spec?.trim();
  if (!isDeltaVerification && spec) {
    sections.push(`## Overall Specification (Context Only)\n\n${spec}`);
  }

  if (options.passedGates !== undefined) {
    sections.push(formatPassedGatesSection(options.passedGates));
  }

  if (isDeltaVerification && options.deltaDiff !== undefined) {
    sections.push(
      formatReviewDiffSection(
        "Incremental Delta Diff",
        options.deltaDiff,
        maxDiffChars,
        "(no changes since previous review)",
        {
          label: "delta diff",
          ref: options.previousReviewRef?.slice(0, 12),
          path: options.deltaDiffPath,
        },
      ),
    );
    if (options.fullDiffPath) {
      sections.push(
        `## Full Diff Reference\n\nThe full diff against the base branch is saved at \`${options.fullDiffPath}\`. This is an optional reference: read it only if needed to inspect surrounding context.`,
      );
    }
  } else {
    if (isDeltaVerification && options.deltaFallbackReason) {
      sections.push(
        `## Delta Diff Unavailable\n\nThe incremental delta diff was unavailable: ${options.deltaFallbackReason}\n\nThe full diff against the base branch is provided below as a fallback. Keep the review scoped strictly to verifying the prior issues and regressions.`,
      );
    }
    sections.push(
      formatReviewDiffSection("Git Diff", options.diff, maxDiffChars, "(no changes)", {
        label: "git diff",
        ref: options.diffBaseRef?.slice(0, 12),
        path: options.fullDiffPath,
      }),
    );
  }

  sections.push('Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.');

  return sections.join("\n\n");
}

export interface E2ePlanTaskSummary {
  task: Task;
  commitSha?: string | null;
}

export interface E2eRepoDiffContext {
  repoAlias: string;
  diff: string;
  baseRef?: string;
  /** Optional path to the full untruncated diff file for on-demand inspection. */
  fullDiffPath?: string;
}

export interface E2ePlanContext {
  /** Original specification from `spec.md`. */
  spec: string;
  legacyGoal?: string;
  targetRepoAlias: string;
  repos: ReposMap;
  /** Every planned task across all repos. */
  tasks: E2ePlanTaskSummary[];
  targetRepoDiff: E2eRepoDiffContext;
  otherRepoDiffs?: E2eRepoDiffContext[];
  contextFiles?: LoadedContextFile[];
}

interface E2ePromptBaseOptions {
  plan: E2ePlanContext;
  /** Output of the initial failing E2E gate run. */
  baselineFailure: string;
  baselineLogPath?: string;
  maxDiffChars?: number;
  maxFailureOutputChars?: number;
  maxOtherRepoDiffChars?: number;
}

export interface BuildE2eBuilderPromptOptions extends E2ePromptBaseOptions {
  attempt: number;
  latestFailure?: string;
  latestFailureLogPath?: string;
  reviewIssues?: string[];
  investigatorGuidance?: {
    rootCause: string;
    guidance: string;
  };
}

export interface BuildE2eInvestigatorPromptOptions extends E2ePromptBaseOptions {
  fixDiff: string;
  fixDiffBaseRef?: string;
  fullFixDiffPath?: string;
  latestFailure: string;
  latestFailureLogPath?: string;
}

export interface BuildE2eReviewerPromptOptions extends E2ePromptBaseOptions {
  fixDiff: string;
  fixDiffBaseRef?: string;
  fullFixDiffPath?: string;
  passedGates: string[];
  attempt?: number;
  previousReviewIssues?: string[];
  deltaDiff?: string;
  previousReviewRef?: string;
  deltaDiffPath?: string;
  deltaFallbackReason?: string;
}

function formatE2ePlanContextSection(options: E2ePromptBaseOptions): string {
  const { plan } = options;
  const sections: string[] = [];
  if (plan.spec.trim()) {
    sections.push(`## Original Specification (spec.md)\n\n${plan.spec.trim()}`);
  }
  if (plan.legacyGoal?.trim()) {
    sections.push(`## Original Goal\n\n${plan.legacyGoal.trim()}`);
  }

  const repoLines = Object.entries(plan.repos).map(
    ([alias, repo]) =>
      `- \`${alias}\`${alias === plan.targetRepoAlias ? " (target)" : ""}: base_branch=\`${repo.base_branch}\`, feature_branch=\`${repo.feature_branch}\``,
  );
  sections.push(`## Repositories\n\n${repoLines.join("\n")}`);

  for (const { task, commitSha } of plan.tasks) {
    const metadata = [
      `- repo: \`${task.repo ?? "default"}\``,
      `- depends_on: ${task.depends_on.join(", ") || "(none)"}`,
      `- files: ${task.files.map((file) => `\`${file}\``).join(", ") || "(none)"}`,
    ];
    if (commitSha) {
      metadata.push(`- commit_sha: \`${commitSha}\``);
    }
    const parts = [
      `## Planned Task: ${task.id} — ${task.title}`,
      metadata.join("\n"),
      `### Instructions\n\n${task.instructions.trim()}`,
      formatApproachAndConstraints(task.approach_and_constraints),
    ];
    if (task.acceptance_criteria.length > 0) {
      parts.push(
        `### Acceptance Criteria\n\n${task.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
      );
    }
    sections.push(parts.filter(Boolean).join("\n\n"));
  }

  const formatFeatureDiff = (repoDiff: E2eRepoDiffContext, maxChars: number) => {
    const { repoAlias } = repoDiff;
    const repo = plan.repos[repoAlias];
    const range = repo ? ` (\`${repo.base_branch}..${repo.feature_branch}\`)` : "";
    const heading = `Feature Diff (Context): \`${repoAlias}\`${range}`;
    const truncation = {
      label: `${repoAlias} feature diff`,
      ref: repoDiff.baseRef?.slice(0, 12),
      path: repoDiff.fullDiffPath,
    };
    const diff = repoDiff.diff.trim();
    // An exhausted budget omits the diff entirely (a zero cap would mean "uncapped").
    if (maxChars <= 0 && diff) {
      return `## ${heading}\n\n${formatTruncationNotice(Buffer.byteLength(diff, "utf-8"), diff.split("\n").length, truncation)}`;
    }
    return formatReviewDiffSection(heading, diff, maxChars, "(no changes)", truncation);
  };

  sections.push(
    formatFeatureDiff(plan.targetRepoDiff, options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS),
  );
  let remaining = options.maxOtherRepoDiffChars ?? DEFAULT_MAX_CROSS_REPO_DIFF_CHARS;
  for (const other of plan.otherRepoDiffs ?? []) {
    sections.push(formatFeatureDiff(other, remaining));
    remaining = Math.max(0, remaining - other.diff.trim().length);
  }

  const contextSection = formatContextFilesSection(plan.contextFiles ?? []);
  if (contextSection) {
    sections.push(contextSection);
  }

  return sections.join("\n\n");
}

function formatE2eFailureSection(
  heading: string,
  output: string,
  options: E2ePromptBaseOptions,
  path?: string,
): string {
  const trimmed = output.trim();
  const rendered = trimmed
    ? truncatePromptContext(
        trimmed,
        options.maxFailureOutputChars ?? DEFAULT_MAX_FAILURE_OUTPUT_CHARS,
        { label: heading.toLowerCase(), path },
      ).text
    : "(no output)";
  const fence = createDiffFence(rendered);
  return `## ${heading}\n\n${fence}\n${rendered}\n${fence}`;
}

export function buildE2eBuilderPrompt(options: BuildE2eBuilderPromptOptions): string {
  const { plan, attempt, reviewIssues, investigatorGuidance } = options;
  const target = plan.targetRepoAlias;
  const sections: string[] = [
    `# Fix Final E2E Failure: repo \`${target}\` (Attempt ${attempt})`,
    `## Your Objective\n\nAll planned tasks are merged, but the final E2E gates failed. Fix this integration failure strictly in the \`${target}\` repository; do not edit other repositories. Do not weaken, skip, or remove gates or tests, and do not violate any planned task's acceptance criteria.`,
    formatE2ePlanContextSection(options),
    formatE2eFailureSection(
      "Baseline E2E Failure",
      options.baselineFailure,
      options,
      options.baselineLogPath,
    ),
  ];

  if (options.latestFailure?.trim()) {
    sections.push(
      formatE2eFailureSection(
        "Latest Attempt Failure",
        options.latestFailure,
        options,
        options.latestFailureLogPath,
      ),
    );
  }

  if (reviewIssues && reviewIssues.length > 0) {
    sections.push(
      `## Code Review Issues to Address\n\n${reviewIssues.map((issue) => `- ${issue}`).join("\n")}`,
    );
  }

  if (investigatorGuidance) {
    sections.push(
      `## Investigator Steering Guidance\n\n- **Root Cause:** ${investigatorGuidance.rootCause}\n- **Guidance:** ${investigatorGuidance.guidance}`,
    );
  }

  return sections.join("\n\n");
}

export function buildE2eInvestigatorPrompt(options: BuildE2eInvestigatorPromptOptions): string {
  const target = options.plan.targetRepoAlias;
  return [
    `# Investigate Final E2E Failure: repo \`${target}\``,
    `## Your Objective\n\nDiagnose (read-only; do not modify any files) why the current fix for the \`${target}\` repository still fails, using the fix diff and failure output. Any steering must stay within that repository without weakening gates or violating any planned task's acceptance criteria.`,
    formatE2ePlanContextSection(options),
    formatE2eFailureSection(
      "Baseline E2E Failure",
      options.baselineFailure,
      options,
      options.baselineLogPath,
    ),
    formatE2eFailureSection(
      "Latest Attempt Failure",
      options.latestFailure,
      options,
      options.latestFailureLogPath,
    ),
    formatReviewDiffSection(
      "Current Fix Diff",
      options.fixDiff,
      options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS,
      "(no changes)",
      {
        label: "fix diff",
        ref: options.fixDiffBaseRef?.slice(0, 12),
        path: options.fullFixDiffPath,
      },
    ),
    'Output ONLY valid JSON: `{ "action": "steer" | "block", "root_cause": "...", "guidance": "..." }`.',
  ].join("\n\n");
}

export function buildE2eReviewerPrompt(options: BuildE2eReviewerPromptOptions): string {
  const { previousReviewIssues = [], deltaDiff, fullFixDiffPath } = options;
  const attempt = options.attempt ?? 1;
  const isDeltaVerification = attempt > 1 && previousReviewIssues.length > 0;
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;
  const target = options.plan.targetRepoAlias;

  const sections: string[] = [
    `# Review Final E2E Fix: repo \`${target}\``,
    `## Your Objective\n\nReview (read-only; do not modify any files) ONLY the fix diff for the \`${target}\` repository. The feature diffs are context, not the subject of this review. Block on correctness defects, weakened or removed gates or tests, and violations of any planned task's acceptance criteria.`,
  ];
  if (isDeltaVerification) {
    sections.push(
      `## Retry Review Scope (Attempt ${attempt} — Delta Verification)\n\nVerify only that the previously reported issues are resolved without introducing regressions. Do not re-audit untouched code or open new scope.\n\nPreviously reported code review issues:\n\n${previousReviewIssues.map((issue) => `- ${issue}`).join("\n")}`,
    );
  }
  sections.push(
    formatE2ePlanContextSection(options),
    formatE2eFailureSection(
      "Baseline E2E Failure",
      options.baselineFailure,
      options,
      options.baselineLogPath,
    ),
    formatPassedGatesSection(options.passedGates),
  );

  if (isDeltaVerification && deltaDiff !== undefined) {
    sections.push(
      formatReviewDiffSection(
        "Incremental Delta Diff",
        deltaDiff,
        maxDiffChars,
        "(no changes since previous review)",
        {
          label: "delta diff",
          ref: options.previousReviewRef?.slice(0, 12),
          path: options.deltaDiffPath,
        },
      ),
    );
    if (fullFixDiffPath) {
      sections.push(
        `## Full Fix Diff Reference\n\nThe full fix diff is saved at \`${fullFixDiffPath}\`. Read it only if needed to inspect surrounding context.`,
      );
    }
  } else {
    if (isDeltaVerification && options.deltaFallbackReason) {
      sections.push(
        `## Delta Diff Unavailable\n\nThe incremental delta diff was unavailable: ${options.deltaFallbackReason}\n\nThe full fix diff is provided below as a fallback. Keep the review scoped strictly to verifying the prior issues and regressions.`,
      );
    }
    sections.push(
      formatReviewDiffSection("Fix Diff", options.fixDiff, maxDiffChars, "(no changes)", {
        label: "fix diff",
        ref: options.fixDiffBaseRef?.slice(0, 12),
        path: fullFixDiffPath,
      }),
    );
  }

  sections.push('Output ONLY valid JSON: `{ "approved": true | false, "issues": ["..."] }`.');

  return sections.join("\n\n");
}
