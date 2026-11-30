import path from 'node:path';
import type { AgentMode, AgentRule, TokenScope } from '@mindxyz/shared';

/**
 * What the agent may do on its own. Modes set the default for each kind of tool; rules adjust it
 * for particular paths or commands. Order: deny rules, then Plan mode, then ask rules, then allow
 * rules, then the mode's default.
 *
 * These are guardrails against mistakes, not a security boundary: an allowed command can do
 * anything the terminal user can, and a command can be written in many ways a pattern does not
 * foresee. The boundaries are the separate terminal user, undo snapshots, the spending caps and
 * Stop. Allow rules therefore never match commands that chain or redirect (`;`, `&&`, `|`, `>`,
 * `$(…)`, backquotes, newlines); deny and ask rules are checked against each part of such a command.
 */

export interface PolicyTool {
  name: string;
  tag: TokenScope;
}

export type Decision =
  | { action: 'allow'; rule?: string }
  | { action: 'ask'; rule?: string }
  | { action: 'deny'; reason: string };

// ---------------------------------------------------------------- what a call is about

/** The strings rules are matched against: paths for file tools, the command for run_command. */
export function subjectsOf(toolName: string, input: unknown): string[] {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
  if (toolName === 'run_command') return [str('command')?.trim() ?? ''];
  if (toolName === 'move')
    return [normalizePath(str('from') ?? ''), normalizePath(str('to') ?? '')];
  const p = str('path');
  return p === undefined ? [''] : [normalizePath(p)];
}

/** Workspace paths as rules see them: no leading ./ or /, no doubled slashes, .. resolved. */
export function normalizePath(p: string): string {
  const n = path.posix.normalize(p.replaceAll('\\', '/')).replace(/^(\.\/|\/)+/, '');
  return n === '.' ? '' : n.replace(/\/$/, '');
}

const SHELL_CONTROL = /[;&|`$<>\n()]/;

/** A command that chains, pipes, redirects or substitutes: never auto-allowed by a rule. */
export const isCompoundCommand = (command: string) => SHELL_CONTROL.test(command);

/** The parts of a chained command, for deny and ask rules. */
export function commandParts(command: string): string[] {
  const parts = command
    .split(/\s*(?:;|&&|\|\||\||&|\n)\s*/)
    .map((s) => s.replace(/^[({\s]+|[)}\s]+$/g, '').trim())
    .filter(Boolean);
  return [command.trim(), ...parts];
}

// ---------------------------------------------------------------- patterns

interface ParsedRule {
  tool: string;
  /** null: any input. */
  arg: string | null;
}

export function parseRule(pattern: string): ParsedRule {
  const m = /^(\*|[a-z_]+)(?:\((.*)\))?$/s.exec(pattern.trim());
  if (!m) return { tool: '\0', arg: null }; // matches nothing
  return { tool: m[1]!, arg: m[2] ?? null };
}

/**
 * Glob to RegExp. Paths: `**` any characters, `*` and `?` within one folder name. Commands: `*`
 * any characters. A backslash makes the next character literal.
 */
export function globToRegExp(glob: string, kind: 'path' | 'command'): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\' && i + 1 < glob.length) {
      re += escapeRe(glob[++i]!);
    } else if (c === '*') {
      if (kind === 'path' && glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?'; // "docs/**/x" matches docs/x too
        } else re += '.*';
      } else re += kind === 'path' ? '[^/]*' : '[\\s\\S]*';
    } else if (c === '?') {
      re += kind === 'path' ? '[^/]' : '.';
    } else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`, 's');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Literal text as a pattern argument (for "Approve always"). */
export const escapeGlob = (s: string) => s.replace(/[\\*?]/g, '\\$&');

type Purpose = 'allow' | 'block';

/**
 * Whether a rule applies to this call. For allow rules every subject must match (a move needs both
 * ends allowed) and compound commands never match; for deny and ask rules one match is enough,
 * and each part of a compound command is tried.
 */
/**
 * Tools that read a file's contents like read_file does: a rule written for read_file (say "deny
 * read_file(secrets/**)") covers them too.
 */
const RULE_ALIASES: Record<string, string> = { read_symbol: 'read_file', outline: 'read_file' };

export function ruleMatches(
  rule: string,
  toolName: string,
  input: unknown,
  purpose: Purpose,
): boolean {
  const { tool, arg } = parseRule(rule);
  if (tool !== '*' && tool !== toolName && tool !== RULE_ALIASES[toolName]) return false;
  if (arg === null) return true;
  const kind = toolName === 'run_command' ? 'command' : 'path';
  const re = globToRegExp(kind === 'path' ? normalizePath(arg) : arg.trim(), kind);
  const subjects = subjectsOf(toolName, input);
  if (kind === 'command') {
    const command = subjects[0]!;
    if (purpose === 'allow') return !isCompoundCommand(command) && re.test(command);
    return commandParts(command).some((part) => re.test(part));
  }
  return purpose === 'allow' ? subjects.every((s) => re.test(s)) : subjects.some((s) => re.test(s));
}

// ---------------------------------------------------------------- the decision

const modeDefault = (mode: AgentMode, tag: TokenScope): 'allow' | 'ask' => {
  if (tag === 'read') return 'allow';
  if (mode === 'auto') return 'allow';
  if (mode === 'auto-edit') return tag === 'execute' ? 'ask' : 'allow';
  return 'ask';
};

export function decide(
  mode: AgentMode,
  rules: readonly AgentRule[],
  tool: PolicyTool,
  input: unknown,
): Decision {
  const matching = (action: AgentRule['action']) =>
    rules.find(
      (r) =>
        r.action === action &&
        ruleMatches(r.pattern, tool.name, input, action === 'allow' ? 'allow' : 'block'),
    );

  const deny = matching('deny');
  if (deny) return { action: 'deny', reason: `Blocked by the rule "deny ${deny.pattern}".` };
  if (mode === 'plan' && tool.tag !== 'read') {
    return {
      action: 'deny',
      reason:
        'Plan mode: only reading and searching are allowed. Describe the change you would make ' +
        'instead; the user can switch modes to let you make it.',
    };
  }
  const ask = matching('ask');
  if (ask) return { action: 'ask', rule: ask.pattern };
  const allow = matching('allow');
  if (allow) return { action: 'allow', rule: allow.pattern };
  return { action: modeDefault(mode, tool.tag) };
}

/**
 * The allow rule "Approve always" adds for a call: exactly this path or command. null when no
 * such rule would ever match (compound commands, moves).
 */
export function alwaysRuleFor(toolName: string, input: unknown): string | null {
  if (toolName === 'move') return null;
  const [subject] = subjectsOf(toolName, input);
  if (toolName === 'run_command') {
    if (!subject || isCompoundCommand(subject)) return null;
    return `run_command(${escapeGlob(subject)})`;
  }
  return `${toolName}(${escapeGlob(subject ?? '')})`;
}
