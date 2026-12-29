/** Read-only, syntax-highlighted branch diffs of a run, one repo at a time. */
import { FileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import { memo, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchRunDiff } from "@/lib/api";
import { type ParsedUnifiedDiff, parseUnifiedDiff } from "@/lib/diff-utils";
import type { UiRepoDiff } from "@/lib/types";
import { resolveDiffStyle, useViewport } from "@/lib/viewport";

type DiffStyle = "unified" | "split";

interface SwitcherProps {
  label: string;
  value: string;
  options: Array<[value: string, label: string]>;
  onChange: (value: string) => void;
}

function Switcher({ label, value, options, onChange }: SwitcherProps) {
  return (
    <Tabs value={value} onValueChange={onChange}>
      <TabsList aria-label={label} className="h-auto! flex-wrap">
        {options.map(([option, text]) => (
          <TabsTrigger key={option} value={option}>
            {text}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function Notice({ children }: { children: string }) {
  return (
    <Card>
      <CardContent className="text-center text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

interface RepoDiffToolbarProps {
  diffs: UiRepoDiff[];
  selected: UiRepoDiff;
  parsed: ParsedUnifiedDiff;
  /** The user's preferred layout; only offered while split diffs fit. */
  diffStyle: DiffStyle;
  canSplitDiff: boolean;
  onRepoChange: (repo: string) => void;
  onDiffStyleChange: (diffStyle: DiffStyle) => void;
}

export function RepoDiffToolbar({
  diffs,
  selected,
  parsed,
  diffStyle,
  canSplitDiff,
  onRepoChange,
  onDiffStyleChange,
}: RepoDiffToolbarProps) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {diffs.length > 1 && (
        <Switcher
          label="Repo"
          value={selected.repo}
          onChange={onRepoChange}
          options={diffs.map((d) => [d.repo, d.repo])}
        />
      )}
      <span
        data-mono
        className="min-w-0 break-all text-xs text-muted-foreground"
        title={selected.path}
      >
        {selected.base_branch} → {selected.feature_branch}
      </span>
      {parsed.status === "ok" && (
        <Badge variant="secondary">
          {parsed.files.length} {parsed.files.length === 1 ? "file" : "files"}
        </Badge>
      )}
      {canSplitDiff && (
        <div className="ml-auto">
          <Switcher
            label="Diff layout"
            value={diffStyle}
            onChange={(value) => onDiffStyleChange(value as DiffStyle)}
            options={[
              ["unified", "Unified"],
              ["split", "Split"],
            ]}
          />
        </div>
      )}
    </div>
  );
}

interface RepoDiffBodyProps {
  repoDiff: UiRepoDiff;
  parsed: ParsedUnifiedDiff;
  options: FileDiffOptions<undefined, undefined>;
}

function RepoDiffBody({ repoDiff, parsed, options }: RepoDiffBodyProps) {
  if (!repoDiff.available) {
    return <Notice>{`Diff unavailable: ${repoDiff.reason ?? "unknown reason"}`}</Notice>;
  }
  if (parsed.status === "empty") return <Notice>No changes against base branch</Notice>;
  if (parsed.status === "fallback") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-amber-300">This patch could not be parsed; showing raw text.</p>
        <pre className="overflow-auto rounded-md bg-black/40 p-2 font-mono text-xs">
          {parsed.rawDiff}
        </pre>
      </div>
    );
  }
  return parsed.files.map((file, index) => (
    <div
      // A patch series can touch one file more than once, so the name alone is not unique.
      // biome-ignore lint/suspicious/noArrayIndexKey: files keep their patch order.
      key={`${repoDiff.repo}:${index}:${file.name}`}
      className="max-w-full overflow-x-auto rounded-lg ring-1 ring-foreground/10"
    >
      <FileDiff fileDiff={file} options={options} className="block" />
    </div>
  ));
}

interface RunDiffViewProps {
  runId: string;
  /** Bump to re-fetch the diff. */
  refreshKey: number;
}

export const RunDiffView = memo(function RunDiffView({ runId, refreshKey }: RunDiffViewProps) {
  // Tagged with its run so that another run's diff is never shown while loading.
  const [data, setData] = useState<{ runId: string; diffs: UiRepoDiff[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [repo, setRepo] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");
  const { canSplitDiff } = useViewport();

  // biome-ignore lint/correctness/useExhaustiveDependencies: the two keys trigger a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    fetchRunDiff(runId, undefined, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setData({ runId, diffs: res.diffs });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [runId, refreshKey, reloadKey]);

  const diffs = data?.runId === runId ? data.diffs : null;
  const selected = diffs?.find((d) => d.repo === repo) ?? diffs?.[0];
  const patch = selected?.diff;
  const parsed = useMemo(() => parseUnifiedDiff(patch ?? ""), [patch]);
  // The preference is kept, so that split returns when the window is widened again.
  const shownStyle = resolveDiffStyle(diffStyle, canSplitDiff);
  const options = useMemo(
    () => ({ theme: "pierre-dark" as const, diffStyle: shownStyle }),
    [shownStyle],
  );

  return (
    <section aria-label="Branch diff" className="space-y-3">
      {error !== null && (
        <Card role="alert" className="ring-destructive/40">
          <CardContent className="flex flex-wrap items-center justify-between gap-4">
            <span className="min-w-0 wrap-anywhere text-destructive">
              Failed to load diff: {error}
            </span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((key) => key + 1)}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}
      {diffs === null ? (
        error === null && <p className="text-center text-muted-foreground">Loading diff…</p>
      ) : selected === undefined ? (
        <Notice>No changes against base branch</Notice>
      ) : (
        <>
          <RepoDiffToolbar
            diffs={diffs}
            selected={selected}
            parsed={parsed}
            diffStyle={diffStyle}
            canSplitDiff={canSplitDiff}
            onRepoChange={setRepo}
            onDiffStyleChange={setDiffStyle}
          />
          <RepoDiffBody repoDiff={selected} parsed={parsed} options={options} />
        </>
      )}
    </section>
  );
});
