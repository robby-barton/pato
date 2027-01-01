# `pato` — Agent-Agnostic Multi-Agent Orchestrator Specification (v1)

## 1. Overview & Architecture
`pato` (Parallel Agent Task Orchestrator) is a standalone TypeScript/Bun CLI engine (plus a thin Pi extension) that turns a ticket or feature specification into an autonomously executed, verified feature branch using parallel subagents.

### Core Design Principles
- **Agent-Agnostic via Adapters:** The orchestration engine communicates with coding agents through a single `AgentAdapter` interface. v1 ships with `PiAdapter`; future harnesses (Claude Code, Codex, Grok, etc.) drop in as new adapter files without touching the DAG, worktrees, gates, or scheduler. Harnesses can even be mixed per role.
- **Static Config, Dynamic Graph:** Global and repo-local YAML configs define agent roles, harnesses, models, concurrency caps, and verification gates. A read-only `planner` agent dynamically generates the task DAG (`tasks.json`) per run.
- **Plan-Gate HITL:** Planning writes `tasks.json`, `plan.md`, and sets `state.json` to `awaiting_approval`, then exits cleanly. Execution only starts when explicitly approved.
- **Detached Background Execution:** `pato approve <run-id>` spawns a detached `_daemon` process and exits immediately, allowing the user to close terminals or disconnect from Pi/Paseo without interrupting the swarm.
- **Worktree Isolation & Serialized Merges:** Every builder runs in an isolated `git worktree` branched from `feat/<run-id>`. Completed tasks are rebased and merged into `feat/<run-id>` through a serialized merge lock.
- **Best-Effort + Investigator Escalation:** If a builder fails its verification gates after normal retries, a read-only `investigator` agent diagnoses the failure and either steers the builder for one final attempt or marks the task `blocked` (propagating blocks only to dependent tasks while independent tasks continue).

---

## 2. Tech Stack & Project Layout
- **Runtime:** Bun (TypeScript, native test runner `bun test`)
- **Dependencies:** `zod` (schema validation), `yaml` (YAML parsing), `picomatch` (glob matching for path-scoped gates)

```text
pato/
├── package.json
├── tsconfig.json
├── SPEC.md
├── src/
│   ├── cli.ts                    # CLI entrypoint & detached _daemon spawner
│   ├── schemas.ts                # Zod schemas for configs, tasks, state, and agent outputs
│   ├── config.ts                 # Global + repo-local config loader & deep merger
│   ├── prompts.ts                # System prompts for planner, builder, investigator, reviewer
│   └── engine/
│       ├── adapters/
│       │   ├── types.ts          # AgentAdapter interface & shared run options
│       │   ├── pi.ts             # PiAdapter: headless `pi -p`, idle timeout, JSONL logging
│       │   └── index.ts          # Adapter registry (resolves harness name -> adapter)
│       ├── dag.ts                # Cycle detection, file-overlap serialization, wave calculation
│       ├── git.ts                # Worktree lifecycle, diff inspection, serialized merge lock
│       ├── gates.ts              # Path-scoped gate matcher & command runner
│       ├── logs-discovery.ts     # `pato logs`: log file discovery, filename classification, filtering, ordering
│       ├── logs-format.ts        # `pato logs`: JSONL timeline pretty-printer, raw/tail rendering, color control
│       ├── logs-follow.ts        # `pato logs --follow`: incremental tailing with partial-line buffering & clean shutdown
│       └── runner.ts             # Main scheduler loop, semaphores, atomic state persistence
├── tests/
│   ├── config.test.ts
│   ├── dag.test.ts
│   ├── gates.test.ts
│   ├── git.test.ts
│   └── runner.test.ts
└── extensions/
    └── pi/
        └── index.ts              # Thin Pi extension wrapping the `pato` CLI (/pato)
```

---

## 3. Directory & File Contracts

