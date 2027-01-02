import { cn } from "cn";
import { AlertCircle, Check, Copy } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";

/** How long the copied or failed feedback stays up. */
export const COPY_RESET_MS = 2000;

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  showLabel?: boolean;
  className?: string;
  size?: ComponentProps<typeof Button>["size"];
  variant?: ComponentProps<typeof Button>["variant"];
  onCopy?: (text: string) => Promise<boolean>;
}

export function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  showLabel = false,
  className,
  size = showLabel ? "xs" : "icon-xs",
  variant = "ghost",
  onCopy = copyToClipboard,
}: CopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(resetTimer.current);
    };
  }, []);

  async function copy() {
    clearTimeout(resetTimer.current);
    const ok = await onCopy(text).catch(() => false);
    if (!mounted.current) return;
    setStatus(ok ? "copied" : "error");
    // An overlapping click may have scheduled a reset while this copy was pending.
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setStatus("idle"), COPY_RESET_MS);
  }

  const message = { idle: label, copied: copiedLabel, error: "Copy failed" }[status];
  const Icon = { idle: Copy, copied: Check, error: AlertCircle }[status];

  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      className={cn(status === "error" && "text-destructive", className)}
      disabled={text.length === 0}
      aria-label={message}
      title={message}
      onClick={copy}
    >
      <Icon aria-hidden="true" data-icon={showLabel ? "inline-start" : undefined} />
      {showLabel ? (
        <span aria-live="polite">{message}</span>
      ) : (
        <span className="sr-only" aria-live="polite">
          {status === "idle" ? "" : message}
        </span>
      )}
    </Button>
  );
}
