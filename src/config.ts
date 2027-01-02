import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  type ChatsConfig,
  type DefaultsConfig,
  type EngineConfig,
  type GlobalConfigInput,
  GlobalConfigInputSchema,
  type PatoConfig,
  type RepoGatesConfig,
  RepoGatesConfigSchema,
  ResolvedConfigSchema,
  type ThinkingLevel,
  type WorkspaceRepos,
  type WorkspacesConfig,
} from "./schemas.ts";

export interface CliConfigOverrides {
  maxAgents?: number;
  maxGates?: number;
  /** Thinking level applied to every role; overrides global and repo-local per-role values */
  thinking?: ThinkingLevel;
  /** Approve the plan without waiting for manual approval */
  autoApprove?: boolean;
  /** Create pull requests automatically for repos with a valid remote */
  autoPr?: boolean;
  /** Attempt to heal failing E2E gates with agents */
  e2eAutoHeal?: boolean;
}

export interface LoadConfigOptions {
  /** Override path to global config YAML (defaults to ~/.config/pato/config.yaml) */
  globalConfigPath?: string;
  /**
   * Repository root directory used to locate .pato/gates.yaml (defaults to process.cwd()).
   * `null` means there is no repository, so no repo-local config is loaded.
   */
  repoRoot?: string | null;
  /** Override path to repo-local gates YAML (defaults to <repoRoot>/.pato/gates.yaml) */
  gatesConfigPath?: string;
  /** CLI flag overrides (--max-agents, --max-gates) */
  cliOverrides?: CliConfigOverrides;
  /** Logger for non-fatal warnings such as missing .pato/gates.yaml */
  warn?: (message: string) => void;
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  max_concurrent_agents: 10,
  max_concurrent_gates: 4,
  worktree_root: "/tmp/pato-worktrees",
  auto_approve: false,
  auto_pr: false,
  e2e_auto_heal: true,
};

export const DEFAULT_DEFAULTS_CONFIG: DefaultsConfig = {
  harness: "pi",
  max_turns: 25,
  idle_timeout_sec: 180,
  context_files: ["AGENTS.md"],
};

const DEFAULT_ROLE_INPUTS = {
  planner: {
    model: "openrouter/anthropic/claude-sonnet-4",
    tools: ["read", "grep", "find"],
    max_turns: 20,
  },
  builder: {
    model: "openrouter/openai/gpt-4.1-mini",
    tools: ["read", "write", "edit", "bash"],
    max_retries: 2,
  },
  investigator: {
    model: "openrouter/anthropic/claude-sonnet-4",
    tools: ["read", "grep", "find"],
    max_turns: 15,
    max_steered_attempts: 1,
  },
  reviewer: {
    model: "openrouter/anthropic/claude-sonnet-4",
    tools: ["read", "grep"],
    max_turns: 10,
  },
} as const;

/**
 * Returns the default global config path:
 * ${XDG_CONFIG_HOME:-~/.config}/pato/config.yaml (with `~` expanded).
 */
export function getDefaultGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdgConfigHome ? expandTilde(xdgConfigHome) : join(homedir(), ".config");
  return resolve(baseDir, "pato", "config.yaml");
}

export function getDefaultGatesConfigPath(repoRoot: string): string {
  return join(repoRoot, ".pato", "gates.yaml");
}

/**
 * Expands a leading `~` or `~/...` to `home` (the current user's home directory by default).
 * Other paths are returned unchanged.
 */
export function expandTilde(inputPath: string, home: string = homedir()): string {
  if (inputPath === "~") {
    return home;
  }
  if (inputPath.startsWith("~/")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Returns the default Pato state directory:
 * ${XDG_STATE_HOME:-~/.local/state}/pato (with `~` expanded).
 */
export function getDefaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  const baseDir = xdgStateHome ? expandTilde(xdgStateHome) : join(homedir(), ".local", "state");
  return resolve(baseDir, "pato");
}

/** Returns the default global runs directory: `runs` under the default state directory. */
export function getDefaultRunsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDefaultStateDir(env), "runs");
}

