import { isAbsolute } from "node:path";
import { z } from "zod";

// ============================================================================
// Global Config Schemas (~/.config/pato/config.yaml)
// ============================================================================

export const EngineConfigSchema = z.object({
  max_concurrent_agents: z.number().int().positive(),
  max_concurrent_gates: z.number().int().positive(),
  worktree_root: z.string().min(1),
  runs_dir: z.string().min(1).optional(),
  auto_approve: z.boolean().default(false),
  auto_pr: z.boolean().default(false),
  e2e_auto_heal: z.boolean().default(true),
});

const OptionalAbsolutePathSchema = z
  .string()
  .min(1)
  .refine((p) => isAbsolute(p), { message: "repo_root must be an absolute path" })
  .optional();

export const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((p) => isAbsolute(p), { message: "path must be an absolute path" });

export const WorkspaceReposSchema = z.record(z.string().min(1), z.string().min(1));
export const WorkspacesConfigSchema = z.record(z.string().min(1), WorkspaceReposSchema);

export type WorkspaceRepos = z.infer<typeof WorkspaceReposSchema>;
export type WorkspacesConfig = z.infer<typeof WorkspacesConfigSchema>;

// Re-declare defaulted booleans without their defaults so omitted values stay undefined
// and do not clobber lower-precedence config layers.
export const PartialEngineConfigSchema = EngineConfigSchema.partial().extend({
  auto_approve: z.boolean().optional(),
  auto_pr: z.boolean().optional(),
  e2e_auto_heal: z.boolean().optional(),
});

// Repo-local config cannot override global run storage settings.
export const RepoEngineConfigSchema = PartialEngineConfigSchema.omit({ runs_dir: true });

export const DefaultsConfigSchema = z.object({
  harness: z.string().min(1),
  max_turns: z.number().int().positive(),
  idle_timeout_sec: z.number().int().positive(),
  context_files: z.array(z.string()),
});

export const PartialDefaultsConfigSchema = DefaultsConfigSchema.partial();

// Per-role thinking levels passed through to Pi's `--thinking <level>` flag.
export const ThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const BaseRoleConfigSchema = z.object({
  harness: z.string().min(1),
  model: z.string().min(1),
  tools: z.array(z.string()),
  mcp_tools: z.array(z.string()).default([]),
  max_turns: z.number().int().positive(),
  idle_timeout_sec: z.number().int().positive(),
  thinking: ThinkingLevelSchema.optional(),
});

export const PartialBaseRoleConfigSchema = BaseRoleConfigSchema.partial();

export const PlannerRoleConfigSchema = BaseRoleConfigSchema;
export const PartialPlannerRoleConfigSchema = PartialBaseRoleConfigSchema;

export const BuilderRoleConfigSchema = BaseRoleConfigSchema.extend({
  max_retries: z.number().int().nonnegative(),
});
export const PartialBuilderRoleConfigSchema = PartialBaseRoleConfigSchema.extend({
  max_retries: z.number().int().nonnegative().optional(),
});

export const InvestigatorRoleConfigSchema = BaseRoleConfigSchema.extend({
  max_steered_attempts: z.number().int().nonnegative(),
});
export const PartialInvestigatorRoleConfigSchema = PartialBaseRoleConfigSchema.extend({
  max_steered_attempts: z.number().int().nonnegative().optional(),
});

export const ReviewerRoleConfigSchema = BaseRoleConfigSchema;
export const PartialReviewerRoleConfigSchema = PartialBaseRoleConfigSchema;

export const RolesConfigSchema = z.object({
  planner: PlannerRoleConfigSchema,
  builder: BuilderRoleConfigSchema,
  investigator: InvestigatorRoleConfigSchema,
  reviewer: ReviewerRoleConfigSchema,
});

export const PartialRolesConfigSchema = z
  .object({
    planner: PartialPlannerRoleConfigSchema.optional(),
    builder: PartialBuilderRoleConfigSchema.optional(),
    investigator: PartialInvestigatorRoleConfigSchema.optional(),
    reviewer: PartialReviewerRoleConfigSchema.optional(),
  })
  .partial();

// Settings for chat (discussion) turns; `promote` covers turning a chat into a plan.
export const ChatAgentConfigSchema = z.object({
  model: z.string().min(1).optional(),
  thinking: ThinkingLevelSchema.optional(),
  idle_timeout_sec: z.number().int().positive().optional(),
});

