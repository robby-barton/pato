import { afterEach, describe, expect, test } from "bun:test";
import { copyToClipboard } from "./clipboard.ts";

const realGlobals = (["navigator", "document"] as const).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
afterEach(() => {
  for (const [name, descriptor] of realGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

function stubGlobal(name: "navigator" | "document", value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** An async Clipboard API that records writes, then fails with `error` if given. */
function stubClipboard(error?: Error): string[] {
  const written: string[] = [];
  stubGlobal("navigator", {
    clipboard: {
      writeText: async (text: string) => {
        written.push(text);
        if (error) throw error;
      },
    },
  });
  return written;
}

/** Just enough DOM for the fallback, recording what `execCommand` saw at copy time. */
function stubDocument(execCommand: () => boolean = () => true) {
  const attached: unknown[] = [];
  const copies: unknown[] = [];
  let selection: [number, number] | undefined;
  const textarea = {
    value: "",
    readOnly: false,
    style: {} as Record<string, string>,
    select() {
      selection = [0, this.value.length];
    },
    setSelectionRange(start: number, end: number) {
      selection = [start, end];
    },
    remove() {
      attached.splice(attached.indexOf(this), 1);
    },
  };
  stubGlobal("document", {
    body: { appendChild: (node: unknown) => attached.push(node) },
    createElement: (tag: string) => {
      expect(tag).toBe("textarea");
      return textarea;
    },
    execCommand: (command: string) => {
      copies.push({
        command,
        value: textarea.value,
        selection,
        readOnly: textarea.readOnly,
        style: { ...textarea.style },
        attached: attached.includes(textarea),
      });
      return execCommand();
    },
  });
  return { attached, copies };
}

const TEXT = "# Title\n\n```sh\nbun test\n```\n";

const FALLBACK_COPY = {
  command: "copy",
  value: TEXT,
  selection: [0, TEXT.length],
  readOnly: true,
  style: { position: "fixed", left: "-9999px" },
  attached: true,
};

describe("copyToClipboard", () => {
  test("writes through the async Clipboard API without touching the DOM", async () => {
    const written = stubClipboard();
    const dom = stubDocument();

    expect(await copyToClipboard(TEXT)).toBe(true);
    expect(written).toEqual([TEXT]);
    expect(dom.copies).toEqual([]);
  });

  test("falls back to a temporary textarea without navigator.clipboard", async () => {
    for (const navigator of [undefined, {}]) {
      stubGlobal("navigator", navigator);
      const dom = stubDocument();

      expect(await copyToClipboard(TEXT)).toBe(true);
      expect(dom.copies).toEqual([FALLBACK_COPY]);
      expect(dom.attached).toEqual([]);
    }
  });

  test("mounts the textarea inside the dialog holding focus, out of reach of its trap", async () => {
    stubGlobal("navigator", {});
    const dom = stubDocument();
    const inDialog: unknown[] = [];
    const dialog = {
      appendChild: (node: unknown) => {
        inDialog.push(node);
        dom.attached.push(node);
      },
    };
    Object.assign(document, {
      activeElement: {
        closest: (selector: string) => (selector === '[role="dialog"]' ? dialog : null),
      },
    });

    expect(await copyToClipboard(TEXT)).toBe(true);
    expect(inDialog).toHaveLength(1);
    expect(dom.copies).toEqual([FALLBACK_COPY]);
    expect(dom.attached).toEqual([]);
  });

  test("falls back when writeText rejects", async () => {
    const written = stubClipboard(new Error("NotAllowedError"));
    const dom = stubDocument();

    expect(await copyToClipboard(TEXT)).toBe(true);
    expect(written).toEqual([TEXT]);
    expect(dom.copies).toEqual([FALLBACK_COPY]);
    expect(dom.attached).toEqual([]);
  });

  test("reports failure and removes the textarea when execCommand returns false", async () => {
    stubClipboard(new Error("NotAllowedError"));
    const dom = stubDocument(() => false);

    expect(await copyToClipboard(TEXT)).toBe(false);
    expect(dom.copies).toHaveLength(1);
    expect(dom.attached).toEqual([]);
  });

  test("reports failure and removes the textarea when execCommand throws", async () => {
    stubGlobal("navigator", {});
    const dom = stubDocument(() => {
      throw new Error("SecurityError");
    });

    expect(await copyToClipboard(TEXT)).toBe(false);
    expect(dom.copies).toHaveLength(1);
    expect(dom.attached).toEqual([]);
  });

  test("reports failure without a clipboard or a document", async () => {
    stubGlobal("navigator", undefined);
    stubGlobal("document", undefined);

    expect(await copyToClipboard(TEXT)).toBe(false);
  });
});