### Runtime Directory Structure
```text
~/.config/pato/
└── config.yaml                   # Global roster, harnesses, models, concurrency & guardrails

<repo>/.pato/                     # Recommended in global ~/.gitignore for shared repos
├── gates.yaml                    # Repo-specific setup & path-scoped verification commands
└── runs/
    └── <run-id>/                 # Format: YYYYMMDD-HHMMSS-<slug>
        ├── spec.md               # Frozen copy of input ticket/spec
        ├── tasks.json            # Planner-generated DAG (source of truth; user-editable)
        ├── plan.md               # Human-readable summary rendered from tasks.json
        ├── state.json            # Live run & task state (atomic write: .tmp -> rename)
        └── logs/
            ├── daemon.log
            ├── planner.jsonl
            ├── <task-id>.<role>.<attempt>.jsonl
            ├── e2e.<repoKey>.<role>.a<N>[.repair].jsonl  # E2E healing agents
            └── e2e.<repoKey>.gate.a<N>.log               # E2E gate output
```

### Global Config (`~/.config/pato/config.yaml`)
```yaml
engine:
  max_concurrent_agents: 10
  max_concurrent_gates: 4
  e2e_auto_heal: true             # Heal failing final e2e_gates with agents
  worktree_root: "/tmp/pato-worktrees"

defaults:
  harness: "pi"                   # Default adapter; overridable per role
  max_turns: 25
  idle_timeout_sec: 180
  context_files: ["AGENTS.md"]

roles:
  planner:
    model: "openrouter/anthropic/claude-sonnet-4"
    tools: ["read", "grep", "find"]
    max_turns: 20

  builder:
    model: "openrouter/openai/gpt-4.1-mini"
    tools: ["read", "write", "edit", "bash"]
    max_turns: 25
    max_retries: 2

  investigator:
    model: "openrouter/anthropic/claude-sonnet-4"
    tools: ["read", "grep", "find"]
    max_turns: 15
    max_steered_attempts: 1

  reviewer:
    model: "openrouter/anthropic/claude-sonnet-4"
    tools: ["read", "grep"]
    max_turns: 10
```

### Repo-Local Config (`<repo>/.pato/gates.yaml`)
```yaml
# Optional commands run once inside each newly created worktree
worktree_setup:
  - "npm ci --prefer-offline"

# Path-scoped verification gates matched against `git diff --name-only`
gates:
  "backend/**":
    - "golangci-lint run ./..."
    - "go test ./..."
  "frontend/**":
    - "npm run typecheck"
    - "npm test -- --run"

# Optional per-repo override of the global engine.e2e_auto_heal
engine:
  e2e_auto_heal: true

# Optional full-repo checks run after all waves merge into feat/<run-id> (see 5.D)
e2e_gates:
  - "npm run test:e2e"
```
*Precedence:* Global (`~/.config/pato/config.yaml`) -> Repo-local (`.pato/gates.yaml`) -> CLI flags (`--max-agents`, `--max-gates`, `--e2e-auto-heal`/`--no-e2e-auto-heal`). `engine.e2e_auto_heal` defaults to `true` and resolves independently per repository. If `.pato/gates.yaml` is missing, default to empty gates and log a warning.

### `tasks.json` Schema
```json
{
  "run_id": "20261227-120000-oauth-login",
  "base_branch": "main",
  "feature_branch": "feat/20261227-120000-oauth-login",
  "tasks": [
    {
      "id": "t1",
      "title": "Add OAuth token verifier middleware",
      "depends_on": [],
      "files": ["backend/auth/oauth.go", "backend/auth/oauth_test.go"],
      "instructions": "Implement JWT verification for Google OAuth tokens...",
      "acceptance_criteria": [
        "Validates issuer, audience, and expiry",
        "Returns 401 on malformed or expired tokens",
        "Unit tests cover valid, expired, and tampered tokens"
      ]
    }
  ]
}
```

