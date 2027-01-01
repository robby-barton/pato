/** Registry of the web UI files embedded into a compiled `pato` binary; empty otherwise. */

let embeddedAssets: Record<string, string> | null = null;

/** Registers files by URL path; each value is a path `Bun.file` can read. */
export function registerEmbeddedUiAssets(assets: Record<string, string>): void {
  embeddedAssets = Object.fromEntries(
    Object.entries(assets).map(([key, path]) => [
      `/${key.replaceAll("\\", "/").replace(/^(\.?\/)+/, "")}`,
      path,
    ]),
  );
}

export function getEmbeddedUiAssets(): Record<string, string> | null {
  return embeddedAssets;
}

export function clearEmbeddedUiAssets(): void {
  embeddedAssets = null;
}
