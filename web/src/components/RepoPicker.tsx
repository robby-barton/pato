import { cn } from "cn";
import { Check, ChevronDown, Loader2, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { FIELD_CLASSES } from "@/components/NewPlanDialog";
import { Button } from "@/components/ui/button";
import type { DiscoveredRepo } from "@/lib/api";
import { filterDiscoveredRepos, findRepoByPath } from "@/lib/repo-picker-utils";

interface RepoPickerProps {
  repos: readonly DiscoveredRepo[];
  value: string;
  loading?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  defaultOpen?: boolean;
  initialQuery?: string;
  label?: string;
  placeholder?: string;
  onChange: (repoPath: string) => void;
}

export function RepoPicker({
  repos,
  value,
  loading = false,
  disabled = false,
  invalid = false,
  defaultOpen = false,
  initialQuery,
  label = "Repository path",
  placeholder = "Search repositories or enter a path",
  onChange,
}: RepoPickerProps) {
  const id = useId();
  const listId = `${id}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(defaultOpen);
  // `null` until the user types, so that the input shows the selection and the list is unfiltered.
  const [query, setQuery] = useState(initialQuery ?? null);
  const [activeIndex, setActiveIndex] = useState(0);
  const { recent, discovered, customPath } = filterDiscoveredRepos(repos, query ?? "");
  const options = [...recent, ...discovered].map((repo) => repo.path);
  if (customPath !== null) options.push(customPath);
  const active = Math.min(activeIndex, options.length - 1);
  const text = query ?? findRepoByPath(repos, value)?.displayPath ?? value;

  // Keep a shown selection highlighted, so that typing replaces it instead of appending.
  useEffect(() => {
    const input = inputRef.current;
    if (query === null && input && input === document.activeElement) input.select();
  });

  const show = () => {
    if (open) return;
    setOpen(true);
    setActiveIndex(Math.max(options.indexOf(value), 0));
  };
  const close = () => {
    setOpen(false);
    setQuery(null);
  };
  const choose = (path: string) => {
    onChange(path);
    close();
  };

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return show();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(active + step, options.length - 1));
      setActiveIndex(next);
      document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && open) {
      event.preventDefault();
      const path = options[active];
      if (path !== undefined) choose(path);
    } else if (event.key === "Escape") {
      close();
    }
  }

  const option = (path: string, children: ReactNode) => {
    const index = options.indexOf(path);
    return (
      <button
        key={path}
        id={`${id}-${index}`}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={path === value}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left",
          index === active && "bg-muted",
        )}
        onMouseMove={() => setActiveIndex(index)}
        onClick={() => choose(path)}
      >
        <span className="min-w-0 flex-1">{children}</span>
        {path === value && <Check className="size-4 shrink-0" />}
      </button>
    );
  };

  const section = (title: string, group: DiscoveredRepo[]) =>
    group.length > 0 && (
      <fieldset aria-label={title} className="min-w-0">
        <div aria-hidden="true" className="px-2 py-1 text-xs text-muted-foreground">
          {title}
        </div>
        {group.map((repo) =>
          option(
            repo.path,
            <>
              <span className="block truncate font-medium">{repo.name}</span>
              <span className="block truncate font-mono text-xs text-muted-foreground">
                {repo.displayPath}
              </span>
            </>,
          ),
        )}
      </fieldset>
    );

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block">
        {label}
      </label>
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
          aria-invalid={invalid}
          autoComplete="off"
          spellCheck={false}
          className={`${FIELD_CLASSES} h-8 pr-16 font-mono`}
          placeholder={placeholder}
          disabled={disabled}
          value={text}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActiveIndex(0);
            if (!event.target.value) onChange("");
          }}
          onClick={show}
          onBlur={close}
          onKeyDown={onKeyDown}
        />
        {/* Keeping focus on the input means that only leaving the picker blurs and closes it. */}
        <div className="absolute inset-y-0 right-1 flex items-center">
          {text !== "" && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Clear repository"
              disabled={disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange("");
                setQuery(null);
                inputRef.current?.focus();
              }}
            >
              <X />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            tabIndex={-1}
            aria-label="Toggle repository list"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              inputRef.current?.focus();
              if (open) close();
              else show();
            }}
          >
            {loading ? <Loader2 className="animate-spin" /> : <ChevronDown />}
          </Button>
        </div>
        {open && (
          <div
            id={listId}
            role="listbox"
            tabIndex={-1}
            aria-label="Repositories"
            className="absolute top-full z-10 mt-1 max-h-60 w-full overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
            onMouseDown={(event) => event.preventDefault()}
          >
            {section("Recent", recent)}
            {section("Discovered", discovered)}
            {customPath !== null &&
              option(
                customPath,
                <span className="block wrap-anywhere">Use custom path: {customPath}</span>,
              )}
            {options.length === 0 && (
              <p className="px-2 py-1.5 text-muted-foreground">
                No repositories found. Type a path.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
