import { afterEach, describe, expect, jest, test } from "bun:test";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fetchE2eLog } from "../lib/api.ts";
import type {
  E2eGatesState,
  PrChecksStatus,
  RunPrChecksResponse,
  SyncState,
  UiLogSummary,
  UiRunDetail,
  UiTaskItem,
} from "../lib/types.ts";
import { E2eGates, Pipeline, RunHeader, watchPrChecks } from "./RunControlRoom.tsx";

const RUN_ID = "20261229-185609-a-very-long-run-identifier-that-never-wraps";
const PLANNER_MODEL = "openrouter/vendor/an-extremely-long-planner-model-name";
const FEATURE_BRANCH = "feat/20261229-185609-an-extremely-long-feature-branch";

function task(id: string, wave: number): UiTaskItem {
  return {
    id,
    title: `Title of ${id}`,
    depends_on: [],
    files: [],
    instructions: "",
    acceptance_criteria: [`Criterion of ${id}`],
    wave,
    state: null,
  };
}

const detail: UiRunDetail = {
  id: RUN_ID,
  short_id: "k3x9",
  goal: "Adapt the control room",
  display_status: "awaiting_approval",
  state: {
    run_id: RUN_ID,
    status: "awaiting_approval",
    stage: "awaiting_approval",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    pid: null,
    started_at: "2026-12-29T18:56:09Z",
    updated_at: "2026-12-29T19:00:00Z",
    merged_at: null,
    merge_commit: null,
    tasks: {},
  },
  tasks_file: {
    run_id: RUN_ID,
    base_branch: "main",
    feature_branch: FEATURE_BRANCH,
    waves: [["t1", "t2", "t3"], ["t4"]],
    tasks: [task("t1", 0), task("t2", 0), task("t3", 0), task("t4", 1)],
  },
};

const plannerLog: UiLogSummary = {
  filename: "planner.jsonl",
  task: null,
  role: "planner",
  attempt: null,
  format: "jsonl",
  size: 1,
  mtime: "2026-12-29T18:56:30Z",
  actual_model: PLANNER_MODEL,
  model_status: "detected",
};

/** Class names of the opening tag immediately preceding the first match of `text`. */
function classesBefore(html: string, text: string): string[] {
  const end = html.indexOf(text);
  expect(end).toBeGreaterThan(-1);
  const tag = html.slice(0, end).match(/<[a-z][^<>]*>[^<>]*$/)?.[0] ?? "";
  return /class="([^"]*)"/.exec(tag)?.[1]?.split(" ") ?? [];
}

function expectClasses(classes: string[], expected: string[]) {
  for (const name of expected) expect(classes).toContain(name);
}

describe("RunHeader responsive markup", () => {
  const html = renderToStaticMarkup(
    createElement(RunHeader, { detail, logs: [plannerLog], onRefresh: () => {} }),
  );

  test("lets the long run id break on phones and truncate from sm", () => {
    expectClasses(classesBefore(html, `${RUN_ID}</span>`), ["min-w-0", "break-all", "sm:truncate"]);
  });

  test("truncates the planner model inside a width-capped badge", () => {
    expectClasses(classesBefore(html, "planner: "), ["truncate"]);
    const badge = new RegExp(`class="([^"]*)" title="${PLANNER_MODEL}"`).exec(html);
    expectClasses(badge?.[1]?.split(" ") ?? [], ["max-w-full"]);
  });

  test("breaks long branch names", () => {
    expectClasses(classesBefore(html, "main → "), ["min-w-0", "break-all"]);
  });

  test("gives the actions their own row on phones and floats them right from sm", () => {
    const row = classesBefore(html, "<button");
    expectClasses(row, ["w-full", "flex-wrap", "sm:ml-auto", "sm:w-auto"]);
    expect(row).not.toContain("ml-auto");
  });
});

