# pato

```text
  __
<(o )___
 ( ._> /
  `---'
```

**pato** (Parallel Agent Task Orchestrator) is an agent-agnostic, multi-agent orchestrator
written in TypeScript on [Bun](https://bun.sh). You give it a feature request; a read-only
planner agent turns it into a dependency graph of tasks (`tasks.json`), you approve the plan,
and then builder agents implement independent tasks in parallel, each in its own git worktree.
Every task is verified by path-scoped gates, reviewed, and merged into a single feature branch,
which can then be pushed and turned into a GitHub pull request.

Key properties:

- **Plan-gate human approval.** Nothing executes until you run `pato approve`.
- **Detached execution.** Approving spawns a background daemon, so you can close the terminal.
- **Worktree isolation.** Builders work in isolated `git worktree`s; merges are serialized.
- **Best-effort with escalation.** A failing task is diagnosed by an investigator agent and
  either retried once or marked `blocked` while independent tasks continue.

The detailed engine and file-format specification lives in [`SPEC.md`](./SPEC.md).

---

## Requirements

Prebuilt standalone binaries (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) do not need
Bun at runtime.

| Requirement | Needed for |
| --- | --- |
| [Bun](https://bun.sh) | Running from source, building binaries, and running the test suite |
| `git` | Every run (worktrees, branches, merges) |
| The `pi` agent CLI on `PATH` | The default agent harness (`defaults.harness: "pi"`) |
| [`gh`](https://cli.github.com) (GitHub CLI), authenticated | `pato pr` and `pato pr merge` only (see [Pull requests](#pull-requests-pato-pr)) |

## Installation

Install a prebuilt binary from [GitHub Releases](https://github.com/robby-barton/pato/releases):

```bash
curl -fsSL https://raw.githubusercontent.com/robby-barton/pato/master/install.sh | sh
```

Each release ships a standalone binary with the web UI embedded. The installer verifies its SHA-256
checksum and installs the latest stable release to `~/.local/bin/pato`. Pass options after `sh -s --`:

| Option | Effect |
| --- | --- |
| `--unstable` | Install the rolling unstable prerelease (cannot be combined with `--version`). |
| `--version <tag>` | Install a specific release tag, e.g. `v0.1.0`. |
| `--install-dir <dir>` | Install into `<dir>` instead of `~/.local/bin`. |

```bash
curl -fsSL https://raw.githubusercontent.com/robby-barton/pato/master/install.sh | sh -s -- --unstable
```

Verify the install:

```bash
pato --help          # grouped overview of all commands
pato help plan       # detailed help for one command
```

### From source

Running from source requires Bun.

```bash
git clone https://github.com/robby-barton/pato.git
cd pato
bun install
bun run ui:build  # web UI for `pato ui`
bun link          # makes the `pato` command available on your PATH
```

Without linking, run the CLI directly with `bun /path/to/pato/src/cli.ts <command>`. Alternatively,
`bun run install:local` builds a standalone binary from the checkout, installs it to `~/.local/bin`,
and restarts a running `pato ui` server.

## Configuration and file locations

| What | Default location | Override |
| --- | --- | --- |
| Global config (roles, harness, models, concurrency) | `${XDG_CONFIG_HOME:-~/.config}/pato/config.yaml` | `PATO_GLOBAL_CONFIG=<path>` |
| Repo-local gates config | `<repo>/.pato/gates.yaml` | `PATO_GATES_CONFIG=<path>` |
| State directory (holds `runs/`, `pato ui` files, and `discussions/`) | `${XDG_STATE_HOME:-~/.local/state}/pato` | `PATO_STATE_DIR=<dir>` (does not move `runs/`) |
| Runs directory (all run state and logs) | `${XDG_STATE_HOME:-~/.local/state}/pato/runs` | `PATO_RUNS_DIR=<dir>`, or `engine.runs_dir` in the global config |
| `pato ui` server metadata and log | `ui.json` and `ui.log` in the state directory | `PATO_STATE_DIR=<dir>` |
| Discussions | `discussions/` in the state directory | `PATO_DISCUSSIONS_DIR=<dir>` |
| Web Push keys and subscriptions | `push-vapid.json` and `push-subscriptions.json` in `${XDG_CONFIG_HOME:-~/.config}/pato`, alongside the default `config.yaml` | `XDG_CONFIG_HOME` (not `PATO_GLOBAL_CONFIG`) |
| Task worktrees | `/tmp/pato-worktrees` | `engine.worktree_root` in the global config |

The runs directory is resolved in this order: `PATO_RUNS_DIR`, then `engine.runs_dir` from the
global config (a relative path is relative to the config file's directory), then the XDG default.
Runs are shared across repositories; each run records its own `repo_root`.

Other override environment variables:

| Variable | Effect |
| --- | --- |
| `PATO_UI_STATIC_DIR` | Directory `pato ui` serves the web UI from, instead of the embedded or `dist/ui` build. |
| `PATO_INSTALL_DIR` | Install directory for `install.sh` and `bun run install:local`. |
| `PATO_REPO` | GitHub repository used by `install.sh` and `pato upgrade` (default: `robby-barton/pato`). |
| `PATO_RELEASE_BASE_URL` | Release download base URL for `install.sh` and `pato upgrade`. |
| `PATO_GITHUB_API_URL` | GitHub API base URL for `pato upgrade`. |

Minimal global config (all keys are optional; these are the defaults):

```yaml
engine:
  max_concurrent_agents: 10
  max_concurrent_gates: 4
  auto_approve: false   # true: execute plans without waiting for `pato approve`
  auto_pr: false        # true: open PRs on completion for repos with valid GitHub remotes
  e2e_auto_heal: true   # false: report failing final E2E gates without agent healing
  worktree_root: "/tmp/pato-worktrees"
  # runs_dir: "~/.local/state/pato/runs"