export interface ResolveStateDirOptions {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the Pato state directory with precedence:
 * 1. stateDir option
 * 2. PATO_STATE_DIR env var
 * 3. default XDG state path
 */
export function resolveStateDir(options: ResolveStateDirOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = options.stateDir?.trim() || env.PATO_STATE_DIR?.trim();
  return configured ? resolve(expandTilde(configured)) : getDefaultStateDir(env);
}

export interface ResolveRunsDirOptions {
  globalConfigPath?: string;
  configuredRunsDir?: string;
  env?: NodeJS.ProcessEnv;
}

// Validate only the runs_dir setting so unrelated invalid config fields do not
// discard a valid global runs directory.
const RunsDirConfigSchema = z
  .object({
    engine: z
      .object({
        runs_dir: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function getConfiguredRunsDirFromFile(globalConfigPath: string): string | undefined {
  if (!existsSync(globalConfigPath)) {
    return undefined;
  }
  try {
    const parsed = readYamlFile(globalConfigPath);
    const result = RunsDirConfigSchema.safeParse(parsed);
    if (!result.success) {
      return undefined;
    }
    return result.data.engine?.runs_dir;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the global runs directory with precedence:
 * 1. PATO_RUNS_DIR env var
 * 2. configuredRunsDir option
 * 3. engine.runs_dir in the global config YAML (relative to the config's directory)
 * 4. default XDG state path
 */
export function resolveRunsDir(options: ResolveRunsDirOptions = {}): string {
  const env = options.env ?? process.env;

  const envRunsDir = env.PATO_RUNS_DIR?.trim();
  if (envRunsDir) {
    return resolve(expandTilde(envRunsDir));
  }

  const configuredRunsDir = options.configuredRunsDir?.trim();
  if (configuredRunsDir) {
    return resolve(expandTilde(configuredRunsDir));
  }

  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath();
  const fileRunsDir = getConfiguredRunsDirFromFile(globalConfigPath)?.trim();
  if (fileRunsDir) {
    return resolve(dirname(globalConfigPath), expandTilde(fileRunsDir));
  }

  return getDefaultRunsDir(env);
}

// Like RunsDirConfigSchema: validate only the auto_approve setting.
const AutoApproveConfigSchema = z
  .object({
    engine: z
      .object({
        auto_approve: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Returns engine.auto_approve from the global config YAML, or false when the file
 * is missing, unreadable, or the setting is invalid.
 */
export function resolveGlobalAutoApprove(options: { globalConfigPath?: string } = {}): boolean {
  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath();
  try {
    const result = AutoApproveConfigSchema.safeParse(readYamlFile(globalConfigPath));
    return result.success && result.data.engine?.auto_approve === true;
  } catch {
    return false;
  }
}

// Like RunsDirConfigSchema: validate only the auto_pr setting.
const AutoPrConfigSchema = z
  .object({
    engine: z
      .object({
        auto_pr: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Returns engine.auto_pr from the global config YAML, or false when the file
 * is missing, unreadable, or the setting is invalid.
 */
export function resolveGlobalAutoPr(options: { globalConfigPath?: string } = {}): boolean {
  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath();
  try {
    const result = AutoPrConfigSchema.safeParse(readYamlFile(globalConfigPath));
    return result.success && result.data.engine?.auto_pr === true;
  } catch {
    return false;
  }
}

// Like RunsDirConfigSchema: validate only the repo_roots setting.
const RepoRootsConfigSchema = z
  .object({ repo_roots: z.array(z.string()).optional() })
  .passthrough();

export interface ResolveGlobalRepoRootsOptions {
  globalConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Returns repo_roots from the global config YAML as absolute paths (relative entries
 * resolve against the config's directory), or [] when the file is missing,
 * unreadable, or the setting is invalid.
 */
export function resolveGlobalRepoRoots(options: ResolveGlobalRepoRootsOptions = {}): string[] {
  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath(options.env);
  try {
    const result = RepoRootsConfigSchema.safeParse(readYamlFile(globalConfigPath));
    if (!result.success) {
      return [];
    }
    return (result.data.repo_roots ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "")
      .map((entry) => resolve(dirname(globalConfigPath), expandTilde(entry, options.homeDir)));
  } catch {
    return [];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep merges `override` into `base`.
 * - Plain objects are recursively merged.
 * - Arrays and primitives in `override` replace those in `base`.
 * - `undefined` keys in `override` are ignored.
 */
export function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override?: Record<string, unknown>,
): T {
  const result: Record<string, unknown> = { ...base };
  if (!override) {
    return result as T;
  }

  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      continue;
    }
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else if (Array.isArray(value)) {
      result[key] = [...value];
    } else {
      result[key] = value;
    }
  }

  return result as T;
}

/** Returns undefined when neither layer configures `chats`. */
function mergeChats(base?: ChatsConfig, override?: ChatsConfig): ChatsConfig | undefined {
  return base || override ? deepMerge({ ...base }, override) : undefined;
}

function readYamlFile(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf-8");
  const parsed: unknown = parseYaml(raw);
  return parsed ?? {};
}

function loadGlobalConfigFile(filePath: string): GlobalConfigInput {
  if (!existsSync(filePath)) {
    return {};
  }
  const parsed = readYamlFile(filePath);
  const result = GlobalConfigInputSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Invalid global config at ${filePath}: ${result.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return result.data;
}

/**
 * Expands `~` and resolves each workspace repo path relative to the directory
 * containing the global config file.
 */
export function resolveWorkspacePaths(
  workspaces: WorkspacesConfig | undefined,
  globalConfigPath: string,
): WorkspacesConfig {
  if (!workspaces) {
    return {};
  }
  const configDir = dirname(globalConfigPath);
  const resolved: WorkspacesConfig = {};
  for (const [workspaceName, repos] of Object.entries(workspaces)) {
    const resolvedRepos: WorkspaceRepos = {};
    for (const [alias, rawPath] of Object.entries(repos)) {
      resolvedRepos[alias] = resolve(configDir, expandTilde(rawPath.trim()));
    }
    resolved[workspaceName] = resolvedRepos;
  }
  return resolved;
}

/**
 * Loads named workspaces from the global config file with `~` expansion and
 * paths resolved relative to the config file directory.
 */
export function loadWorkspaces(globalConfigPath?: string): WorkspacesConfig {
  const configPath = globalConfigPath ?? getDefaultGlobalConfigPath();
  const globalInput = loadGlobalConfigFile(configPath);
  return resolveWorkspacePaths(globalInput.workspaces, configPath);
}

export interface ResolveWorkspaceOptions {
  globalConfigPath?: string;
}

/**
 * Resolves a named workspace to its alias-to-path map.
 */
export function resolveWorkspace(
  name: string,
  options: ResolveWorkspaceOptions = {},
): WorkspaceRepos {
  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath();
  const workspaces = loadWorkspaces(globalConfigPath);
  if (!Object.hasOwn(workspaces, name)) {
    const configured = Object.keys(workspaces);
    const details =
      configured.length > 0
        ? `Configured workspaces: ${configured.join(", ")}`
        : "No workspaces are configured.";
    throw new Error(`Unknown workspace "${name}" in ${globalConfigPath}. ${details}`);
  }
  return workspaces[name]!;
}

const ROLE_NAMES = ["planner", "builder", "investigator", "reviewer"] as const;
type RoleName = (typeof ROLE_NAMES)[number];

const ROLE_DEFAULT_FALLBACK_FIELDS = ["harness", "max_turns", "idle_timeout_sec"] as const;
type RoleDefaultFallbackField = (typeof ROLE_DEFAULT_FALLBACK_FIELDS)[number];

type InheritedRoleFields = Record<RoleName, Set<RoleDefaultFallbackField>>;

// Tracks which resolved role fields were inherited from `defaults` rather than
// explicitly configured, keyed per role object. Keying on each role object
// (instead of the top-level config) keeps metadata intact when callers
// shallow-copy a loaded config (e.g. to customize engine.worktree_root).
const roleFieldInheritance = new WeakMap<object, ReadonlySet<RoleDefaultFallbackField>>();

function createInheritedRoleFields(): InheritedRoleFields {
  return {
    planner: new Set<RoleDefaultFallbackField>(),
    builder: new Set<RoleDefaultFallbackField>(),
    investigator: new Set<RoleDefaultFallbackField>(),
    reviewer: new Set<RoleDefaultFallbackField>(),
  };
}

function computeInheritedRoleFields(
  ...roleSources: Array<GlobalConfigInput["roles"] | RepoGatesConfig["roles"] | undefined>
): InheritedRoleFields {
  const inherited = createInheritedRoleFields();
  for (const roleName of ROLE_NAMES) {
    const builtInRole = DEFAULT_ROLE_INPUTS[roleName] as Record<string, unknown>;
    for (const field of ROLE_DEFAULT_FALLBACK_FIELDS) {
      const explicitlySet =
        builtInRole[field] !== undefined ||
        roleSources.some((source) => {
          const sourceRole = source?.[roleName] as Record<string, unknown> | undefined;
          return sourceRole?.[field] !== undefined;
        });
      if (!explicitlySet) {
        inherited[roleName].add(field);
      }
    }
  }
  return inherited;
}

function getInheritedFieldsForRole(
  role: Record<string, unknown>,
  defaults: DefaultsConfig,
): Set<RoleDefaultFallbackField> {
  const tracked = roleFieldInheritance.get(role);
  const inherited = new Set<RoleDefaultFallbackField>();
  const defaultsRecord = defaults as Record<string, unknown>;
  for (const field of ROLE_DEFAULT_FALLBACK_FIELDS) {
    if (tracked) {
      // Only treat a field as inherited when it was originally inherited and
      // still matches the defaults (protects against in-place mutations).
      if (tracked.has(field) && role[field] === defaultsRecord[field]) {
        inherited.add(field);
      }
    } else if (role[field] === defaultsRecord[field]) {
      // Hand-constructed PatoConfig objects have no provenance metadata.
      inherited.add(field);
    }
  }
  return inherited;
}

function setInheritedRoleFields<T extends PatoConfig>(
  config: T,
  inherited: InheritedRoleFields,
): T {
  for (const roleName of ROLE_NAMES) {
    roleFieldInheritance.set(config.roles[roleName], new Set(inherited[roleName]));
  }
  return config;
}

function loadRepoGatesFile(filePath: string, warn: (message: string) => void): RepoGatesConfig {
  if (!existsSync(filePath)) {
    warn(`Repo gates config not found at ${filePath}; defaulting to empty gates.`);
    return {};
  }
  const parsed = readYamlFile(filePath);
  const result = RepoGatesConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Invalid repo gates config at ${filePath}: ${result.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return result.data;
}

/**
 * Loads and merges Pato configuration with precedence:
 * Built-in defaults -> Global (~/.config/pato/config.yaml) -> Repo-local (.pato/gates.yaml) -> CLI overrides.
 * Resolves per-role `harness`, `max_turns`, and `idle_timeout_sec` fallbacks from `defaults`.
 */
export function loadConfig(options: LoadConfigOptions = {}): PatoConfig {
  const repoRoot = options.repoRoot === undefined ? process.cwd() : options.repoRoot;
  const globalConfigPath = options.globalConfigPath ?? getDefaultGlobalConfigPath();
  const gatesConfigPath =
    options.gatesConfigPath ??
    (repoRoot === null ? undefined : getDefaultGatesConfigPath(repoRoot));
  const warn = options.warn ?? ((msg: string) => console.warn(msg));

  const globalInput = loadGlobalConfigFile(globalConfigPath);
  const repoInput: RepoGatesConfig =
    gatesConfigPath === undefined ? {} : loadRepoGatesFile(gatesConfigPath, warn);

  // Merge engine: defaults -> global -> repo-local -> CLI flags
  let engine = deepMerge(
    { ...DEFAULT_ENGINE_CONFIG },
    globalInput.engine as Record<string, unknown> | undefined,
  );
  engine = deepMerge(engine, repoInput.engine as Record<string, unknown> | undefined);
  engine = applyCliEngineOverrides(engine, options.cliOverrides);

  // Merge defaults: built-in -> global -> repo-local
  let defaults = deepMerge(
    { ...DEFAULT_DEFAULTS_CONFIG, context_files: [...DEFAULT_DEFAULTS_CONFIG.context_files] },
    globalInput.defaults as Record<string, unknown> | undefined,
  );
  defaults = deepMerge(defaults, repoInput.defaults as Record<string, unknown> | undefined);

  // Merge roles: built-in -> global -> repo-local, then apply defaults fallback
  const mergedPlanner = deepMerge(
    deepMerge(
      { ...DEFAULT_ROLE_INPUTS.planner, tools: [...DEFAULT_ROLE_INPUTS.planner.tools] },
      globalInput.roles?.planner as Record<string, unknown> | undefined,
    ),
    repoInput.roles?.planner as Record<string, unknown> | undefined,
  ) as Record<string, unknown>;

  const mergedBuilder = deepMerge(
    deepMerge(
      { ...DEFAULT_ROLE_INPUTS.builder, tools: [...DEFAULT_ROLE_INPUTS.builder.tools] },
      globalInput.roles?.builder as Record<string, unknown> | undefined,
    ),
    repoInput.roles?.builder as Record<string, unknown> | undefined,
  ) as Record<string, unknown>;

  const mergedInvestigator = deepMerge(
    deepMerge(
      {
        ...DEFAULT_ROLE_INPUTS.investigator,
        tools: [...DEFAULT_ROLE_INPUTS.investigator.tools],
      },
      globalInput.roles?.investigator as Record<string, unknown> | undefined,
    ),
    repoInput.roles?.investigator as Record<string, unknown> | undefined,
  ) as Record<string, unknown>;

  const mergedReviewer = deepMerge(
    deepMerge(
      { ...DEFAULT_ROLE_INPUTS.reviewer, tools: [...DEFAULT_ROLE_INPUTS.reviewer.tools] },
      globalInput.roles?.reviewer as Record<string, unknown> | undefined,
    ),
    repoInput.roles?.reviewer as Record<string, unknown> | undefined,
  ) as Record<string, unknown>;

  const withRoleFallbacks = (role: Record<string, unknown>) => ({
    ...role,
    harness: role.harness ?? defaults.harness,
    max_turns: role.max_turns ?? defaults.max_turns,
    idle_timeout_sec: role.idle_timeout_sec ?? defaults.idle_timeout_sec,
  });

  // CLI thinking override has highest precedence: built-in -> global -> repo-local -> CLI
  const withCliThinking = (role: Record<string, unknown>) =>
    options.cliOverrides?.thinking !== undefined
      ? { ...role, thinking: options.cliOverrides.thinking }
      : role;

  const candidate = {
    engine,
    defaults,
    roles: {
      planner: withRoleFallbacks(withCliThinking(mergedPlanner)),
      builder: withRoleFallbacks(withCliThinking(mergedBuilder)),
      investigator: withRoleFallbacks(withCliThinking(mergedInvestigator)),
      reviewer: withRoleFallbacks(withCliThinking(mergedReviewer)),
    },
    chats: mergeChats(globalInput.chats, repoInput.chats),
    worktree_setup: repoInput.worktree_setup ? [...repoInput.worktree_setup] : [],
    gates: repoInput.gates
      ? Object.fromEntries(Object.entries(repoInput.gates).map(([glob, cmds]) => [glob, [...cmds]]))
      : {},
    e2e_gates: repoInput.e2e_gates ? [...repoInput.e2e_gates] : [],
    workspaces: resolveWorkspacePaths(globalInput.workspaces, globalConfigPath),
  };

  const resolved = ResolvedConfigSchema.parse(candidate);
  return setInheritedRoleFields(
    resolved,
    computeInheritedRoleFields(globalInput.roles, repoInput.roles),
  );
}

export interface ResolveAutoApproveOptions {
  /** Repository root whose .pato/gates.yaml applies to single-repo runs */
  repoRoot?: string;
  /** Multi-repo runs ignore repo-local config */
  isMultiRepo?: boolean;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  cliOverrides?: CliConfigOverrides;
}

export type ResolveAutoPrOptions = ResolveAutoApproveOptions;

// Layers one boolean engine setting: built-in -> global -> repo-local (single-repo only) -> CLI.
function resolveEngineFlag(
  key: "auto_approve" | "auto_pr",
  cliValue: boolean | undefined,
  options: ResolveAutoApproveOptions,
): boolean {
  if (cliValue !== undefined) {
    return cliValue;
  }

  const globalInput = loadGlobalConfigFile(
    options.globalConfigPath ?? getDefaultGlobalConfigPath(),
  );
  const repoInput: RepoGatesConfig =
    !options.isMultiRepo && options.repoRoot
      ? loadRepoGatesFile(
          options.gatesConfigPath ?? getDefaultGatesConfigPath(options.repoRoot),
          () => {},
        )
      : {};

  return repoInput.engine?.[key] ?? globalInput.engine?.[key] ?? DEFAULT_ENGINE_CONFIG[key];
}

/**
 * Resolves engine.auto_approve without loading the full config, with precedence:
 * built-in -> global -> repo-local (single-repo only) -> CLI override.
 */
export function resolveAutoApprove(options: ResolveAutoApproveOptions): boolean {
  return resolveEngineFlag("auto_approve", options.cliOverrides?.autoApprove, options);
}

/**
 * Resolves engine.auto_pr without loading the full config, with the same
 * precedence as resolveAutoApprove.
 */
export function resolveAutoPr(options: ResolveAutoPrOptions): boolean {
  return resolveEngineFlag("auto_pr", options.cliOverrides?.autoPr, options);
}

export interface ResolveRepoConfigOptions {
  /** Override path to repo-local gates YAML (defaults to <repoRoot>/.pato/gates.yaml) */
  gatesConfigPath?: string;
  /** CLI flag overrides (--max-agents, --max-gates) re-applied on top of repo-local config */
  cliOverrides?: CliConfigOverrides;
  /** Logger for non-fatal warnings such as missing .pato/gates.yaml */
  warn?: (message: string) => void;
  /**
   * When true, a missing gates file returns baseConfig unchanged (preserves in-memory
   * gates for backwards-compatible single-repo runs). When false (default), gates are
   * cleared so one repo's gates never leak into another repo.
   */
  inheritBaseGatesIfMissing?: boolean;
}

function applyCliEngineOverrides(
  engine: EngineConfig,
  cliOverrides: CliConfigOverrides | undefined,
): EngineConfig {
  if (!cliOverrides) {
    return engine;
  }
  const next = { ...engine };
  if (cliOverrides.maxAgents !== undefined) {
    next.max_concurrent_agents = cliOverrides.maxAgents;
  }
  if (cliOverrides.maxGates !== undefined) {
    next.max_concurrent_gates = cliOverrides.maxGates;
  }
  if (cliOverrides.autoApprove !== undefined) {
    next.auto_approve = cliOverrides.autoApprove;
  }
  if (cliOverrides.autoPr !== undefined) {
    next.auto_pr = cliOverrides.autoPr;
  }
  if (cliOverrides.e2eAutoHeal !== undefined) {
    next.e2e_auto_heal = cliOverrides.e2eAutoHeal;
  }
  return next;
}

function applyRoleFallbacks(
  role: Record<string, unknown>,
  defaults: DefaultsConfig,
): Record<string, unknown> {
  return {
    ...role,
    harness: role.harness ?? defaults.harness,
    max_turns: role.max_turns ?? defaults.max_turns,
    idle_timeout_sec: role.idle_timeout_sec ?? defaults.idle_timeout_sec,
  };
}

/**
 * Returns a copy of `config` with `thinking` set on every role. New role objects
 * carry over the inheritance metadata of the originals so later resolutions still
 * know which fields were inherited from `defaults`.
 */
function applyThinkingOverrideToConfig(config: PatoConfig, thinking: ThinkingLevel): PatoConfig {
  const roles: Record<RoleName, Record<string, unknown>> = {
    planner: {},
    builder: {},
    investigator: {},
    reviewer: {},
  };
  for (const roleName of ROLE_NAMES) {
    const originalRole = config.roles[roleName];
    const inherited = getInheritedFieldsForRole(
      originalRole as Record<string, unknown>,
      config.defaults,
    );
    const nextRole = { ...originalRole, thinking };
    roles[roleName] = nextRole;
    roleFieldInheritance.set(nextRole, new Set(inherited));
  }
  return { ...config, roles: roles as PatoConfig["roles"] };
}

/**
 * Resolves configuration for a single target repository on top of an already
 * resolved base config:
 * baseConfig -> repo-local (.pato/gates.yaml) -> CLI overrides.
 * Per-role `thinking` follows the same order: baseConfig -> repo-local -> cliOverrides.thinking.
 *
 * - Preserves baseConfig settings (e.g. engine.worktree_root, workspaces) unless
 *   overridden by the repo's gates file or CLI overrides.
 * - When the repo's gates file is missing, warns and either keeps baseConfig's
 *   gates (`inheritBaseGatesIfMissing: true`) or clears gates/worktree_setup so
 *   gates do not leak across repos in multi-repo runs. CLI overrides still apply.
 */
export function resolveRepoConfig(
  baseConfig: PatoConfig,
  repoRoot: string,
  options: ResolveRepoConfigOptions = {},
): PatoConfig {
  const gatesPath = options.gatesConfigPath ?? getDefaultGatesConfigPath(repoRoot);

  if (!existsSync(gatesPath)) {
    options.warn?.(`Repo gates config not found at ${gatesPath}; defaulting to empty gates.`);
    // Shallow copies keep the original role object references, so per-role
    // inheritance metadata remains available for subsequent resolutions.
    const overridden = {
      ...baseConfig,
      engine: applyCliEngineOverrides(baseConfig.engine, options.cliOverrides),
    };
    const fallback = options.inheritBaseGatesIfMissing
      ? overridden
      : { ...overridden, worktree_setup: [], gates: {}, e2e_gates: [] };
    const cliThinking = options.cliOverrides?.thinking;
    return cliThinking !== undefined
      ? applyThinkingOverrideToConfig(fallback, cliThinking)
      : fallback;
  }

  const repoInput = loadRepoGatesFile(gatesPath, () => {});

  // Merge engine: baseConfig -> repo-local -> CLI flags
  let engine = deepMerge(
    { ...baseConfig.engine },
    repoInput.engine as Record<string, unknown> | undefined,
  );
  engine = applyCliEngineOverrides(engine, options.cliOverrides);

  // Merge defaults: baseConfig -> repo-local
  const defaults = deepMerge(
    {
      ...baseConfig.defaults,
      context_files: [...baseConfig.defaults.context_files],
    },
    repoInput.defaults as Record<string, unknown> | undefined,
  );

  // Merge roles: baseConfig -> repo-local, then re-apply defaults fallbacks.
  // Only fields that actually inherited from defaults in baseConfig are updated
  // to the merged defaults; explicit role overrides are preserved even when
  // they happen to equal the base default value.
  const mergedRoles = {} as Record<RoleName, Record<string, unknown>>;
  const inheritedByRole = createInheritedRoleFields();

  for (const roleName of ROLE_NAMES) {
    const baseRoleInput = baseConfig.roles[roleName] as Record<string, unknown>;
    const baseInherited = getInheritedFieldsForRole(baseRoleInput, baseConfig.defaults);
    const baseRole = {
      ...baseConfig.roles[roleName],
      tools: [...baseConfig.roles[roleName].tools],
      mcp_tools: [...baseConfig.roles[roleName].mcp_tools],
    } as Record<string, unknown>;
    const repoRoleOverride = repoInput.roles?.[roleName] as Record<string, unknown> | undefined;
    const adjusted: Record<string, unknown> = { ...baseRole };

    for (const field of ROLE_DEFAULT_FALLBACK_FIELDS) {
      const overrideProvided = repoRoleOverride?.[field] !== undefined;
      if (!overrideProvided && baseInherited.has(field)) {
        adjusted[field] = defaults[field];
        inheritedByRole[roleName].add(field);
      }
    }

    const merged = deepMerge(adjusted, repoRoleOverride);
    // CLI thinking override is applied last so it beats baseConfig and repo-local values
    if (options.cliOverrides?.thinking !== undefined) {
      merged.thinking = options.cliOverrides.thinking;
    }
    mergedRoles[roleName] = applyRoleFallbacks(merged, defaults);
  }

  const candidate = {
    engine,
    defaults,
    roles: mergedRoles,
    chats: mergeChats(baseConfig.chats, repoInput.chats),
    worktree_setup: repoInput.worktree_setup ? [...repoInput.worktree_setup] : [],
    gates: repoInput.gates
      ? Object.fromEntries(Object.entries(repoInput.gates).map(([glob, cmds]) => [glob, [...cmds]]))
      : {},
    e2e_gates: repoInput.e2e_gates ? [...repoInput.e2e_gates] : [],
    workspaces: baseConfig.workspaces,
  };

  const resolved = ResolvedConfigSchema.parse(candidate);
  return setInheritedRoleFields(resolved, inheritedByRole);
}

export interface ResolvedChatConfig {
  model: string;
  thinking?: ThinkingLevel;
  idleTimeoutSec: number;
}

/** Settings for chat turns: `chats.*` -> `roles.planner.*`. */
export function resolveChatConfig(config: PatoConfig): ResolvedChatConfig {
  const { chats } = config;
  const { planner } = config.roles;
  return {
    model: chats?.model ?? planner.model,
    thinking: chats?.thinking ?? planner.thinking,
    idleTimeoutSec: chats?.idle_timeout_sec ?? planner.idle_timeout_sec,
  };
}

/** Settings for chat promotion: `chats.promote.*` -> `chats.*` -> `roles.planner.*`. */
export function resolveChatPromoteConfig(config: PatoConfig): ResolvedChatConfig {
  const promote = config.chats?.promote;
  const chat = resolveChatConfig(config);
  return {
    model: promote?.model ?? chat.model,
    thinking: promote?.thinking ?? chat.thinking,
    idleTimeoutSec: promote?.idle_timeout_sec ?? chat.idleTimeoutSec,
  };
}
