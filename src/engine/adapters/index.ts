import { PiAdapter } from "./pi.ts";
import type { AgentAdapter } from "./types.ts";

export {
  buildPiArgs,
  extractAssistantTextFromPiJsonl,
  getSystemPromptFilePath,
  PiAdapter,
  type PiAdapterOptions,
  type PiPromptFiles,
  resolvePromptDir,
} from "./pi.ts";
export {
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  buildStructuredOutputRepairPrompt,
  extractJsonCandidates,
  parseOrRepairStructuredOutput,
  parseStructuredOutput,
  StructuredOutputError,
  type StructuredOutputRepairOptions,
} from "./types.ts";

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  constructor(initialAdapters: AgentAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: AgentAdapter): this {
    this.adapters.set(adapter.name, adapter);
    return this;
  }

  has(name: string): boolean {
    return this.adapters.has(name);
  }

  get(name: string): AgentAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) {
      const available = [...this.adapters.keys()].sort().join(", ") || "(none)";
      throw new Error(`Unknown agent adapter harness "${name}". Registered adapters: ${available}`);
    }
    return adapter;
  }

  list(): string[] {
    return [...this.adapters.keys()].sort();
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  return new AdapterRegistry([new PiAdapter()]);
}
