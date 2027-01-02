import { cn } from "cn";
import type { ReactNode } from "react";
import { CopyButton } from "@/components/CopyButton";

// Inline spans: code, link, bold, italic. Emphasis skips over code spans, so globs inside them are safe.
const INLINE =
  /(`+)([\s\S]*?[^`])\1(?!`)|\[((?:`[^`]*`|\[[^\]]*\]|[^[\]`])+)\]\(((?:\([^()\s]*\)|[^()\s])+)\)|\*\*(?=\S)((?:`[^`]*`|[^`])+?)(?<=\S)\*\*(?!\*)|(?<!\*)\*(?=[^\s*])((?:`[^`]*`|[^`*])+?)(?<!\s)\*/g;
const SAFE_URL = /^(https?:|#\/)/i;

const FENCE = /^(\s*)(`{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^\s{0,3}(#{1,4})\s+(.*)$/;
const RULE = /^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s{0,3}> ?/;
const LIST_ITEM = /^(\s*)([-*]|\d{1,9}\.)(\s+|$)/;
const TABLE_DIVIDER = /^\s*\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?)?\s*$/;

const HEADING_CLASSES = ["text-lg", "text-base", "text-sm", "text-sm text-muted-foreground"];

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    const [source, , code, label, url, bold, italic] = match;
    const key = match.index;
    nodes.push(text.slice(end, key));
    end = key + source.length;
    if (code !== undefined) {
      nodes.push(
        <code key={key} className="rounded bg-muted/50 px-1 py-0.5 text-[0.9em]">
          {code}
        </code>,
      );
    } else if (url !== undefined) {
      nodes.push(
        SAFE_URL.test(url) ? (
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2"
          >
            {renderInline(label!)}
          </a>
        ) : (
          source
        ),
      );
    } else if (bold !== undefined) {
      nodes.push(<strong key={key}>{renderInline(bold)}</strong>);
    } else {
      nodes.push(<em key={key}>{renderInline(italic!)}</em>);
    }
  }
  nodes.push(text.slice(end));
  return nodes;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function tableCells(line: string): string[] {
  const row = line.trim().replace(/^\||(?<!\\)\|$/g, "");
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function startsTable(line: string, next: string | undefined): boolean {
  return line.includes("|") && TABLE_DIVIDER.test(next ?? "");
}

function startsBlock(line: string, next: string | undefined): boolean {
  return (
    [FENCE, HEADING, RULE, QUOTE, LIST_ITEM].some((pattern) => pattern.test(line)) ||
    startsTable(line, next)
  );
}

/** A fenced code block. The copy button sits in a header bar so it never covers code. */
export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  return (
    <div className="rounded-lg border border-border bg-black/40">
      <div className="flex items-center gap-2 border-b border-border py-1 pr-1 pl-3 text-xs text-muted-foreground">
        {lang && <span className="min-w-0 truncate">{lang}</span>}
        <CopyButton text={code} label="Copy code" showLabel size="sm" className="ml-auto" />
      </div>
      <pre className="overflow-x-auto p-3 text-xs">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderBlocks(lines: string[]): ReactNode[] {
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const item = LIST_ITEM.exec(line);

    if (!line.trim()) {
      i++;
    } else if (fence) {
      const [, indent = "", ticks = "", lang] = fence;
      const closing = new RegExp(`^\\s*${ticks}\`*\\s*$`);
      const code: string[] = [];
      // An unclosed fence (still streaming) runs to the end of the content.
      for (i++; i < lines.length && !closing.test(lines[i]!); i++) {
        code.push(lines[i]!.slice(Math.min(indentOf(lines[i]!), indent.length)));
      }
      i++;
      blocks.push(<CodeBlock key={key} lang={lang} code={code.join("\n")} />);
    } else if (heading) {
      const level = heading[1]!.length;
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4";
      blocks.push(
        <Tag key={key} className={cn("font-semibold", HEADING_CLASSES[level - 1])}>
          {renderInline(heading[2]!)}
        </Tag>,
      );
      i++;
    } else if (RULE.test(line)) {
      blocks.push(<hr key={key} className="border-border" />);
      i++;
    } else if (QUOTE.test(line)) {
      const quoted: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) {
        quoted.push(lines[i]!.replace(QUOTE, ""));
      }
      blocks.push(
        <blockquote
          key={key}
          className="space-y-2 border-l-2 border-border pl-3 text-muted-foreground"
        >
          {renderBlocks(quoted)}
        </blockquote>,
      );
    } else if (startsTable(line, lines[i + 1])) {
      const header = tableCells(line);
      const rows: { key: number; cells: string[] }[] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) {
        rows.push({ key: i, cells: tableCells(lines[i]!) });
      }
      blocks.push(
        <div key={key} className="overflow-x-auto rounded-lg border border-border">
          {/* Normal wrapping keeps columns readable; the container scrolls instead. */}
          <table className="w-full text-left wrap-normal">
            <thead className="bg-muted/50">
              <tr>
                {header.map((cell, column) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: columns never reorder
                  <th key={column} className="px-3 py-1.5 font-medium">
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-t border-border">
                  {header.map((_, column) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns never reorder
                    <td key={column} className="px-3 py-1.5 align-top">
                      {renderInline(row.cells[column] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    } else if (item) {
      const indent = item[1]!.length;
      const ordered = /\d/.test(item[2]!);
      const sibling = (candidate: string) => {
        const [match, space, bullet = ""] = LIST_ITEM.exec(candidate) ?? [];
        return space?.length === indent && /\d/.test(bullet) === ordered ? match : undefined;
      };
      const items: { key: number; lines: string[] }[] = [];
      let width = 0;
      for (; i < lines.length; i++) {
        const current = lines[i]!;
        const marker = sibling(current);
        if (marker) {
          width = marker.length;
          items.push({ key: i, lines: [current.slice(width)] });
          continue;
        }
        // Deeper-indented lines (nested lists, code, continuations) belong to the current item.
        const next = current.trim() ? current : lines.slice(i + 1).find((later) => later.trim());
        if (
          next === undefined ||
          (indentOf(next) <= indent && (next === current || !sibling(next)))
        )
          break;
        items.at(-1)!.lines.push(current.slice(Math.min(indentOf(current), width)));
      }
      const Tag = ordered ? "ol" : "ul";
      blocks.push(
        <Tag
          key={key}
          start={ordered ? Number.parseInt(item[2]!, 10) : undefined}
          className={cn("space-y-1 pl-5", ordered ? "list-decimal" : "list-disc")}
        >
          {items.map((entry) => (
            <li key={entry.key} className="space-y-1">
              {renderBlocks(entry.lines)}
            </li>
          ))}
        </Tag>,
      );
    } else {
      const text = [line];
      for (i++; i < lines.length; i++) {
        const current = lines[i]!;
        if (!current.trim() || startsBlock(current, lines[i + 1])) break;
        text.push(current);
      }
      blocks.push(
        <p key={key} className="whitespace-pre-line">
          {renderInline(text.join("\n"))}
        </p>,
      );
    }
  }
  return blocks;
}

/** Renders the Markdown subset used in discussion replies as React elements (never raw HTML). */
export function MarkdownContent({ content, className }: { content: string; className?: string }) {
  return (
    <div className={cn("min-w-0 space-y-3 text-sm text-foreground wrap-anywhere", className)}>
      {renderBlocks(content.split(/\r?\n/))}
    </div>
  );
}