describe("RunHeader pull request controls", () => {
  function render(overrides: Partial<UiRunDetail>): string {
    const props = { detail: { ...detail, ...overrides }, logs: [], onRefresh: () => {} };
    return renderToStaticMarkup(createElement(RunHeader, props));
  }

  function buttonLabels(html: string): string[] {
    return [...html.matchAll(/<button[^>]*>(?:<svg.*?<\/svg>)?([^<]*)<\/button>/g)].map(
      (match) => match[1]!,
    );
  }

  /** The external link and its visible text, if the header has one. */
  function prLink(html: string) {
    const [, attributes, content] = /<a ([^>]*)>(.*?)<\/a>/.exec(html) ?? [];
    const text = content?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    return attributes === undefined ? null : { attributes, text: text?.trim() };
  }

  function expectPrLink(html: string, url: string, text: string) {
    const link = prLink(html);
    expect(link?.attributes).toContain(`href="${url}" target="_blank" rel="noopener noreferrer"`);
    expect(link?.text).toBe(text);
  }

  test("offers Create PR alongside Merge for a completed run without a PR", () => {
    const html = render({ display_status: "completed" });
    expect(buttonLabels(html)).toEqual(["Sync", "Merge", "Create PR"]);
    expect(prLink(html)).toBeNull();
  });

  test.each([
    ["open", 12, "Open"],
    ["draft", 34, "Draft"],
  ] as const)("links an %s PR and offers Merge PR instead of Create PR", (state, number, label) => {
    const url = `https://github.com/acme/api/pull/${number}`;
    const html = render({ display_status: "completed", pr: { url, number, state } });
    expectPrLink(html, url, `PR #${number} ${label}`);
    expect(buttonLabels(html)).toEqual(["Sync", "Merge", "Merge PR"]);
  });

  test("links a merged PR recorded in the run state without any actions", () => {
    const url = "https://github.com/acme/api/pull/56";
    const state = { ...detail.state, pr: { url, number: 56, state: "merged" as const } };
    const html = render({ display_status: "merged", state });
    expectPrLink(html, url, "PR #56 Merged");
    expect(buttonLabels(html)).toEqual([]);
  });
});

describe("RunHeader originating chat link", () => {
  function render(discussionId?: string): string {
    const state = { ...detail.state, discussion_id: discussionId };
    const props = { detail: { ...detail, state }, logs: [], onRefresh: () => {} };
    return renderToStaticMarkup(createElement(RunHeader, props));
  }

  test("links back to the encoded chat that the run came from", () => {
    const link = /<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/.exec(render("disc 7/a"));
    expect(link?.[1]).toBe("#/chats/disc%207%2Fa");
    expect(link?.[2]).toEndWith("Chat");
  });

  test("adds no link to a run without a chat", () => {
    expect(render()).not.toContain("<a ");
    expect(render()).not.toContain("Chat");
  });
});

describe("RunHeader sync state", () => {
  const badge = /<span data-slot="badge"[^>]*text-sky-300[^>]*>Syncing<\/span>/;

  function render(status?: SyncState["status"]): string {
    const sync: SyncState | undefined = status && {
      status,
      strategy: "rebase",
      started_at: "2026-12-29T20:00:00Z",
      finished_at: status === "running" ? null : "2026-12-29T20:05:00Z",
      ok: status === "running" ? null : status === "completed",
      repos: [],
    };
    const props = {
      detail: { ...detail, display_status: "completed" as const, state: { ...detail.state, sync } },
      logs: [],
      onRefresh: () => {},
    };
    return renderToStaticMarkup(createElement(RunHeader, props));
  }

  test("shows the badge, banner and disabled actions while a sync runs", () => {
    const html = render("running");
    expect(html).toMatch(badge);
    const buttons = html.match(/<button[^>]*>.*?<\/button>/g) ?? [];
    expect(buttons.map(textOf)).toEqual(["Syncing…", "Merge", "Create PR"]);
    for (const button of buttons) expect(button).toContain('disabled=""');
    expect(html).toContain('role="status"');
    expect(textOf(html)).toContain("Sync in progress (rebase)");
  });

  test.each([undefined, "completed", "failed"] as const)("has no badge for a %s sync", (status) => {
    expect(render(status)).not.toMatch(badge);
  });
});

function checksResult(status: PrChecksStatus, reason: string | null = null): RunPrChecksResponse {
  const mergeable = status === "passed" || status === "merged";
  return { run_id: RUN_ID, mergeable, status, reason, repos: [] };
}

