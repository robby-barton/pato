import { afterEach, describe, expect, jest, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  E2eGatesState,
  PrChecksStatus,
  RunPrChecksResponse,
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