defaults:
  harness: "pi"
  max_turns: 25
  idle_timeout_sec: 180
  context_files: ["AGENTS.md"]

roles:
  planner:
    model: "openrouter/anthropic/claude-sonnet-4"
    tools: ["read", "grep", "find"]
    max_turns: 20
    # thinking: "high"    # off|minimal|low|medium|high|xhigh|max; unset by default
    # mcp_tools: []       # MCP tools to allow; when empty, MCP is disabled
  builder:
    model: "openrouter/openai/gpt-4.1-mini"
    tools: ["read", "write", "edit", "bash"]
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

# Named sets of repositories for `pato plan --workspace <name>` (alias: path).
# workspaces:
#   shop:
#     api: "~/code/shop-api"
#     web: "~/code/shop-web"

# Directories whose immediate subdirectories `pato ui` scans for git repositories.
# repo_roots: ["~/code"]
```

Every role accepts `thinking` and `mcp_tools`. Relative paths in `workspaces` and `repo_roots` are
relative to the config file's directory.

Repo-local gates (`<repo>/.pato/gates.yaml`) define the setup and path-scoped verification
commands that run against each builder's changes, plus the final `e2e_gates`
(see [Final E2E gates and auto-heal](#final-e2e-gates-and-auto-heal)).

## Quick start

```bash
cd ~/code/my-repo
pato plan "Add OAuth login with GitHub" --foreground   # blocks until tasks.json + plan.md are written
pato show <run-id>                                     # re-read the plan
pato approve <run-id>                                  # starts the background daemon
pato status                                            # live task table for the active run
pato logs -f                                           # stream the active run's agent and daemon logs
```

`--foreground` makes `pato plan` wait until the planner has finished, so the run reaches
`awaiting_approval` before the command returns and `pato show` and `pato approve` work right away.
Without `--foreground`, planning runs in the background: `pato plan` returns while the run is still
`planning`, and `plan.md` does not exist yet. In that case, wait until `pato status <run-id>` reports
`awaiting_approval` before running `pato show` or `pato approve`.

Once the run has completed, pick one of two alternative workflows:

- **Merge locally:** `pato merge <run-id>` merges the feature branch into the base branch and
  deletes the local feature branch afterwards. Add `--keep-branch` to keep it. If the base branch
  has moved and the merge conflicts, add `--resolve` to resolve the conflicts and re-run the gates
  before merging (see [Merge conflicts](#merge-conflicts-pato-merge---resolve)).
- **Open pull requests:** `pato pr <run-id>` pushes each feature branch and opens a GitHub pull
  request for it. It needs the local feature branches, so do not run `pato merge` (without
  `--keep-branch`) first. See [Pull requests](#pull-requests-pato-pr).

```bash
pato merge <run-id> --keep-branch       # local merge; keeps the feature branch
pato pr <run-id>                        # or: open pull requests instead of merging
```

## Run IDs

Run IDs look like `YYYYMMDD-HHMMSS-<slug>`. Every command that takes `<run-id>` accepts either
the full ID or a **short hash prefix** of at least 4 hexadecimal characters (case-insensitive),
e.g. `pato status 7ee25a7`. Unknown, too-short, and ambiguous prefixes are rejected with a
clear error listing candidate runs.

## Command reference

| Command | Purpose |
| --- | --- |
| `pato plan ["<prompt>"] [--spec <file>] [--base <branch>] [--workspace <name>] [--repo <alias=path>...] [--foreground] [--auto-approve \| --no-auto-approve] [--e2e-auto-heal \| --no-e2e-auto-heal] [--auto-pr \| --no-auto-pr]` | Generate a task DAG and `plan.md` for review (needs a prompt, `--spec`, or both) |
| `pato replan <run-id> "<feedback>"` | Revise an `awaiting_approval` plan with feedback |
| `pato approve <run-id> [--foreground] [--e2e-auto-heal \| --no-e2e-auto-heal] [--auto-pr \| --no-auto-pr]` | Approve the plan and start the daemon (`--foreground` blocks instead) |
| `pato list [--here] [--json]` | List runs, newest first |
| `pato status [<run-id>] [--all] [--json]` | Show run and task statuses (bare form: the active run in this repo) |
| `pato show <run-id>` | Print the generated `plan.md` |
| `pato logs [<run-id>] [options]` | Inspect agent and daemon logs (see below) |
| `pato ui [status\|stop\|logs] [--port <number>] [--host <addr>] [-f, --foreground]` | Start and manage the local web UI and API server (see [below](#web-ui-and-discussions-pato-ui)) |
| `pato resume <run-id> [--foreground] [--e2e-auto-heal \| --no-e2e-auto-heal] [--auto-pr \| --no-auto-pr]` | Reset stale tasks and restart the daemon |
| `pato retry <run-id> <task-id> [--skip-review] [--foreground] [--e2e-auto-heal \| --no-e2e-auto-heal] [--auto-pr \| --no-auto-pr]` | Retry a blocked task |
| `pato retry <run-id> [--skip-review] [--foreground] [--e2e-auto-heal \| --no-e2e-auto-heal] [--auto-pr \| --no-auto-pr]` | Re-run only the failed final E2E gates |
| `pato merge <run-id> [--squash] [--resolve] [--message <msg>] [--keep-branch]` | Merge the feature branch into the base branch and clean up (`--resolve` handles conflicts) |
| `pato sync <run-id> [options]` | Update feature branches with their base branches (see below) |
| `pato pr <run-id> [--draft] [--title <title>] [--remote <name>] [--dry-run]` | Push feature branches and open GitHub pull requests |
| `pato pr merge <run-id> [--squash\|--merge\|--rebase] [--delete-branch\|--no-delete-branch] [--admin] [--remote <name>]` | Merge the run's pull requests on GitHub and mark the run merged (see [below](#pull-requests-pato-pr)) |
| `pato abort <run-id>` | Stop the daemon and clean up worktrees |
| `pato prune [options]` | Remove finished runs, their logs, worktrees, and `pato/*` branches (see below) |
| `pato upgrade [--stable \| --unstable \| --version <tag>] [--check] [--force]` | Update the pato binary from GitHub Releases (see [below](#upgrading-pato-upgrade)) |
| `pato version [--json]` | Print the pato version, release channel, and build commit |
| `pato help [<command>]` | Show the command overview, or detailed help for one command |

Global options: `--max-agents <n>`, `--max-gates <n>`, `--thinking <off|minimal|low|medium|high|xhigh|max>`,
`-h, --help`, and `-v, --version`.

`pato plan --auto-approve` starts execution as soon as planning succeeds, without `pato approve`: in
this terminal with `--foreground`, otherwise in the background daemon. Set `engine.auto_approve: true`
in the global config to make that the default for every plan (single-repo runs can override it in
`.pato/gates.yaml`), and use `--no-auto-approve` to review one plan first. A failed or aborted
planning run is never approved, and `pato replan` always waits for approval.

With `engine.auto_pr: true`, a run that completes opens pull requests for the repositories it changed
that have a valid GitHub remote, as [`pato pr`](#pull-requests-pato-pr) would. `pato plan --auto-pr`
or `--no-auto-pr` records the choice with the plan, overriding the config even when it is approved
later; the same flags on `approve`, `resume`, and `retry` apply to that invocation only.

As with `git`, help comes in two levels, and it is the authoritative, up-to-date usage text:

- `pato`, `pato --help`, `pato -h`, or `pato help` prints a compact overview: the commands grouped by
  purpose with a one-line summary each, plus the global options.
- `pato help <command>`, `pato <command> --help`, or `pato <command> -h` prints that command's usage,
  description, options with their defaults, and examples. It exits `0` without running the command,
  so no `<run-id>` or other argument is required.

`pato help <unknown>` exits `1` and lists the valid commands.

```bash
pato help                 # overview of all commands
pato help sync            # options and examples for `pato sync`
pato prune --help         # same kind of page for `pato prune`; nothing is removed
```

### Final E2E gates and auto-heal

Once every task has merged, pato runs each repository's `e2e_gates` (after `worktree_setup`) in an
isolated worktree of its feature branch. If a gate fails, auto-heal (on by default) repairs it:

1. A builder, given the whole plan, fixes the failure in a separate worktree. The matching
   path-scoped `gates`, all `e2e_gates`, and the reviewer must pass.
2. Failures are fed back for up to `builder.max_retries` retries, then an investigator either steers
   up to `investigator.max_steered_attempts` more attempts or blocks.
3. A passing fix is published to the feature branch by fast-forward only. Publication fails if the
   branch moved, or if your checkout is on it with uncommitted changes.

Each repository of a multi-repo run heals separately. Setup and Git errors fail without calling an
agent. `pato status` shows healing progress, and `pato logs` shows the E2E logs.

`engine.e2e_auto_heal` is resolved per repository: global config, then `.pato/gates.yaml`, then the
`--e2e-auto-heal` / `--no-e2e-auto-heal` flag, which applies to that invocation only. When disabled,
the gates still run and failures are reported.

```yaml
# <repo>/.pato/gates.yaml
engine:
  e2e_auto_heal: false
e2e_gates:
  - "bun run test:e2e"
```

`pato retry <run-id>` (no task ID) re-runs the gates, with a fresh healing budget, for a
`partial_failure` run whose E2E gates failed and whose tasks are all merged. No task is reset.
Multi-repo runs skip repositories whose earlier pass is still current. `--skip-review` skips the
reviewer for fixes made during that retry.

```bash
pato retry <run-id>                                    # re-run and auto-heal in the background
pato retry <run-id> --foreground --no-e2e-auto-heal    # only re-check the gates
```

### Merge conflicts (`pato merge --resolve`)

Without `--resolve`, a conflicting `pato merge` rolls the repository back to its pre-merge state and
suggests `pato sync <run-id>` or `pato merge --resolve <run-id>`.

In a multi-repo run, repositories merged before the conflicting one stay merged. The hint then
suggests `pato sync <run-id> --repo <alias>` and a manual merge. `pato merge --resolve <run-id>` can
also finish the run, but only while every repository has a feature branch: unless `--keep-branch`
kept them, first restore the deleted branches with the `git branch` commands printed in the hint.

With `--resolve`, `pato merge` first checks every repository of the run for conflicts, before any
base branch is changed. Each conflicting feature branch is rebased onto its base branch in an
isolated temporary worktree, where the AI resolver fixes the conflicts and the repository's
`.pato/gates.yaml` gates must pass. The merge then proceeds as usual, so `--resolve` works with
`--squash`, `--keep-branch`, `--message`, and multi-repo runs. Repositories without conflicts are
merged as they are. A squash that would add nothing (for example, when a conflict is resolved by
keeping the base version) creates no commit and records the base branch head. Working trees must be
clean; if a conflicting repository's checkout is on the
feature branch, it is switched to the base branch for the sync (and switched back on failure).

If resolution or gate verification fails in any repository, no base branch is merged, feature
branches already rebased by this command are restored, the run is left unmerged, and the error names
the failed repository. Agent and sync logs are available through `pato logs`.

```bash
pato merge <run-id> --resolve             # resolve conflicts, verify, then merge
pato merge <run-id> --resolve --squash    # same, landing a single squash commit
```

### Syncing branches (`pato sync`)

`pato sync` brings a run's feature branches up to date with their base branches without merging
them. It works in an isolated temporary worktree, so your checkout never holds conflict state, and a
branch moves only after conflict resolution and gates succeed; otherwise it is left unchanged.
Branches that already contain their base branch are reported as up to date and skipped. Nothing is
pushed.

| Flag | Effect |
| --- | --- |
| `--strategy <rebase\|merge>` | How to bring in the base branch (default: `rebase`). |
| `--repo <alias>` | Sync only one repository of a multi-repo run. |
| `--no-resolve` | Don't invoke the AI resolver; abort on conflicts and list the conflicted files. |
| `--no-gates` | Skip re-running `.pato/gates.yaml` after syncing. |
| `--dry-run`, `-n` | Report whether each repository is behind or would conflict, without changing branches. |
| `--json` | Print per-repository status (`up_to_date`, `synced`, `resolved`, `conflict`, `failed`), resolved files, and gate results. |

**Guardrails.** Runs that are `planning`, `running`, `building`, or `reviewing`, that have an active
task, or that have a live daemon or agent process are refused. A feature branch that is checked out
(or being rebased) in any worktree is not updated; switch that checkout to another branch first.

After conflicts are resolved, or after any sync that changed a branch, the repository's gates are
re-run in the temporary worktree (unless `--no-gates`). The command exits `1` if any repository ends
in `conflict` or `failed`. Results are appended to the run's `logs/sync.log` (except for dry runs),
which `pato logs` shows along with the resolver's agent logs.

```bash
pato sync <run-id> --dry-run              # would anything conflict?
pato sync <run-id>                        # rebase, resolving conflicts if needed
pato sync <run-id> --strategy merge --repo api
```

### Pull requests (`pato pr`)

`pato pr` requires `gh` on `PATH` and a login for every GitHub host the run pushes to
(`gh auth login --hostname <host>`). Preflight checks run before anything is pushed: the run must
be `completed`, each feature branch must exist locally, and each repository's remote must be a
GitHub remote. Use `--dry-run` to print the planned pushes and PR titles without pushing; a dry run
does not call `gh` and does not require a login.

`pato pr merge <run-id>` merges the pull requests of a `completed` run on GitHub. Every pull request
is found and checked before any is merged: each open one needs all of its required checks to have
completed and passed, and a pull request closed without merging stops the command. Pull requests
already merged on GitHub are reconciled instead of merged again, so rerunning after a partial
failure is safe. Pato then fetches the result, cleans up the run's worktrees, and marks the run
`merged`. Your local base branch is not updated.

| Flag | Effect |
| --- | --- |
| `--squash`, `--merge`, `--rebase` | Merge strategy; pick at most one (default: `--squash`). |
| `--delete-branch` / `--no-delete-branch` | Delete (default) or keep the feature branches. For a pull request already merged on GitHub, only the local branch is deleted. |
| `--admin` | Pass `--admin` to `gh pr merge` to bypass review rulesets. Required checks must still pass. |
| `--remote <name>` | GitHub git remote (default: `origin`). |

```bash
pato pr <run-id>                                          # push and open pull requests
pato pr merge <run-id>                                    # squash-merge once required checks pass
pato pr merge <run-id> --rebase --no-delete-branch
```

### Pruning finished runs (`pato prune`)

`pato prune` removes finished runs: their task worktrees, their local `pato/<run-id>/*` branches and
`refs/pato/<run-id>/*` refs, and their state and log directory. The runs directory is shared, so it
covers runs from **every repository**, not just the current one. Preview with `--dry-run` first.

**Default scope.** Only `merged` runs (completed and merged with `pato merge` or `pato pr merge`) and
`aborted` runs. `failed` runs (`planning_failed`, `partial_failure`) need `--failed` or `--all`. Runs
that are `planning`, `awaiting_approval`, or `running`, `completed` runs not yet merged, and any run
with a live agent or daemon process are never pruned. A run whose pull requests were merged on GitHub
stays `completed` until `pato pr merge <run-id>` reconciles it to `merged`, which makes it prunable.

| Flag | Effect |
| --- | --- |
| `--failed` | Also prune failed runs. |
| `--all` | Prune all terminal runs: merged, aborted, and failed. |
| `--older-than <duration>` | Only runs that finished longer ago than this, e.g. `30m`, `24h`, `7d`, `4w` (`s` is also accepted). |
| `--keep <N>` | Keep the N most recent matching runs (applied after the status and age filters). |
| `--orphans` | Also remove state directories with a missing or invalid `state.json`, and `pato/*` worktrees, branches, and refs that no surviving run owns (in repositories recorded by known runs, plus the current one). |
| `--dry-run`, `-n` | Print what would be removed and the estimated disk space, without changing anything. |
| `--keep-branches` | Remove state, logs, and worktrees, but keep local branches. |
| `--force`, `-f` | Also delete unmerged branches of failed runs and orphans, and skip the confirmation prompt. |
| `--json` | Print a machine-readable summary (runs, worktrees, branches, warnings, bytes). Never prompts. |

**Safety.**

- On a terminal, `pato prune` shows the plan and asks before deleting. When stdin or stdout is not a
  terminal (scripts, CI, pipes), and with `--json`, it **proceeds without asking**.
- Branches of merged and aborted runs are deleted even if unmerged. Branches of failed runs and
  orphans are deleted only if merged into `HEAD`, unless `--force` is passed. Use `--keep-branches`
  to keep them all. Feature branches (`feat/...`) are not touched.
- Uncommitted changes in a pruned run's worktrees are discarded.
- Runs and orphans are checked again right before removal, so one that becomes active while the
  prompt is open is kept.
- Primary checkouts, `main`/`master`, checked-out branches of retained worktrees, and everything owned
  by a surviving run are left alone.
- If a run's repository has been moved or deleted, its state and logs are still removed and a warning
  is printed.

When nothing matches, it prints `Nothing to prune.` and exits `0`.

```bash
pato prune --dry-run                 # preview merged and aborted runs
pato prune --older-than 7d --keep 5  # older than a week, but keep the 5 newest of those
pato prune --failed --force          # include failed runs and their unmerged branches
pato prune --all --orphans -f        # full cleanup without a prompt
pato prune --json -n | jq .summary   # scriptable preview
```

### Web UI and Discussions (`pato ui`)

`pato ui` starts a background server for the web UI and its HTTP API. It binds to `127.0.0.1:4242`
by default and has **no authentication or TLS**: anyone who can reach it can read your runs and act
on them, so only use `--host` to expose it on a network you trust.

```bash
pato ui                               # start in the background and print the URL
pato ui --host 0.0.0.0 --port 8080    # choose the bind address and port
pato ui --foreground                  # or -f: stay attached until Ctrl-C
pato ui status                        # is it running, and where?
pato ui logs -n 100                   # or --tail; shows the last 50 lines by default
pato ui stop
```

The web UI shows a run dashboard that updates live over server-sent events, with each run's tasks,
logs, and diffs. From it you can create a plan, approve, sync, merge, open and merge pull requests,
abort, and prune. It can be installed as a PWA, and you can optionally enable Web Push notifications
for plans awaiting review, runs ready to merge, failed runs, and chat replies. Browsers only allow
push on HTTPS or `localhost`, and iOS requires adding the app to the Home Screen first.

**Unified Discussions** (labelled **Chats** in the UI) are resumable, read-only `pi` chat sessions
that use the `planner` role's model. Each has one of three scopes:

- `general`: brainstorming with no repository or file access.
- `repo`: explores a repository that an existing run uses or that is under `repo_roots`.
- `run`: discusses one run from its **Chat** tab, with its spec, tasks, failures, and logs as context.

Discussions are stored outside run directories, so `pato prune` preserves them. A one-shot synthesis
turns a discussion into a `New Plan` prompt, or, for a run awaiting approval, into `Revise Plan`
feedback that you copy and run with `pato replan`.

### Upgrading (`pato upgrade`)

`pato upgrade` downloads the release binary for your platform, verifies its SHA-256 checksum,
replaces the running binary, and restarts a running background `pato ui` server. It targets the
`stable` channel, or stays on `unstable` if you installed the rolling unstable prerelease. Use one of
`--stable`, `--unstable`, or `--version <tag>` to choose explicitly.

```bash
pato upgrade                            # update on the current channel
pato upgrade --check                    # only report whether an update is available
pato upgrade --unstable                 # switch to the rolling unstable prerelease
pato upgrade --version v0.1.0 --force   # install a tag, even if already up to date
```

Homebrew installs are not replaced; update them with `brew upgrade pato`. Source checkouts support
only `--check`; update them with `git pull`, or install a binary with `bun run install:local`.

## `pato logs`

`pato logs` shows what the agents and the daemon did during a run, from the terminal. It reads
the log files under `<runs-dir>/<run-id>/logs/`:

| File | Contents |
| --- | --- |
| `daemon.log` | Plain-text daemon output for the run |
| `planner.jsonl` | Planner agent events |
| `<task-id>.builder.<attempt>.jsonl` | Builder agent events for a task attempt |
| `<task-id>.reviewer.<attempt>.jsonl` | Reviewer agent events for a task attempt |
| `<task-id>.investigator.<attempt>.jsonl` | Investigator agent events for a task attempt |
| `gate.<attempt>.jsonl` / `<task-id>.gate.<attempt>.jsonl` | Verification gate output, recognized by name **when present**. The current runner does not write standalone gate JSONL files, so these are usually absent. |
| `e2e.<repoKey>.<role>.a<N>.jsonl` | E2E auto-heal builder, reviewer, or investigator events (`.repair.jsonl`: output repair) |
| `e2e.<repoKey>.gate.a<N>.log` | Final E2E gate and healing verification output |
| `sync.log` | Plain-text branch sync and conflict resolution results from `pato sync` and `pato merge --resolve` (shown under an `=== other ===` header; `--role` cannot select it) |

Each file is classified by its name, and its format is chosen by its extension: `.jsonl` is an
agent event stream, and `.log` is plain text.

### Synopsis

```bash
pato logs [<run-id>] [options]
```

### Target resolution

- **`<run-id>` given** — a full run ID or a 4+ character short hash prefix, resolved exactly as in
  `pato status` and `pato show`. Unknown, too-short, and ambiguous prefixes produce the same errors.
- **`<run-id>` omitted** — pato picks the most recent **active** run (status `planning`,
  `awaiting_approval`, `running`, or `partial_failure`). If no run is active, it picks the most
  recent run overall. If there are no runs, the command fails with `No pato runs found in <dir>`.

```bash
pato logs              # the active run (or the most recent run)
pato logs 7ee25a7      # a specific run by short hash
```

### Filtering

| Flag | Effect |
| --- | --- |
| `--role <planner\|builder\|investigator\|reviewer\|gate\|daemon>`, `-r` | Only logs for that stage. |
| `--daemon` | Shorthand for `--role daemon`. Combining it with a different `--role` is an error. |
| `--task <task-id>`, `-t` | Only logs for that task. |

Filters combine (`-r builder -t api` shows only the `api` task's builder logs). What happens when
nothing matches depends on the mode; see [No matching logs](#no-matching-logs).

```bash
pato logs --daemon                  # daemon.log only
pato logs -r planner                # planner output only
pato logs -t api                    # every stage of the "api" task
pato logs -r builder -t api         # the builder log(s) for "api"
```

### Discovery

- **`--list`, `-l`** — a table of the matching log files, without printing their contents.
  Columns: `ROLE`, `TASK`, `FORMAT`, `SIZE`, `MODIFIED`, `PATH`.
- **`--path`** — prints only the absolute path of each matching log, one per line, with no headers
  or colors. Useful for piping to an editor or pager:

  ```bash
  pato logs -r builder -t api --path | xargs -r less
  ```

`--list` and `--path` cannot be combined with each other or with `--follow`, and they reject the
output-shaping flags `--raw`, `--verbose`, and `--tail`.

### No matching logs

Behavior when no log file matches, per mode:

| Mode | No log files exist, no filter | A filter matches nothing (`--role`, `--daemon`, or `--task`) |
| --- | --- | --- |
| Default (static) | Prints `No log files found for run "<run-id>".` and exits `0` | Exits `1` with `No log files match <filter> for run "<run-id>".` |
| `--list` | Prints the same `No log files found ...` line and exits `0` | Exits `1` with the same `No log files match ...` error |
| `--path` | Exits `1` with `No log files found for run "<run-id>".` | Exits `1` with the same `No log files match ...` error |
| `--follow` | Waits for log files to appear (see [Streaming](#streaming)) | Waits for matching log files to appear (see [Streaming](#streaming)) |

`--path` treats an empty result as an error because its output is meant for scripts, where an empty
list would silently do nothing. `--follow` never fails for lack of logs; it exits `0` once the target
finishes.

### Output and formatting

When no filter is given, all matching logs print in chronological stage order, each preceded by a
header:

```text
=== planner [openrouter/anthropic/claude-sonnet-4] ===
...
=== builder: api [openrouter/openai/gpt-4.1-mini] ===
...
=== reviewer: api [no model response] ===
...
=== daemon ===
...
```

If the same stage has several attempts for one task, headers include the attempt (for example
`=== builder: api (attempt 2) [openrouter/openai/gpt-4.1-mini] ===`).

**Model badges.** A `.jsonl` log's header names the model that actually served the session, as
reported by its assistant events (usually `provider/model`), or `[no model response]` when the log
records none. Plain-text `.log` headers and `--follow` headers have no badge. The header formatter
also defines `[actual: <actual> != requested: <requested>]` for a model that differs from the
configured role model, but `pato logs` does not currently pass it the configured model, so compare
the badge with your config to spot a mismatch.

**Pretty JSONL (default).** `.jsonl` agent logs are rendered as a short timeline, one entry per
line, with timestamps in your local time. Examples of what appears:

```text
=== builder: api [openrouter/openai/gpt-4.1-mini] ===
[10:02:00] assistant: Reading the file
[10:02:01] tool read src/api.ts
[10:02:02] tool bash bun test
[10:02:03] error: tool bash failed
  1 test failed
[10:02:04] error: agent stopped
```

- Assistant messages are shown as `assistant: ...`.
- Tool calls show the tool name and its key argument (for example the path or command). Long
  values are truncated.
- Tool failures and agent errors are shown as `error: ...`.
- Streaming `text_delta` events are collapsed, so you don't see every token.
- Lines that are not valid JSON (for example, a line that was still being written) are printed as
  they are instead of aborting the command.

**`--verbose`, `-v`.** Adds the full tool arguments (as indented JSON) and tool outputs under each
tool call, plus metadata. Use it when the one-line summary is not enough:

```text
[10:02:01] tool read src/api.ts
  {
    "path": "src/api.ts"
  }
[10:02:01] tool read done
  export const api = 1
[10:02:02] tool bash bun test
  {
    "command": "bun test"
  }
```

**Plain text (`.log`).** Files such as `daemon.log` are printed line by line under their header.

**`--raw`.** Prints each file's contents exactly as written on disk: no headers, no formatting, and no
ANSI colors. This is the mode for `jq`, `grep`, or `less`. When several files match, their contents
are written one after another with no separator, so a file that was still being written (no final
newline) runs into the next file's first line. Narrow the selection with `-r` or `-t` (or use
`--path`) when you need line-oriented output from one file:

```bash
pato logs -r planner --raw | jq -c 'select(.type == "message_end")'
pato logs -t api --raw | grep -i error
```

**Colors.** ANSI styling is used only when stdout is a terminal. It is disabled when output is
piped or redirected, when `NO_COLOR` is set to a non-empty value, and with `--raw`.

### Streaming

- **`--follow`, `-f`** — streams new output as it is appended. Partial trailing lines are held back
  until complete, so a half-written JSON line is never printed in pieces. Follow works with the
  same filters and formatting flags. Without a filter it follows the run's current or failed logs;
  with `--role` or `--task` it follows the matching logs. If matching log files do not exist yet,
  follow waits and picks them up when they appear. The command exits `0` when the target run or
  task finishes, and also on Ctrl-C (SIGINT) or SIGTERM. If you follow a target that has already
  finished, the command prints the existing output and returns immediately (with no output when
  there is nothing to print).
- **`--tail <lines>`, `-n`** — shows only the last N entries per log (pretty JSONL) or the last N
  lines (`--raw` and plain text). `-n 0` shows none of the content. Negative or non-integer values
  are rejected. `--tail` also applies when following, so `pato logs -f -n 20` starts from the last
  20 entries.

```bash
pato logs -f                     # follow the active run
pato logs -f -t api -n 50        # last 50 entries of the api task, then follow it
pato logs -n 5 --raw -r daemon   # last 5 lines of the daemon log
```

### Errors

Errors print to stderr with exit code `1`, for example:

- `Run "zzzz" not found`
- `Short hash prefix "7ee" is too short: short hash prefixes must be at least 4 hex characters`
- `Unknown log role "bogus". Allowed roles: ...`
- `--daemon conflicts with --role builder. Use one or the other.`
- `--tail must be a non-negative integer, got "-1"`
- `--list and --path cannot be used together`
- `No log files match --role gate for run "<run-id>".`

A log that cannot be read is reported as a warning on stderr, and the other logs still print.
Missing or empty files are handled without crashing.

## Development

```bash
bun run lint        # biome check . (lint, formatting, and import order; no writes)
bun run lint:fix    # biome check --write . (apply safe fixes)
bun run format      # biome format --write . (formatting only)
bun run typecheck   # tsc --noEmit
bun test            # full test suite

bun run ui:dev         # Vite dev server for web/; proxies /api to `pato ui` on 127.0.0.1:4242
bun run ui:build       # build the web UI into dist/ui
bun run ui:typecheck   # type-check web/
bun run build:binary   # build a standalone binary with the web UI embedded (dist/pato)
bun run install:local  # build and install the binary, then restart a running `pato ui`
```

Source layout:

- `src/cli.ts`: CLI entrypoint and command handlers, plus the detached `_daemon`.
- `src/cli/help.ts`: command metadata and help formatting.
- `src/commands/`: the `pato upgrade` command.
- `src/engine/`: planner, runner, adapters, gates, git, sync, prune, PRs, and the `logs-*` modules.
- `src/discussions/`: Unified Discussions storage, context, runner, and synthesis.
- `src/ui/`: the `pato ui` server, HTTP API, lifecycle, live events, and Web Push.
- `src/upgrade/`: release lookup and binary replacement for `pato upgrade`.
- `src/utils/`: shared helpers.
- `src/version.ts`: version and build metadata.
- `web/`: the React web UI, built with Vite.
- `scripts/`: standalone binary build and local install.
- `install.sh`: prebuilt binary installer.
- `extensions/pi/`: a thin Pi extension that exposes pato subcommands in Pi.