### `state.json` Schema
```json
{
  "run_id": "20261227-120000-oauth-login",
  "status": "running",
  "pid": 48210,
  "started_at": "2026-12-27T16:40:00Z",
  "updated_at": "2026-12-27T16:42:15Z",
  "tasks": {
    "t1": {
      "status": "merged",
      "attempts": 1,
      "investigated": false,
      "worktree": null,
      "commit_sha": "a1b2c3d",
      "last_error": null
    }
  }
}
```
- **Run `status` enum:** `awaiting_approval` | `running` | `completed` | `partial_failure` | `aborted`
- **Task `status` enum:** `pending` | `running` | `verifying` | `investigating` | `reviewing` | `merged` | `blocked`

---

## 4. CLI Commands (`src/cli.ts`)
Installable as `pato` via `package.json` `bin`.

1. `pato plan "<prompt>" [--spec <file>] [--base <branch>] [--e2e-auto-heal | --no-e2e-auto-heal]` (the E2E flags apply when the plan is auto-approved)
   - Creates `.pato/runs/<run-id>/`, freezes `spec.md`, invokes `planner` role via its configured adapter.
   - Runs DAG validation (cycle check + auto-serialization of overlapping `files`).
   - Writes `tasks.json`, renders `plan.md`, initializes `state.json` with `status: "awaiting_approval"`.
   - Prints `plan.md` and the `run-id`, then exits `0`.
2. `pato replan <run-id> "<feedback>"`
   - Requires `status === "awaiting_approval"`.
   - Feeds existing `tasks.json` + user feedback back to `planner`, overwrites `tasks.json` and `plan.md`, prints updated plan, exits `0`.
3. `pato approve <run-id> [--foreground] [--e2e-auto-heal | --no-e2e-auto-heal]`
   - Re-validates `tasks.json` from disk (in case user edited it manually).
   - Creates `feat/<run-id>` branch from `base_branch` if not present.
   - Unless `--foreground` is passed, spawns `pato _daemon <run-id>` with `detached: true`, `stdio` redirected to `logs/daemon.log`, calls `child.unref()`, records `pid` in `state.json`, sets `status: "running"`, and exits `0`.
4. `pato status [<run-id>] [--json]`
   - Defaults to the most recent run if `<run-id>` is omitted.
   - Checks if `pid` is alive (`process.kill(pid, 0)`) and prints a clean table of task statuses, attempts, and errors.
5. `pato resume <run-id> [--foreground] [--e2e-auto-heal | --no-e2e-auto-heal]`
   - Resets any stale `running`/`verifying`/`investigating`/`reviewing` tasks (e.g., after a crash) back to `pending` while keeping `merged` tasks intact, then spawns `_daemon`.
6. `pato retry <run-id> <task-id> [--skip-review] [--foreground] [--e2e-auto-heal | --no-e2e-auto-heal]`
   - Resets a `blocked` task, unblocks its dependents, and restarts execution.
   - **E2E-only form:** `pato retry <run-id> [--skip-review] [--foreground] [--e2e-auto-heal | --no-e2e-auto-heal]` requires `status === "partial_failure"`, failed E2E gates, and every task `merged`. It resets no task and re-runs only the E2E stage (5.D) with a fresh healing budget. Multi-repo runs keep passes whose verified feature-branch SHA, `e2e_gates`, and `worktree_setup` are unchanged. `--skip-review` applies to this activation's E2E fixes.
7. `pato abort <run-id>`
   - Kills active daemon PID if alive, marks `state.json` as `aborted`, and cleans up active worktrees.
