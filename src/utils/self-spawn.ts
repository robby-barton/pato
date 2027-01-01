/**
 * Re-invoking this CLI, whether it is a compiled Bun executable or a script run by `bun`.
 */
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export interface SelfSpawnOptions {
  bunMain?: string;
  execPath?: string;
  /** The script handed to `bun`; unused by a compiled binary. */
  entryScriptPath?: string;
}

/** Where Bun mounts the files embedded in a compiled executable, on POSIX and Windows. */
const BUN_VIRTUAL_ROOTS = ["/$bunfs/", "B:/~BUN/", "B:\\~BUN\\"];

export function isCompiledBinary({
  bunMain = Bun.main,
  execPath = process.execPath,
}: Pick<SelfSpawnOptions, "bunMain" | "execPath"> = {}): boolean {
  if (BUN_VIRTUAL_ROOTS.some((root) => bunMain.startsWith(root))) return true;
  const runtime = basename(execPath).toLowerCase();
  return runtime !== "bun" && runtime !== "bun.exe";
}

/** The command running this CLI with `args`. */
export function getSelfSpawnCommand(args: string[], options: SelfSpawnOptions = {}): string[] {
  const {
    execPath = process.execPath,
    entryScriptPath = fileURLToPath(new URL("../cli.ts", import.meta.url)),
  } = options;
  if (isCompiledBinary(options)) return [execPath, ...args];
  return [execPath, entryScriptPath, ...args];
}