export const ChatsConfigSchema = ChatAgentConfigSchema.extend({
  promote: ChatAgentConfigSchema.optional(),
});

export const GlobalConfigInputSchema = z.object({
  engine: PartialEngineConfigSchema.optional(),
  defaults: PartialDefaultsConfigSchema.optional(),
  roles: PartialRolesConfigSchema.optional(),
  chats: ChatsConfigSchema.optional(),
  workspaces: WorkspacesConfigSchema.optional(),
  repo_roots: z.array(z.string().trim().min(1)).optional(),
});

// ============================================================================
// Repo-Local Config Schema (<repo>/.pato/gates.yaml)
// ============================================================================

export const RepoGatesConfigSchema = z.object({
  worktree_setup: z.array(z.string()).optional(),
  gates: z.record(z.string(), z.array(z.string())).optional(),
  e2e_gates: z.array(z.string()).optional(),
  // Optional repo-local overrides (Global -> Repo-local -> CLI flags)
  engine: RepoEngineConfigSchema.optional(),
  defaults: PartialDefaultsConfigSchema.optional(),
  roles: PartialRolesConfigSchema.optional(),
  chats: ChatsConfigSchema.optional(),
});

export const ResolvedConfigSchema = z.object({
  engine: EngineConfigSchema,
  defaults: DefaultsConfigSchema,
  roles: RolesConfigSchema,
  chats: ChatsConfigSchema.optional(),
  worktree_setup: z.array(z.string()),
  gates: z.record(z.string(), z.array(z.string())),
  e2e_gates: z.array(z.string()),
  workspaces: WorkspacesConfigSchema.optional(),
});

export type EngineConfig = z.infer<typeof EngineConfigSchema>;
export type DefaultsConfig = z.infer<typeof DefaultsConfigSchema>;
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;
export type BaseRoleConfig = z.infer<typeof BaseRoleConfigSchema>;
export type PlannerRoleConfig = z.infer<typeof PlannerRoleConfigSchema>;
export type BuilderRoleConfig = z.infer<typeof BuilderRoleConfigSchema>;
export type InvestigatorRoleConfig = z.infer<typeof InvestigatorRoleConfigSchema>;
export type ReviewerRoleConfig = z.infer<typeof ReviewerRoleConfigSchema>;
export type RolesConfig = z.infer<typeof RolesConfigSchema>;
export type RoleName = keyof RolesConfig;
export type ChatAgentConfig = z.infer<typeof ChatAgentConfigSchema>;
export type ChatsConfig = z.infer<typeof ChatsConfigSchema>;
export type GlobalConfigInput = z.infer<typeof GlobalConfigInputSchema>;
export type RepoGatesConfig = z.infer<typeof RepoGatesConfigSchema>;
export type PatoConfig = z.infer<typeof ResolvedConfigSchema>;

// ============================================================================
// Task & DAG Schemas (tasks.json)
// ============================================================================

export const RepoTargetSchema = z.object({
  path: AbsolutePathSchema,
  base_branch: z.string().min(1),
  feature_branch: z.string().min(1),
});

export const ReposMapSchema = z.record(z.string().min(1), RepoTargetSchema);

export const TaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  depends_on: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  instructions: z.string().min(1),
  acceptance_criteria: z.array(z.string()).default([]),
  approach_and_constraints: z
    .array(
      z
        .string()
        .min(1)
        .max(800)
        .refine((s) => s.trim().length > 0, {
          message: "approach_and_constraints items must be non-empty",
        }),
    )
    .max(6)
    .optional(),
  repo: z.string().min(1).default("default"),
});

export const TasksFileBaseSchema = z.object({
  run_id: z.string().min(1),
  base_branch: z.string().min(1),
  feature_branch: z.string().min(1),
  repo_root: OptionalAbsolutePathSchema,
  repos: ReposMapSchema.optional(),
  tasks: z.array(TaskSchema),
});

export const TasksFileSchema = TasksFileBaseSchema.superRefine((data, ctx) => {
  const { repos } = data;
  if (repos === undefined) {
    return;
  }
  data.tasks.forEach((task, index) => {
    if (!Object.hasOwn(repos, task.repo)) {
      const available = Object.keys(repos).join(", ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tasks", index, "repo"],
        message: `Task "${task.id}" references repo alias "${task.repo}" which is not defined in repos. Available aliases: ${available}`,
      });
    }
  });
});

