import { Check, Copy, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FIELD_CLASSES } from "@/components/NewPlanDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { buildReplanCliCommand } from "@/lib/discussions-utils";
import type { SynthesisPhase } from "@/lib/types";
import type { DiscussionSynthesisState } from "@/lib/use-discussion-synthesis";

type CopyTarget = "command" | "feedback";

interface CopyState {
  target: CopyTarget;
  ok: boolean;
}

const PHASE_LABELS: Record<SynthesisPhase, string> = {
  starting: "Starting...",
  thinking: "Thinking...",
  writing: "Drafting feedback...",
};

export function RevisePlanContent({
  shortId,
  feedback,
  copyState,
  synthesis,
  onFeedbackChange,
  onCopy,
}: {
  shortId: string;
  feedback: string;
  /** The outcome of the last copy, if any. */
  copyState: CopyState | null;
  synthesis?: DiscussionSynthesisState;
  onFeedbackChange: (feedback: string) => void;
  onCopy: (target: CopyTarget, text: string) => void;
}) {
  const command = buildReplanCliCommand(shortId, feedback.trim());
  const blank = !feedback.trim();
  const copyButton = (target: CopyTarget, text: string) => {
    const copied = copyState?.target === target && copyState.ok;
    return (
      <Button
        variant={target === "command" ? "default" : "outline"}
        disabled={blank || Boolean(synthesis?.active)}
        onClick={() => onCopy(target, text)}
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : `Copy ${target}`}
      </Button>
    );
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Revise plan for run {shortId}</DialogTitle>
        <DialogDescription>
          Review the revision feedback, then run the command to update the plan.
        </DialogDescription>
      </DialogHeader>
      <label className="block space-y-1">
        <span>Revision feedback</span>
        <textarea
          className={`${FIELD_CLASSES} min-h-32 py-1.5 sm:min-h-40`}
          value={feedback}
          readOnly={Boolean(synthesis?.active)}
          onChange={(event) => onFeedbackChange(event.target.value)}
        />
      </label>
      {synthesis?.active && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span role="status" className="flex items-center gap-1.5">
            <Loader2 className="size-3 animate-spin" />
            {PHASE_LABELS[synthesis.phase ?? "starting"]}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={synthesis.stop}>
            Stop
          </Button>
        </div>
      )}
      {!synthesis?.active && synthesis?.error && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-md bg-destructive/10 p-2 text-xs text-destructive"
        >
          <span className="min-w-0 wrap-anywhere whitespace-pre-wrap">{synthesis.error}</span>
          <Button type="button" variant="outline" size="xs" onClick={synthesis.retry}>
            Retry
          </Button>
        </div>
      )}
      <div className="space-y-1">
        <span>Command</span>
        <pre className="max-h-32 overflow-y-auto rounded-lg bg-muted p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
          {command}
        </pre>
        <p className="text-xs text-muted-foreground">
          <code>pato replan</code> runs via the CLI, not from this page. Run it in a terminal from
          the run's repository while the run is awaiting approval.
        </p>
      </div>
      {copyState?.ok === false && (
        <p role="alert" className="text-xs text-destructive">
          Copy failed — select the {copyState.target} and copy it manually.
        </p>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline">Close</Button>
        </DialogClose>
        {copyButton("feedback", feedback.trim())}
        {copyButton("command", command)}
      </DialogFooter>
    </>
  );
}

/** Mounted only while the dialog is open, so that each opening starts from `initialFeedback`. */
function RevisePlanReview({
  shortId,
  initialFeedback,
  synthesis,
}: {
  shortId: string;
  initialFeedback: string;
  synthesis?: DiscussionSynthesisState;
}) {
  const [feedback, setFeedback] = useState(initialFeedback);
  const [copyState, setCopyState] = useState<CopyState | null>(null);
  const lastSyncedSynthesisText = useRef("");

  // Only new synthesis text overwrites the field, so edits made once the stream ends survive.
  useEffect(() => {
    const text = synthesis?.text;
    if (text === undefined || text === lastSyncedSynthesisText.current) return;
    lastSyncedSynthesisText.current = text;
    setFeedback(text);
    setCopyState(null);
  }, [synthesis?.text]);

  // `navigator.clipboard` is missing on insecure origins, which also lands in the `catch`.
  async function copy(target: CopyTarget, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState({ target, ok: true });
    } catch {
      setCopyState({ target, ok: false });
    }
  }

  return (
    <RevisePlanContent
      shortId={shortId}
      feedback={feedback}
      copyState={copyState}
      synthesis={synthesis}
      onFeedbackChange={(next) => {
        setFeedback(next);
        setCopyState(null);
      }}
      onCopy={copy}
    />
  );
}

/** Hands synthesized revision feedback to `pato replan`, which has no web endpoint. */
export function RevisePlanDialog({
  open,
  onOpenChange,
  shortId,
  initialFeedback,
  synthesis,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shortId: string;
  initialFeedback: string;
  synthesis?: DiscussionSynthesisState;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        onOpenAutoFocus={(event) => {
          // Avoid auto-focusing the textarea on open (which pops the mobile keyboard).
          event.preventDefault();
        }}
      >
        <RevisePlanReview
          shortId={shortId}
          initialFeedback={initialFeedback}
          synthesis={synthesis}
        />
      </DialogContent>
    </Dialog>
  );
}
