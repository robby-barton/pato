/** Streams a discussion synthesis into React state, with cancellation and retry. */
import { useCallback, useEffect, useRef, useState } from "react";
import { getErrorMessage } from "./actions-utils.ts";
import { streamSynthesizeDiscussion } from "./api.ts";
import type { SynthesisPhase, SynthesisTarget } from "./types.ts";

export interface DiscussionSynthesisState {
  active: boolean;
  phase: SynthesisPhase | null;
  text: string;
  error: string | null;
  stop: () => void;
  retry: () => void;
}

export interface UseDiscussionSynthesisResult extends DiscussionSynthesisState {
  start: (discussionId: string, target: SynthesisTarget) => void;
  cancel: () => void;
}

type Progress = Pick<DiscussionSynthesisState, "active" | "phase" | "text" | "error">;

const IDLE: Progress = { active: false, phase: null, text: "", error: null };

export function useDiscussionSynthesis(): UseDiscussionSynthesisResult {
  const [progress, setProgress] = useState<Progress>(IDLE);
  const controllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const lastRequestRef = useRef<{ discussionId: string; target: SynthesisTarget } | null>(null);

  /** Bumping the request id also silences the aborted run's callbacks and rejection. */
  const abort = useCallback(() => {
    requestIdRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const start = useCallback(
    (discussionId: string, target: SynthesisTarget) => {
      abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      lastRequestRef.current = { discussionId, target };
      const requestId = requestIdRef.current;
      const update = (next: (current: Progress) => Progress) => {
        if (requestIdRef.current === requestId) setProgress(next);
      };

      setProgress({ ...IDLE, active: true, phase: "starting" });
      streamSynthesizeDiscussion(discussionId, target, {
        signal: controller.signal,
        onStatus: (phase) => update((current) => ({ ...current, phase })),
        onDelta: (delta) => update((current) => ({ ...current, text: current.text + delta })),
      }).then(
        (result) => update(() => ({ ...IDLE, text: result.prompt })),
        (err) =>
          update((current) => ({ ...IDLE, text: current.text, error: getErrorMessage(err) })),
      );
    },
    [abort],
  );

  const stop = useCallback(() => {
    abort();
    setProgress((current) => ({ ...IDLE, text: current.text }));
  }, [abort]);

  const cancel = useCallback(() => {
    abort();
    setProgress(IDLE);
  }, [abort]);

  const retry = useCallback(() => {
    const last = lastRequestRef.current;
    if (last) start(last.discussionId, last.target);
  }, [start]);

  useEffect(() => abort, [abort]);

  return { ...progress, start, stop, cancel, retry };
}