export type RepoTarget = z.infer<typeof RepoTargetSchema>;
export type ReposMap = z.infer<typeof ReposMapSchema>;
export type Task = Omit<z.infer<typeof TaskSchema>, "repo"> & { repo?: string };
export type TaskInput = z.input<typeof TaskSchema>;
export type TasksFile = Omit<z.infer<typeof TasksFileSchema>, "tasks"> & { tasks: Task[] };

// ============================================================================
// Run & Task State Schemas (state.json)
// ============================================================================

export const RunStatusSchema = z.enum([
  "planning",
  "planning_failed",
  "awaiting_approval",
  "running",
  "completed",
  "partial_failure",
  "aborted",
]);

export const RunStageSchema = z.enum([
  "planning",
  "awaiting_approval",
  "executing",
  "e2e_gates",
  "done",
]);

export const E2eGateStatusSchema = z.enum(["pending", "running", "passed", "failed", "skipped"]);

export const E2eGateResultSchema = z.object({
  repo: z.string().min(1).optional(),
  command: z.string(),
  exit_code: z.number().int(),
  output: z.string(),
});

export const ReviewAttemptRecordSchema = z.object({
  attempt: z.number().int().positive(),
  ref: z.string().min(1),
  /** Set when `ref` is only the HEAD fallback, which omits uncommitted work the reviewer saw. */
  snapshot_failed: z.boolean().optional(),
  base_ref: z.string().min(1).optional(),
  approved: z.boolean(),
  issues: z.array(z.string()),
});

export const E2eHealingPhaseSchema = z.enum([
  "building",
  "verifying",
  "reviewing",
  "investigating",
  "merging",
  "healed",
  "exhausted",
]);

export const E2eHealingWorktreeSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
});

export const E2eHealingStateSchema = z.object({
  phase: E2eHealingPhaseSchema,
  attempts: z.number().int().nonnegative(),
  investigated: z.boolean(),
  skip_review: z.boolean().optional(),
  last_error: z.string().optional(),
  fix_commit: z.string().optional(),
  review_history: z.array(ReviewAttemptRecordSchema).optional(),
  worktree: E2eHealingWorktreeSchema.optional(),
});

export const RepoE2eGatesStateSchema = z.object({
  status: E2eGateStatusSchema,
  results: z.array(E2eGateResultSchema),
  verified_head: z.string().min(1).optional(),
  gate_fingerprint: z.string().min(1).optional(),
  last_log: z.string().min(1).optional(),
  healing: E2eHealingStateSchema.optional(),
});

// Top-level fields hold single-repo state; `repos[alias]` holds per-repo state.
export const E2eGatesStateSchema = RepoE2eGatesStateSchema.extend({
  repos: z.record(z.string().min(1), RepoE2eGatesStateSchema).optional(),
});

export const TaskStatusSchema = z.enum([
  "pending",
  "running",
  "verifying",
  "investigating",
  "reviewing",
  "merged",
  "blocked",
]);

export const TaskStateSchema = z.object({
  repo: z.string().min(1).optional(),
  status: TaskStatusSchema,
  attempts: z.number().int().nonnegative(),
  investigated: z.boolean(),
  worktree: z.string().nullable(),
  commit_sha: z.string().nullable(),
  last_error: z.string().nullable(),
  skip_review: z.boolean().default(false),
  review_history: z.array(ReviewAttemptRecordSchema).optional(),
});

export const PrStateSchema = z.enum(["open", "draft", "merged", "closed"]);

export const PrMetadataSchema = z.object({
  url: z.string().min(1),
  number: z.number().int().positive(),
  state: PrStateSchema,
});

export const SyncStatusSchema = z.enum(["running", "completed", "failed"]);

export const SyncStrategySchema = z.enum(["rebase", "merge"]);

export const SyncRepoStatusSchema = z.enum([
  "up_to_date",
  "synced",
  "resolved",
  "conflict",
  "failed",
]);