describe("RunHeader required PR checks", () => {
  const pr = { url: "https://github.com/acme/api/pull/78", number: 78, state: "open" as const };

  function render(
    checks: { prChecks?: RunPrChecksResponse | null; prChecksLoading?: boolean },
    overrides: Partial<UiRunDetail> = { display_status: "completed", pr },
  ): string {
    const props = { detail: { ...detail, ...overrides }, logs: [], onRefresh: () => {} };
    return renderToStaticMarkup(createElement(RunHeader, { ...props, ...checks }));
  }

  /** The opening tag of the `Merge PR` button. */
  function mergeButton(html: string): string {
    const tag = /(<button[^>]*>)(?:<svg(?:(?!<\/svg>).)*<\/svg>)?Merge PR<\/button>/.exec(
      html,
    )?.[1];
    expect(tag).toBeDefined();
    return tag!;
  }

  const badge = (html: string, label: string) =>
    new RegExp(`<span data-slot="badge"[^>]*>${label}</span>`).exec(html)?.[0];

  test.each([
    ["loading", { prChecksLoading: true }, "Checking required PR checks...", "Checking checks..."],
    ["pending", { prChecks: checksResult("pending", "ci waits") }, "ci waits", "Checks pending"],
    ["failing", { prChecks: checksResult("failing", "ci broke") }, "ci broke", "Checks failing"],
    [
      "unavailable",
      { prChecks: checksResult("unavailable", "gh missing") },
      "gh missing",
      "Checks unavailable",
    ],
  ])("disables Merge PR with a reason while %s", (_name, checks, reason, label) => {
    const html = render(checks);
    expect(mergeButton(html)).toContain('disabled=""');
    expect(mergeButton(html)).toContain(`title="${reason}"`);
    expect(badge(html, label)).toContain(`title="${reason}"`);
  });

  test("disables Merge PR before any checks are loaded, without a badge", () => {
    const html = render({});
    expect(mergeButton(html)).toContain('disabled=""');
    expect(mergeButton(html)).toContain('title="Required PR checks have not been verified yet"');
    expect(html).not.toContain(">Checks ");
  });

  test("enables Merge PR and shows the badge once the checks passed", () => {
    const html = render({ prChecks: checksResult("passed") });
    expect(mergeButton(html)).not.toContain('disabled=""');
    expect(mergeButton(html)).not.toContain("title=");
    expect(badge(html, "Checks passed")).toBeDefined();
  });

  test("enables Merge PR without a badge for a PR already merged on GitHub", () => {
    const html = render({ prChecks: checksResult("merged") });
    expect(mergeButton(html)).not.toContain('disabled=""');
    expect(html).not.toContain(">Checks ");
  });

  test("leaves the local Merge button enabled while checks are pending", () => {
    const html = render({ prChecks: checksResult("pending") });
    const merge = /(<button[^>]*>)(?:<svg(?:(?!<\/svg>).)*<\/svg>)?Merge<\/button>/.exec(html)?.[1];
    expect(merge).toBeDefined();
    expect(merge).not.toContain('disabled=""');
  });

  test("shows no checks badge without an open PR on a completed run", () => {
    const checks = { prChecks: checksResult("passed") };
    for (const overrides of [
      { display_status: "completed" as const },
      { display_status: "merged" as const, pr: { ...pr, state: "merged" as const } },
      { display_status: "running" as const, pr },
    ]) {
      expect(render(checks, overrides)).not.toContain("Checks passed");
    }
  });
});

