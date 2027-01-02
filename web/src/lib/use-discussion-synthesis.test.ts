import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { useDiscussionSynthesis } from "./use-discussion-synthesis.ts";

/**
 * Runs the hook without a DOM, which the static renderer cannot do: it skips effects.
 * `current` re-runs the hook against the latest state.
 */
function mountHook() {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots: unknown[] = [];
  let index = 0;
  let cleanup: (() => void) | undefined;
  let mounted = false;
  const slot = <T>(initial: () => T): [number, T] => {
    const at = index++;
    if (!(at in slots)) slots[at] = initial();
    return [at, slots[at] as T];
  };
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      const set = (next: unknown) => {
        slots[at] = typeof next === "function" ? next(slots[at]) : next;
      };
      return [value, set];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useCallback: (callback: unknown) => slot(() => callback)[1],
    useEffect(effect: () => () => void) {
      if (!mounted) cleanup = effect();
    },
  };
  const render = () => {
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const result = useDiscussionSynthesis();
    internals.H = outer;
    mounted = true;
    return result;
  };
  render();
  return {
    get current() {
      return render();
    },
    unmount: () => cleanup?.(),
  };
}

interface Request {
  url: string;
  body: unknown;
  signal: AbortSignal;
  send: (event: string, data: unknown) => Promise<void>;
  close: () => Promise<void>;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Each request gets a stream the test writes to; like `fetch`, aborting it errors the read. */
function stubStreams({ ignoreAbort = false } = {}): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    if (!ignoreAbort) signal.addEventListener("abort", () => controller.error(signal.reason));
    requests.push({
      url,
      body: JSON.parse(String(init.body)),
      signal,
      async send(event, data) {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(new TextEncoder().encode(frame));
        await settle();
      },
      async close() {
        controller.close();
        await settle();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return requests;
}

function snapshot({ current }: ReturnType<typeof mountHook>) {
  const { active, phase, text, error } = current;
  return { active, phase, text, error };
}

const IDLE = { active: false, phase: null, text: "", error: null };

describe("useDiscussionSynthesis", () => {
  test("follows status and delta events and ends with the final prompt", async () => {
    const requests = stubStreams();
    const hook = mountHook();
    expect(snapshot(hook)).toEqual(IDLE);

    hook.current.start("d1", "plan");
    expect(snapshot(hook)).toEqual({ ...IDLE, active: true, phase: "starting" });
    await settle();
    expect([requests[0]?.url, requests[0]?.body]).toEqual([
      "/api/discussions/d1/synthesize",
      { target: "plan" },
    ]);

    await requests[0]!.send("status", { phase: "thinking" });
    expect(snapshot(hook)).toEqual({ ...IDLE, active: true, phase: "thinking" });

    await requests[0]!.send("status", { phase: "writing" });
    await requests[0]!.send("delta", { delta: "Add " });
    await requests[0]!.send("delta", { delta: "retries" });
    expect(snapshot(hook)).toEqual({
      active: true,
      phase: "writing",
      text: "Add retries",
      error: null,
    });

    await requests[0]!.send("done", { prompt: "Add retries to sync." });
    expect(snapshot(hook)).toEqual({ ...IDLE, text: "Add retries to sync." });
  });

  test("stop aborts and preserves the partial text", async () => {
    const requests = stubStreams();
    const hook = mountHook();
    hook.current.start("d1", "plan");
    await settle();
    await requests[0]!.send("delta", { delta: "Half a" });

    hook.current.stop();
    await settle();

    expect(requests[0]?.signal.aborted).toBe(true);
    expect(snapshot(hook)).toEqual({ ...IDLE, text: "Half a" });
  });

  test("cancel aborts and clears the state", async () => {
    const requests = stubStreams();
    const hook = mountHook();
    hook.current.start("d1", "plan");
    await settle();
    await requests[0]!.send("delta", { delta: "Draft" });

    hook.current.cancel();
    await settle();

    expect(requests[0]?.signal.aborted).toBe(true);
    expect(snapshot(hook)).toEqual(IDLE);
  });

  test("records a failure and retry replays the last request", async () => {
    const requests = stubStreams();
    const hook = mountHook();
    hook.current.retry();
    await settle();
    expect(requests).toHaveLength(0);

    hook.current.start("d1", "plan");
    hook.current.start("d2", "revise");
    await settle();
    await requests[1]!.send("delta", { delta: "Partial" });
    await requests[1]!.send("error", { error: "model overloaded" });
    expect(snapshot(hook)).toEqual({ ...IDLE, text: "Partial", error: "model overloaded" });

    hook.current.retry();
    expect(snapshot(hook)).toEqual({ ...IDLE, active: true, phase: "starting" });
    await settle();
    expect([requests[2]?.url, requests[2]?.body]).toEqual([
      "/api/discussions/d2/synthesize",
      { target: "revise" },
    ]);
  });

  test("ignores late events from a superseded run", async () => {
    const requests = stubStreams({ ignoreAbort: true });
    const hook = mountHook();
    hook.current.start("d1", "plan");
    await settle();
    hook.current.start("d2", "plan");
    await settle();
    expect(requests[0]?.signal.aborted).toBe(true);

    await requests[1]!.send("delta", { delta: "new" });
    await requests[0]!.send("status", { phase: "thinking" });
    await requests[0]!.send("delta", { delta: "old" });
    await requests[0]!.close();

    expect(snapshot(hook)).toEqual({ active: true, phase: "starting", text: "new", error: null });
  });

  test("aborts the active stream on unmount", async () => {
    const requests = stubStreams();
    const hook = mountHook();
    hook.current.start("d1", "plan");
    await settle();

    hook.unmount();

    expect(requests[0]?.signal.aborted).toBe(true);
  });
});
