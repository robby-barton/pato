import { describe, expect, test } from "bun:test";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CopyButton, type CopyButtonProps } from "./CopyButton.tsx";
import { CodeBlock, MarkdownContent } from "./MarkdownContent.tsx";

/**
 * Markup inside the root wrapper, with class attributes removed and copy buttons collapsed to
 * `<button/>` to keep assertions structural.
 */
function render(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownContent, { content }))
    .replace(/ class="[^"]*"/g, "")
    .replace(/<button[\s\S]*?<\/button>/g, "<button/>")
    .replace(/^<div>|<\/div>$/g, "");
}

/** Props of every `<CopyButton>` in the element tree. Both components walked here are hook-free. */
function copyButtons(node: ReactNode): CopyButtonProps[] {
  if (Array.isArray(node)) return node.flatMap(copyButtons);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  if (node.type === CopyButton) return [node.props as unknown as CopyButtonProps];
  if (node.type === CodeBlock) {
    return copyButtons(CodeBlock(node.props as unknown as Parameters<typeof CodeBlock>[0]));
  }
  return copyButtons(node.props.children);
}

function copiedTexts(content: string): string[] {
  return copyButtons(MarkdownContent({ content })).map((button) => button.text);
}

describe("MarkdownContent blocks", () => {
  test("renders headings, paragraphs, and horizontal rules", () => {
    expect(render("# One\n## Two\n### Three\n#### Four\n\nfirst\nsecond\n\n---\nlast")).toBe(
      "<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><p>first\nsecond</p><hr/><p>last</p>",
    );
  });

  test("renders unordered and ordered lists, keeping the ordered start number", () => {
    expect(render("- apple\n* banana\n\n3. cherry\n4. damson")).toBe(
      "<ul><li><p>apple</p></li><li><p>banana</p></li></ul>" +
        '<ol start="3"><li><p>cherry</p></li><li><p>damson</p></li></ol>',
    );
  });

  test("nests indented lists and code under their list item", () => {
    expect(
      render("1. outer\n   - inner\n\n   ```sh\n   ls\n     -la\n   ```\n\n2. next\n\nafter"),
    ).toBe(
      '<ol start="1"><li><p>outer</p><ul><li><p>inner</p></li></ul>' +
        "<div><div><span>sh</span><button/></div><pre><code>ls\n  -la</code></pre></div></li>" +
        "<li><p>next</p></li></ol><p>after</p>",
    );
  });

  test("renders blockquotes containing other blocks", () => {
    expect(render("> quoted **words**\n> - point\nplain")).toBe(
      "<blockquote><p>quoted <strong>words</strong></p><ul><li><p>point</p></li></ul></blockquote>" +
        "<p>plain</p>",
    );
  });

  test("renders GFM tables with inline spans, escaped pipes, and short rows", () => {
    expect(render("intro\n| Name | Value |\n|:--|--:|\n| `a\\|b` | **two** |\n| only |")).toBe(
      "<p>intro</p><div><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>" +
        "<tr><td><code>a|b</code></td><td><strong>two</strong></td></tr>" +
        "<tr><td>only</td><td></td></tr></tbody></table></div>",
    );
  });
});

describe("MarkdownContent code fences", () => {
  test("keeps fenced code verbatim with its language header", () => {
    expect(render("```ts\n# not a heading\n\n**raw** [x](https://x.dev) <b>\n```\ndone")).toBe(
      "<div><div><span>ts</span><button/></div><pre><code># not a heading\n\n**raw** [x](https://x.dev) &lt;b&gt;" +
        "</code></pre></div><p>done</p>",
    );
  });

  test("only a fence at least as long as the opener closes the block", () => {
    expect(render("````md\n```\ninner\n```\n````")).toBe(
      "<div><div><span>md</span><button/></div><pre><code>```\ninner\n```</code></pre></div>",
    );
  });

  test("renders an unclosed fence from a streaming reply as code", () => {
    expect(render("Running:\n```bash\nbun test\n- not a list")).toBe(
      "<p>Running:</p><div><div><span>bash</span><button/></div>" +
        "<pre><code>bun test\n- not a list</code></pre></div>",
    );
    expect(render("```")).toBe("<div><div><button/></div><pre><code></code></pre></div>");
  });
});