describe("watchPrChecks", () => {
  const realFetch = globalThis.fetch;
  let signals: AbortSignal[] = [];

  afterEach(() => {
    globalThis.fetch = realFetch;
    jest.useRealTimers();
  });

  /** Answers successive requests with `responses`, then repeats the last one. */
  function stubChecks(...responses: Array<() => Response>) {
    jest.useFakeTimers();
    signals = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init!.signal!);
      return responses[Math.min(signals.length, responses.length) - 1]!();
    }) as typeof fetch;
  }

  const answer = (status: PrChecksStatus) => () => Response.json(checksResult(status));

  /** Lets the stubbed request and its body settle. */
  const settle = () => new Promise<void>((done) => setImmediate(done));

  async function advance(ms: number) {
    jest.advanceTimersByTime(ms);
    await settle();
  }

  test("polls every 15s only while the checks are pending", async () => {
    stubChecks(answer("pending"), answer("pending"), answer("passed"));
    const seen: PrChecksStatus[] = [];
    const stop = watchPrChecks(RUN_ID, (result) => seen.push(result.status));
    await settle();

    await advance(14_999);
    expect(signals).toHaveLength(1);
    await advance(1);
    await advance(15_000);
    await advance(60_000);

    expect(seen).toEqual(["pending", "pending", "passed"]);
    expect(signals).toHaveLength(3);
    stop();
  });

  test("reports a failed request as unavailable and stops polling", async () => {
    stubChecks(() => Response.json({ error: "gh is not installed" }, { status: 500 }));
    const results: RunPrChecksResponse[] = [];
    const stop = watchPrChecks(RUN_ID, (result) => results.push(result));
    await settle();
    await advance(60_000);

    expect(results).toEqual([{ ...checksResult("unavailable", "gh is not installed"), repos: [] }]);
    expect(signals).toHaveLength(1);
    stop();
  });

  test("cleanup cancels the scheduled refresh", async () => {
    stubChecks(answer("pending"));
    const stop = watchPrChecks(RUN_ID, () => {});
    await settle();
    stop();
    await advance(60_000);

    expect(signals).toHaveLength(1);
  });

  test("cleanup aborts an in-flight request and drops its result", async () => {
    stubChecks(answer("pending"));
    const results: RunPrChecksResponse[] = [];
    watchPrChecks(RUN_ID, (result) => results.push(result))();
    await settle();
    await advance(60_000);

    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(results).toEqual([]);
  });
});

describe("E2eGates responsive markup", () => {
  test("caps result badges to the viewport on phones", () => {
    const gates: E2eGatesState = {
      status: "failed",
      results: [{ command: "bun run a-very-long-command", exit_code: 1, output: "boom" }],
    };
    const html = renderToStaticMarkup(createElement(E2eGates, { gates }));
    const badge = /class="([^"]*)" title="boom"/.exec(html)?.[1]?.split(" ") ?? [];
    expectClasses(badge, ["max-w-full", "sm:max-w-md"]);
    expect(badge).not.toContain("max-w-md");
  });
});

/** Rendered markup with tags dropped, so assertions read like the visible text. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function e2eLog(filename: string): UiLogSummary {
  return { ...plannerLog, filename, role: "builder", scope: "e2e", repo_key: "abc123" };
}

/** Keys of the `E2eGates` result rows; server rendering never reports duplicate ones. */
function resultKeys(node: ReactNode): string[] {
  if (Array.isArray(node)) return node.flatMap(resultKeys);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const { type, props, key } = node;
  // `E2eRepoProgress` holds the rows and uses no hooks, so it can be expanded by calling it.
  if (typeof type === "function" && type.name === "E2eRepoProgress") {
    return resultKeys((type as (p: typeof props) => ReactNode)(props));
  }
  return [...(key?.includes("bun run") ? [key] : []), ...resultKeys(props.children)];
}

