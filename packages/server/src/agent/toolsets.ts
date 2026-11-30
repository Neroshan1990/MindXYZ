import { z } from 'zod';
import type { ToolRegistry } from '../tools';
import { SYSTEM_PROMPT, SYSTEM_PROMPT_V2, SYSTEM_PROMPT_V3 } from './prompt';
import type { ProviderTool } from './provider';

/**
 * What a conversation is sent besides its messages: the system prompt and the tool list. Both must
 * stay byte-identical for a conversation's whole life (the prompt cache and preserved thinking
 * check the prefix), so each conversation records the version it started with, and a new version
 * is added here (never an old one changed) when tools or the prompt change. Conversations started
 * before keep theirs. test/fixtures/agent-toolset-v1.json pins version 1.
 */

interface Toolset {
  system: string;
  /** Tool names in the order they are sent. */
  tools: readonly string[];
}

const V1_TOOLS = [
  'list_files',
  'read_file',
  'write_file',
  'edit_file',
  'create_folder',
  'move',
  'delete',
  'find_files',
  'search_text',
  'git_status',
  'git_diff',
  'run_command',
  'open_in_editor',
] as const;

const CODE_TOOLS = ['outline', 'find_symbol', 'repo_map', 'read_symbol'] as const;
const GRAPH_TOOLS = ['find_references', 'call_hierarchy', 'impact'] as const;

export const TOOLSETS: Record<number, Toolset> = {
  1: { system: SYSTEM_PROMPT, tools: V1_TOOLS },
  // 2026-12-01: the code index (test/fixtures/agent-toolset-v2.json).
  2: {
    system: SYSTEM_PROMPT_V2,
    tools: [...V1_TOOLS.slice(0, 11), ...CODE_TOOLS, ...V1_TOOLS.slice(11)],
  },
  // 2026-12-01: the code graph (imports and calls).
  3: {
    system: SYSTEM_PROMPT_V3,
    tools: [...V1_TOOLS.slice(0, 11), ...CODE_TOOLS, ...GRAPH_TOOLS, ...V1_TOOLS.slice(11)],
  },
};

/** The version new conversations get. */
export const CURRENT_TOOLSET = 3;

export interface ResolvedToolset {
  system: string;
  tools: ProviderTool[];
}

/** A tool as the model sees it: name, description and JSON schema. */
export function providerTool(registry: ToolRegistry, name: string): ProviderTool {
  const t = registry.get(name);
  if (!t) throw new Error(`Tool set names a tool the registry lacks: ${name}`);
  const schema = z.toJSONSchema(t.input, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return { name: t.name, description: t.description, input_schema: schema };
}

/** Every tool set, built once from the registry (a missing tool fails at startup, not mid-run). */
export function resolveToolsets(registry: ToolRegistry): Map<number, ResolvedToolset> {
  const out = new Map<number, ResolvedToolset>();
  for (const [v, set] of Object.entries(TOOLSETS)) {
    out.set(Number(v), {
      system: set.system,
      tools: set.tools.map((name) => providerTool(registry, name)),
    });
  }
  return out;
}