8. `pato logs [<run-id>] [options]`
   - Inspects the agent JSONL logs (`planner`, `builder`, `investigator`, `reviewer`) and the plain-text `daemon.log` under `<run-id>/logs/`. Gate logs (`gate.<attempt>.jsonl` or `<task-id>.gate.<attempt>.jsonl`) are recognized by filename when present; the current runner does not write standalone gate JSONL files, so they are normally absent.
   - **Target resolution:** `<run-id>` accepts a full run ID or a short hash prefix (4+ hex characters), resolved through the same `loadRunByInput` path as `pato status` and `pato show` (unknown, too-short, and ambiguous prefixes produce the same clear errors). When omitted, the most recent *active* run (`planning`, `awaiting_approval`, `running`, `partial_failure`) is used, falling back to the most recent run overall.
   - **Filtering:** `--role/-r <planner|builder|investigator|reviewer|gate|daemon>` selects one stage; `--daemon` is shorthand for `--role daemon` (combining it with a different `--role` is an error); `--task/-t <task-id>` selects one task. Without either filter, all logs print in chronological stage order (planner → task logs in `tasks.json` order by attempt and stage → run-level gate → daemon), each preceded by a header such as `=== planner ===`, `=== builder: <task> ===`, or `=== daemon ===`.
   - **Discovery:** `--list/-l` prints a table of ROLE, TASK, FORMAT, SIZE, MODIFIED, and PATH without printing contents. `--path` prints only the matching absolute paths, one per line, for piping to an editor or pager. Both modes reject `--raw`, `--verbose`, and `--tail`, and `--list` cannot be combined with `--path` or `--follow`.
   - **Format:** the format is detected from the extension. `.jsonl` agent logs are pretty-printed as a concise timeline (timestamps, assistant messages, compact tool-call summaries, errors); streaming deltas are collapsed and malformed lines are shown as plain text instead of aborting. `--verbose/-v` adds full tool arguments, outputs, and metadata. `.log` files pass through as plain text.
   - `--raw` prints file contents unmodified (no headers, no ANSI styling), suitable for `jq`, `grep`, or `less`. Multiple files are emitted back to back with no separator, so a file without a trailing newline is followed directly by the next file's output.
   - **Streaming:** `--follow/-f` streams new output as it is appended, buffering partial trailing lines until complete. It stops when the target task or run finishes, or exits `0` on SIGINT/SIGTERM.
   - `--tail/-n <lines>` keeps only the last N rendered entries (pretty JSONL) or lines (raw/plain text) per log; `0` shows none, and negative or non-integer values are rejected.
   - ANSI colors are used only when stdout is a TTY and `NO_COLOR` is unset.
   - **No-match behavior (per mode):** with no log files at all and no filter, the default and `--list` modes print `No log files found for run "<run-id>".` and exit `0`. With a filter that matches nothing, the default and `--list` modes exit `1` with an error naming the filter. `--path` always exits `1` when nothing matches. `--follow` prints whatever exists and then keeps waiting for matching files until the target finishes (it exits `0` without output if the target is already finished).
9. `pato _daemon <run-id>` (Internal)
   - Executes `runOrchestrator()` in the foreground until all tasks are `merged` or `blocked`, runs `e2e_gates` if all tasks merged, updates final `state.json`, clears `pid`, and exits.

---

## 5. Engine Mechanics

