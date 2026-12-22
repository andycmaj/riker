// Riker's answer to Codex's approval requests, from the same allow rules a
// claude call gets (`Read`, `Bash(gh pr view:*)`, `Write(./**)`). Under the
// `untrusted` policy every command asks, and an accepted one may write past
// Codex's writable roots (docs/proof/codex-app-server-probe.md, runs 6, 7
// and 10), so these rules are the gate. They fail closed: a chain (`&&`, `||`,
// `;`, `|`) passes only when every command in it does, anything else the
// shell would act on (a redirect, `$`, a backtick, a subshell) is declined,
// as is a command no rule names, and the decline is reported like a claude
// permission denial so the turn shows what to grant.

import { isAbsolute, relative, resolve } from "node:path";
import type { ApprovalDecision, CommandAction } from "./protocol";

export interface Rules {
  read: boolean;
  grep: boolean;
  glob: boolean;
  commands: { prefix: string; exact: boolean }[];
  writes: InstanceType<typeof Bun.Glob>[];
}

const RULE = /^(\w+)(?:\((.*)\))?$/;

export function parseRules(allow: readonly string[] = []): Rules {
  const rules: Rules = {
    read: false,
    grep: false,
    glob: false,
    commands: [],
    writes: [],
  };
  for (const rule of allow) {
    const m = rule.match(RULE);
    if (!m) {
      continue;
    }
    const [, tool, spec] = m;
    if (spec === undefined) {
      rules.read ||= tool === "Read";
      rules.grep ||= tool === "Grep";
      rules.glob ||= tool === "Glob";
    } else if (tool === "Bash") {
      rules.commands.push(
        spec.endsWith(":*")
          ? { prefix: spec.slice(0, -2), exact: false }
          : { prefix: spec, exact: true },
      );
    } else if ((tool === "Write" || tool === "Edit") && spec.startsWith("./")) {
      rules.writes.push(new Bun.Glob(spec.slice(2)));
    }
  }
  return rules;
}

// Codex runs every command through the user's shell: `/bin/zsh -lc 'ls'`.
const WRAPPED = /^\S*\/(?:ba|z)?sh -lc (.*)$/s;

export function unwrap(command: string): string {
  const m = command.match(WRAPPED);
  if (!m?.[1]) {
    return command.trim();
  }
  const arg = m[1].trim();
  if (arg.length > 1 && arg.startsWith("'") && arg.endsWith("'")) {
    const inner = arg.slice(1, -1);
    return inner.includes("'") ? arg : inner;
  }
  if (arg.length > 1 && arg.startsWith('"') && arg.endsWith('"')) {
    return arg.slice(1, -1).replace(/\\"/g, '"');
  }
  return arg;
}

// Outside quotes, these run or redirect something a rule cannot see.
const UNSAFE = new Set(["<", ">", "`", "$", "(", ")", "\\", "\n", "&"]);

// The simple commands a chain joins (`a && b`, `a | b`, `a; b`), split
// outside quotes; null when anything else is there: a redirect, a
// substitution, a subshell, a background `&`, an unclosed quote.
export function splitCommand(command: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && (ch === "$" || ch === "`" || ch === "\\")) {
        return null;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      parts.push(current);
      current = "";
      continue;
    }
    if (UNSAFE.has(ch)) {
      return null;
    }
    current += ch;
  }
  if (quote) {
    return null;
  }
  parts.push(current);
  const trimmed = parts.map((p) => p.trim());
  return trimmed.some((p) => !p) ? null : trimmed;
}

export interface Answer {
  decision: ApprovalDecision;
  // The call as a claude denial reads ("Bash gh api x"), when declined.
  denied?: string;
}

function commandAllowed(command: string, rules: Rules): boolean {
  return rules.commands.some((r) =>
    r.exact
      ? command === r.prefix
      : command === r.prefix || command.startsWith(`${r.prefix} `),
  );
}

function actionAllowed(action: CommandAction, rules: Rules): boolean {
  switch (action.type) {
    case "read":
      return rules.read;
    case "search":
      return rules.grep;
    case "listFiles":
      return rules.glob;
    default:
      return false;
  }
}

export function decideCommand(
  command: string | null | undefined,
  actions: readonly CommandAction[] | null | undefined,
  rules: Rules,
): Answer {
  const inner = unwrap(command ?? "");
  const declined = { decision: "decline", denied: `Bash ${inner}` } as const;
  const parts = inner ? splitCommand(inner) : null;
  if (!parts) {
    return declined;
  }
  // Each simple command must be allowed: by a Bash rule, or as a read,
  // search or listing Codex parsed it to, where Read, Grep or Glob is.
  const allowed = parts.every(
    (part) =>
      commandAllowed(part, rules) ||
      (actions ?? []).some(
        (a) => a.command === part && actionAllowed(a, rules),
      ) ||
      (parts.length === 1 &&
        actions?.length === 1 &&
        actionAllowed(actions[0]!, rules)),
  );
  return allowed ? { decision: "accept" } : declined;
}

// A file change is accepted when every path lies under the work folder and
// a write rule matches it.
export function decideFileChange(
  paths: readonly string[],
  cwd: string,
  rules: Rules,
): Answer {
  for (const path of paths) {
    const rel = relative(cwd, resolve(cwd, path));
    const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    if (!inside || !rules.writes.some((glob) => glob.match(rel))) {
      return { decision: "decline", denied: `Write ${path}` };
    }
  }
  return paths.length
    ? { decision: "accept" }
    : { decision: "decline", denied: "Write (no path given)" };
}