describe("E2eGates healing progress", () => {
  function render(gates: E2eGatesState, logs: UiLogSummary[] = []): string {
    return renderToStaticMarkup(createElement(E2eGates, { gates, logs, runId: RUN_ID }));
  }

  test("summarizes a healed single repo with its published fix and verified head", () => {
    const text = textOf(
      render({
        status: "passed",
        results: [{ command: "bun run e2e", exit_code: 0, output: "" }],
        verified_head: "1111111122222222",
        healing: {
          phase: "healed",
          attempts: 2,
          investigated: false,
          fix_commit: "3333333344444444",
          last_error: "stale failure",
        },
      }),
    );
    expect(text).toContain("Healing: Healed · Attempts: 2");
    expect(text).toContain("Fix 33333333 Verified 11111111");
    expect(text).toContain("bun run e2e exit 0");
    expect(text).not.toContain("stale failure");
  });

  test("renders each repo of a multi-repo run with its own progress and results", () => {
    const api = { command: "bun run api-e2e", exit_code: 1, output: "api boom" };
    const app = { command: "bun run app-e2e", exit_code: 0, output: "" };
    const text = textOf(
      render({
        status: "failed",
        results: [
          { ...api, repo: "api" },
          { ...app, repo: "app" },
        ],
        repos: {
          api: {
            status: "failed",
            results: [{ ...api, repo: "api" }],
            healing: {
              phase: "exhausted",
              attempts: 5,
              investigated: true,
              last_error: "reviewer rejected the fix",
            },
          },
          app: { status: "passed", results: [app], verified_head: "5555555566666666" },
        },
      }),
    );
    expect(text).toContain(
      "api Failed Healing: Exhausted · Attempts: 5 bun run api-e2e exit 1 reviewer rejected the fix",
    );
    expect(text).toContain("app Passed Verified 55555555 bun run app-e2e exit 0");
    expect(text.match(/bun run api-e2e/g)).toHaveLength(1);
    expect(text).not.toContain("Fix ");
  });

  test("renders duplicate commands as separate rows without a key collision", () => {
    const results = [
      { command: "bun run e2e", exit_code: 0, output: "first" },
      { command: "bun run e2e", exit_code: 1, output: "second" },
    ];
    const single: E2eGatesState = { status: "failed", results };
    const multi: E2eGatesState = {
      status: "failed",
      results: [],
      repos: { api: { status: "failed", results } },
    };

    for (const [gates, repoKey] of [
      [single, "default"],
      [multi, "api"],
    ] as const) {
      expect(textOf(render(gates))).toContain("bun run e2e exit 0 bun run e2e exit 1");
      expect(resultKeys(E2eGates({ gates }))).toEqual([
        `${repoKey}:0:bun run e2e`,
        `${repoKey}:1:bun run e2e`,
      ]);
    }
  });

  test("offers only E2E logs, highlights the latest, and has no retry control", () => {
    const first = "e2e.abc123.builder.a1.jsonl";
    const last = "e2e.abc123.gate.a2.log";
    const html = render({ status: "failed", results: [], last_log: last }, [
      plannerLog,
      e2eLog(first),
      e2eLog(last),
    ]);
    const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)];

    expect(buttons.map((match) => textOf(match[1]!))).toEqual([first, `${last} · latest`]);
    expect(buttons[0]![0]).toContain('data-variant="outline"');
    expect(buttons[1]![0]).toContain('data-variant="secondary"');
    expect(html).not.toMatch(/retry/i);
  });
});

describe("fetchE2eLog", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("requests the log by encoded run ID and filename", async () => {
    const requests: Array<[string, RequestInit | undefined]> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push([String(input), init]);
      return Response.json({ run_id: "run/1" });
    }) as typeof fetch;
    const { signal } = new AbortController();

    await fetchE2eLog("run/1", "e2e.a&b.gate.a1.log", signal);

    expect(requests).toEqual([["/api/runs/run%2F1/logs?file=e2e.a%26b.gate.a1.log", { signal }]]);
  });
});

describe("Pipeline responsive markup", () => {
  const html = renderToStaticMarkup(
    createElement(Pipeline, { detail, logs: [], subscribe: () => () => {} }),
  );

  test("stacks waves below md and scrolls snapping columns from md", () => {
    const section = /<section aria-label="Task pipeline" class="([^"]*)"/.exec(html)?.[1];
    const classes = section?.split(" ") ?? [];
    expectClasses(classes, [
      "flex-col",
      "md:flex-row",
      "md:overflow-x-auto",
      "md:snap-x",
      "md:snap-mandatory",
    ]);
    expect(classes).not.toContain("overflow-x-auto");
  });

  test("sizes wave columns to the full width below md", () => {
    const columns = [...html.matchAll(/<div class="(w-full space-y-2[^"]*)"><h2/g)];
    expect(columns).toHaveLength(2);
    expectClasses(columns[0]?.[1]?.split(" ") ?? [], [
      "md:w-72",
      "md:shrink-0",
      "md:snap-start",
      "lg:w-80",
    ]);
  });

  test("shows each wave's task count", () => {
    const headings = [...html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((match) => match[1]);
    expect(headings).toEqual(["Wave 1 · 3", "Wave 2 · 1"]);
  });

  test("shows the wave connector only from md", () => {
    const connectors = [...html.matchAll(/<svg[^>]*class="([^"]*lucide-chevron-right[^"]*)"/g)];
    expect(connectors).toHaveLength(1);
    expectClasses(connectors[0]?.[1]?.split(" ") ?? [], ["hidden", "md:block"]);
  });

  test("wraps task titles and pads the Details touch target", () => {
    expectClasses(classesBefore(html, "Title of t1"), ["min-w-0", "wrap-anywhere"]);
    expectClasses(classesBefore(html, "Details</summary>"), [
      "cursor-pointer",
      "select-none",
      "py-1",
    ]);
  });
});