describe("MarkdownContent code copy buttons", () => {
  test("labels the button and keeps it in the header, outside the code", () => {
    const html = renderToStaticMarkup(createElement(MarkdownContent, { content: "```\nls\n```" }));
    expect(html).toMatch(/<button[^>]*aria-label="Copy code"[\s\S]*<\/button><\/div><pre/);
    expect(html).toContain('<span aria-live="polite">Copy code</span>');
    expect(html).toContain("ml-auto");
    expect(html).not.toContain('disabled=""');
  });

  test.each([
    [
      "with a language tag",
      "```ts\nconst a = 1;\n\n  **b** <c>\n```",
      "const a = 1;\n\n  **b** <c>",
    ],
    [
      "without a language tag",
      "before\n```\n  indented\ntrailing  \n```\nafter",
      "  indented\ntrailing  ",
    ],
    [
      "nested under list items",
      "- a\n  1. b\n\n     ```sh\n     cd x\n       ls\n     ```",
      "cd x\n  ls",
    ],
    ["in a longer fence", "````md\n```js\nrun()\n```\n````", "```js\nrun()\n```"],
    ["still streaming", "```bash\nbun test\n- not a list", "bun test\n- not a list"],
  ])("copies the verbatim code of a block %s", (_name, content, code) => {
    expect(copiedTexts(content)).toEqual([code]);
  });

  test("gives each block its own code", () => {
    expect(copiedTexts("```sh\nfirst\n```\n> ```\n> second\n> ```\n```\nthird\n```")).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  test.each(["```", "```ts\n"])("disables copying for the empty streaming fence %j", (content) => {
    expect(copiedTexts(content)).toEqual([""]);
    expect(renderToStaticMarkup(createElement(MarkdownContent, { content }))).toContain(
      'disabled=""',
    );
  });
});

describe("MarkdownContent inline spans", () => {
  test("renders bold, italic, bold italic, and inline code", () => {
    expect(render("**bold** *italic* ***both*** `**code**`")).toBe(
      "<p><strong>bold</strong> <em>italic</em> <strong><em>both</em></strong> " +
        "<code>**code**</code></p>",
    );
  });

  test("leaves globs, arithmetic, and unfinished markers alone", () => {
    const text = "src/**/*.ts and *.tsx, 2 * 3 * 4, **unfinished";
    expect(render(text)).toBe(`<p>${text}</p>`);
    expect(render("**Edit `src/**/*.ts`**")).toBe(
      "<p><strong>Edit <code>src/**/*.ts</code></strong></p>",
    );
  });
});

describe("MarkdownContent links", () => {
  test.each(["https://example.com/a_(b)", "http://example.com", "#/runs/abc"])(
    "links %s in a new tab",
    (url) => {
      expect(render(`see [the **docs**](${url})`)).toBe(
        `<p>see <a href="${url}" target="_blank" rel="noopener noreferrer">` +
          "the <strong>docs</strong></a></p>",
      );
    },
  );

  test.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html;base64,PHA+",
    "vbscript:x",
    "//evil.example",
  ])("renders %s as plain text", (url) => {
    const html = render(`[click](${url})`);
    expect(html).toBe(`<p>[click](${url})</p>`);
    expect(html).not.toContain("href");
  });

  test("escapes raw HTML", () => {
    expect(render('<img src=x onerror="alert(1)">')).toBe(
      "<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>",
    );
  });
});

describe("MarkdownContent layout", () => {
  test("scrolls wide code and tables inside their own containers", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: "```\nlong\n```\n\n| a |\n|---|\n| b |",
        className: "extra-class",
      }),
    );
    expect(html).toContain('<pre class="overflow-x-auto');
    expect(html).toMatch(/<div class="overflow-x-auto[^"]*"><table/);
    expect(html).toContain("extra-class");
  });
});
