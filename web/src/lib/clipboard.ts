/** Plain-text copying, including on insecure origins where `navigator.clipboard` is missing. */

/** Selects the text in an off-screen `<textarea>` and runs the legacy copy command. */
function copyWithExecCommand(text: string): boolean {
  if (typeof document === "undefined") return false;
  let textarea: HTMLTextAreaElement | undefined;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    // A modal dialog's focus trap steals focus from anything mounted outside of it.
    const host = document.activeElement?.closest('[role="dialog"]') ?? document.body;
    host.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange?.(0, textarea.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

/** Resolves `false` instead of rejecting when the text could not be copied. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or the document lost focus: try the legacy command.
  }
  return copyWithExecCommand(text);
}