### A. `AgentAdapter` Interface (`src/engine/adapters/types.ts`)
```typescript
export interface AgentRunOptions {
  cwd: string;
  model: string;
  tools: string[];
  systemPrompt: string;
  prompt: string;
  maxTurns: number;
  idleTimeoutSec: number;
  logPath: string;
}

export interface AgentRunResult {
  rawOutput: string;
  exitCode: number;
  timedOut: boolean;
}

export interface AgentAdapter {
  name: string;
  run(opts: AgentRunOptions): Promise<AgentRunResult>;
}
```
- **`PiAdapter` (`src/engine/adapters/pi.ts`):** Spawns `pi -p "<prompt>" --mode json --model <model>` (passing tool restrictions and max turns per Pi CLI flags). Streams stdout/stderr to `opts.logPath`. Enforces `idleTimeoutSec` (`SIGTERM`, then `SIGKILL` after 5s).
- **Structured Output Parsing:** A shared helper extracts JSON from `rawOutput` (supporting fenced ```json blocks) and validates it against the role's Zod schema.

### B. DAG Validation & Overlap Serialization (`src/engine/dag.ts`)
- Validate all `depends_on` IDs exist.
- Detect cycles using Kahn's algorithm or DFS; throw a clear error if cyclic.
- **File-overlap prevention:** If two tasks `A` and `B` share any path in `files` and neither is an ancestor of the other, automatically inject a dependency edge (`B.depends_on.push(A.id)` based on array order) and note the auto-serialization in `plan.md`.

### C. Per-Task Execution Lifecycle (`src/engine/runner.ts`)
Bounded by `agentSem` (10) and `gateSem` (4):
1. **Setup:** Create git worktree at `<worktree_root>/<run-id>-<task-id>` checked out from `feat/<run-id>`. Run `worktree_setup` commands if configured.
2. **Build & Gate Loop:**
   - Run `builder` via its configured adapter with `spec.md`, task instructions, acceptance criteria, and repo `context_files`.
   - Acquire `gateSem`. Determine changed files via `git diff --name-only` (including untracked files). Match against `.pato/gates.yaml` globs using `picomatch` and execute matching commands. Release `gateSem`.
   - If any gate exits non-zero, feed truncated `stderr`/`stdout` back to `builder` up to `builder.max_retries`.
3. **Investigator Escalation (on retry exhaustion):**
   - Set task status to `investigating`.
   - Spawn read-only `investigator` with task spec, `git diff`, and failing gate output.
   - Expected JSON output: `{ "action": "steer" | "block", "root_cause": string, "guidance": string }`.
   - If `steer`: run `builder` for **1 final steered attempt** with `guidance`, then re-run gates.
   - If `block` (or steered attempt fails): mark task `blocked`, keep worktree intact for manual inspection, propagate `blocked` to downstream dependents.
4. **Adversarial Review:**
   - Set task status to `reviewing`.
   - Spawn read-only `reviewer` with `git diff` and `acceptance_criteria`.
   - Expected JSON output: `{ "approved": boolean, "issues": string[] }`.
   - If not approved, feed `issues` back to `builder` (if retries remain) or escalate to `investigator`.
5. **Serialized Merge (`mergeLock`):**
   - Stage and commit changes in the worktree (`feat(<task-id>): <title>`).
   - Acquire `mergeLock` (1 permit).
   - Rebase worktree branch onto latest `feat/<run-id>`, fast-forward/merge `feat/<run-id>`, record `commit_sha`, remove worktree, and release `mergeLock`.

### D. Final E2E Gates & Auto-Heal (`src/engine/runner.ts`, `src/engine/e2e-heal.ts`)
Runs once all tasks are `merged`, serially per repository:
1. **Baseline:** Run `worktree_setup` and `e2e_gates` in a detached linked worktree of the pinned `feature_branch` SHA. A pass calls no agent, and neither do infrastructure/setup errors or a failure with `e2e_auto_heal: false`.
2. **Heal:** In an owned `pato/<run-id>/e2e-heal-*` worktree, `builder` fixes the failure with full-plan context. Matching path-scoped `gates`, then all `e2e_gates`, then `reviewer` must pass.
3. **Escalation:** After `1 + builder.max_retries` attempts, `investigator` runs once and may `steer` up to `investigator.max_steered_attempts` more attempts; otherwise healing is `exhausted`. Task state is never modified.
4. **Publish:** Fast-forward `feature_branch` to the verified commit under the repo's merge lock. Publication fails on branch drift or a dirty checkout of that branch. Heal worktrees and branches are then removed; logs are kept.

The run is `completed` only if no repository's E2E gates failed; otherwise it is `partial_failure`.

---

## 6. Role System Prompts (`src/prompts.ts`)
- **Planner:** *"You are a senior software architect. Inspect the repository (read-only) and decompose the provided specification into small, independent tasks (1-3 files each). Output ONLY valid JSON matching the `TasksFile` schema. Every task must have concrete `files` and testable `acceptance_criteria`."*
- **Builder:** *"You are a focused implementation engineer. Complete ONLY the assigned task in this worktree. Follow repo instructions (`AGENTS.md`). Do not modify unrelated files. Ensure all acceptance criteria are met."*
- **Investigator:** *"You are a staff debugging engineer. The builder failed verification gates. Inspect the diff, error logs, and codebase (read-only) to find the root cause. Output ONLY valid JSON: `{ \"action\": \"steer\" | \"block\", \"root_cause\": \"...\", \"guidance\": \"...\" }`. Use `block` only if the task spec is impossible or missing an external dependency."*
- **Reviewer:** *"You are a strict adversarial code reviewer. Inspect the git diff against the task's acceptance criteria. Output ONLY valid JSON: `{ \"approved\": true | false, \"issues\": [\"...\"] }`. Reject if any acceptance criterion is unmet or obvious bugs exist."*

---

## 7. Thin Pi Extension (`extensions/pi/index.ts`)
Registers `/pato` in Pi so it works identically in terminal Pi and Paseo:
- Forwards subcommands (`plan`, `replan`, `approve`, `status`, `resume`, `abort`) directly to `execFileSync("pato", args, { cwd: process.cwd(), encoding: "utf-8" })`.
- Returns stdout cleanly to the Pi chat, or formatted stderr on non-zero exit.

---

## 8. Phased Implementation Plan & Acceptance Criteria

Build and verify each phase sequentially. Do not proceed to the next phase until `bun test` passes for the current phase.

### Phase 1: Foundation, Schemas, Config & DAG
- Initialize Bun + TypeScript project (`package.json`, `tsconfig.json`, dependencies).
- Implement `src/schemas.ts`, `src/config.ts`, and `src/engine/dag.ts`.
- **Acceptance Criteria:**
  - `config.ts` merges global `~/.config/pato/config.yaml` with repo `.pato/gates.yaml`, resolves per-role `harness` fallbacks from `defaults.harness`, and applies sensible defaults when either file is missing.
  - `dag.ts` detects cycles, rejects missing dependencies, and auto-serializes tasks with overlapping `files`.
  - Unit tests in `tests/config.test.ts` and `tests/dag.test.ts` pass via `bun test`.

### Phase 2: Git Worktrees & Path-Scoped Gates
- Implement `src/engine/git.ts` and `src/engine/gates.ts`.
- **Acceptance Criteria:**
  - `git.ts` creates/removes worktrees, runs `worktree_setup`, commits changes, and performs serialized rebase/merge into `feat/<run-id>` in a real temporary git repo during tests.
  - `gates.ts` matches changed file paths against glob patterns and executes only matching commands, capturing stdout/stderr and exit codes.
  - Unit tests in `tests/git.test.ts` and `tests/gates.test.ts` pass via `bun test`.

### Phase 3: Agent Adapter, Prompts & Runner Loop
- Implement `src/prompts.ts`, `src/engine/adapters/{types,pi,index}.ts`, and `src/engine/runner.ts`.
- **Acceptance Criteria:**
  - `PiAdapter` enforces `idleTimeoutSec`, writes JSONL logs, and parses structured JSON outputs.
  - `runner.ts` accepts any `AgentAdapter` via the registry (making mock adapters trivial in tests), enforces concurrency semaphores, atomic `state.json` writes, retry loops, Investigator `steer`/`block` escalation, downstream block propagation, and Reviewer approval.
  - Integration tests in `tests/runner.test.ts` (using a mock `AgentAdapter` + temp git repo) verify: happy path parallel merge, gate retry -> Investigator steer -> merge, and Investigator block -> downstream block propagation.

### Phase 4: CLI Entrypoint & Thin Pi Extension
- Implement `src/cli.ts` and `extensions/pi/index.ts`.
- **Acceptance Criteria:**
  - All CLI commands (`plan`, `replan`, `approve`, `status`, `resume`, `abort`, `_daemon`) work end-to-end.
  - `approve` detaches `_daemon`, writes PID to `state.json`, and exits immediately.
  - `status` accurately reports live vs. exited daemon state.
  - `extensions/pi/index.ts` exports the thin `/pato` command wrapper.
  - Full `bun test` suite passes with zero TypeScript errors (`bunx tsc --noEmit`).