export const SyncRepoStateSchema = z.object({
  alias: z.string().min(1),
  status: SyncRepoStatusSchema,
  base_branch: z.string().min(1),
  feature_branch: z.string().min(1),
  previous_sha: z.string().nullable().default(null),
  new_sha: z.string().nullable().default(null),
  conflicted_files: z.array(z.string()).default([]),
  resolved_files: z.array(z.string()).default([]),
  error: z.string().optional(),
});

/** The latest `pato sync` of a run; earlier syncs are not kept. */
export const SyncStateSchema = z.object({
  status: SyncStatusSchema,
  strategy: SyncStrategySchema,
  started_at: z.string(),
  finished_at: z.string().nullable().default(null),
  ok: z.boolean().nullable().default(null),
  repos: z.array(SyncRepoStateSchema).default([]),
  sync_log: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  pid: z.number().int().positive().nullable().optional(),
});

export const StateFileSchema = z.object({
  run_id: z.string().min(1),
  repo_root: OptionalAbsolutePathSchema,
  repos: ReposMapSchema.optional(),
  status: RunStatusSchema,
  stage: RunStageSchema.default("awaiting_approval"),
  error: z.string().nullable().default(null),
  planning_error: z.string().nullable().optional(),
  plan_log: z.string().nullable().optional(),
  discussion_id: z.string().min(1).optional(),
  /** Explicit per-plan override of engine.auto_pr; unset plans inherit config */
  auto_pr: z.boolean().optional(),
  e2e_gates: E2eGatesStateSchema.default(() => ({
    status: "pending" as const,
    results: [],
  })),
  pid: z.number().int().positive().nullable(),
  started_at: z.string(),
  updated_at: z.string(),
  merged_at: z.string().nullable().default(null),
  merge_commit: z.string().nullable().default(null),
  merge_commits: z.record(z.string().min(1), z.string().min(1)).optional(),
  merge_base: z.string().nullable().optional(),
  merge_bases: z.record(z.string().min(1), z.string().min(1)).optional(),
  pr_url: z.string().nullable().optional(),
  pr_urls: z.record(z.string().min(1), z.string().min(1)).optional(),
  pr_created_at: z.string().nullable().optional(),
  pr: PrMetadataSchema.nullable().optional(),
  prs: z.record(z.string().min(1), PrMetadataSchema).optional(),
  sync: SyncStateSchema.nullable().optional(),
  tasks: z.record(z.string(), TaskStateSchema),
});

export const RunStateSchema = StateFileSchema;

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type RunStage = z.infer<typeof RunStageSchema>;
export type E2eGateStatus = z.infer<typeof E2eGateStatusSchema>;
export type E2eGateResult = z.infer<typeof E2eGateResultSchema>;
export type E2eHealingPhase = z.infer<typeof E2eHealingPhaseSchema>;
export type E2eHealingWorktree = z.infer<typeof E2eHealingWorktreeSchema>;
export type E2eHealingState = z.infer<typeof E2eHealingStateSchema>;
export type RepoE2eGatesState = z.infer<typeof RepoE2eGatesStateSchema>;
export type E2eGatesState = z.infer<typeof E2eGatesStateSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type PrState = z.infer<typeof PrStateSchema>;
export type PrMetadata = z.infer<typeof PrMetadataSchema>;
export type ReviewAttemptRecord = z.infer<typeof ReviewAttemptRecordSchema>;
export type TaskState = z.infer<typeof TaskStateSchema>;
export type SyncStatus = z.infer<typeof SyncStatusSchema>;
export type SyncRepoStatus = z.infer<typeof SyncRepoStatusSchema>;
export type SyncRepoState = z.infer<typeof SyncRepoStateSchema>;
export type SyncState = z.infer<typeof SyncStateSchema>;
export type StateFile = z.infer<typeof StateFileSchema>;
export type StateFileInput = z.input<typeof StateFileSchema>;
export type RunState = StateFile;

// ============================================================================
// Structured Agent Output Schemas
// ============================================================================

export const PlannerOutputSchema = TasksFileSchema;

export const InvestigatorOutputSchema = z.object({
  action: z.enum(["steer", "block"]),
  root_cause: z.string(),
  guidance: z.string(),
});

export const ReviewerOutputSchema = z.object({
  approved: z.boolean(),
  issues: z.array(z.string()),
});

export type PlannerOutput = z.infer<typeof PlannerOutputSchema>;
export type InvestigatorOutput = z.infer<typeof InvestigatorOutputSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
