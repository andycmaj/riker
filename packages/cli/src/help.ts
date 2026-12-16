// riker-tools' help pages. One renderer for its own commands and for every
// move, fed from the args each one declares (citty's ArgsDef, a MoveSpec), so
// a page names what the command takes and nothing it does not. Plain text,
// no color: agents read it as often as people do.

import { moveSummary, type MoveSpec } from "@riker/core/moves";

export const TOOLS = "riker-tools";

const WIDTH = 80;

export interface HelpArg {
  name: string;
  positional: boolean;
  // --days 3 takes a value; --all does not.
  takesValue: boolean;
  help: string;
  required: boolean;
  // Required unless this other arg is given (--file stands in for the text).
  orElse?: string;
  values?: readonly string[];
  default?: string;
  placeholder?: string;
}

export interface HelpPage {
  // The words after riker-tools: "move remind"; "" is riker-tools itself.
  path: string;
  summary: string;
  args: HelpArg[];
  // What comes after --, passed through as is (pane's command).
  rest?: { name: string; help: string };
  // A whole command line, riker-tools first.
  example?: string;
  commands?: { name: string; summary: string }[];
}

function wrap(text: string, indent: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && indent.length + line.length + 1 + word.length > WIDTH) {
      lines.push(indent + line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) {
    lines.push(indent + line);
  }
  return lines;
}

function label(arg: HelpArg): string {
  if (arg.positional) {
    return `<${arg.name}>`;
  }
  return arg.takesValue
    ? `--${arg.name} <${arg.placeholder ?? arg.name}>`
    : `--${arg.name}`;
}

function notes(arg: HelpArg): string {
  return [
    arg.required
      ? arg.orElse
        ? `required unless --${arg.orElse}`
        : "required"
      : "optional",
    ...(arg.values ? [`one of: ${arg.values.join(" | ")}`] : []),
    ...(arg.default === undefined ? [] : [`default: ${arg.default}`]),
  ].join("; ");
}

export function usageLine(page: HelpPage): string {
  const full = [TOOLS, page.path].filter(Boolean).join(" ");
  if (page.commands) {
    return `${full} <command>`;
  }
  return [
    full,
    ...page.args.map((a) =>
      a.required && !a.orElse ? label(a) : `[${label(a)}]`,
    ),
    ...(page.rest ? [`-- <${page.rest.name}...>`] : []),
  ].join(" ");
}

export function renderHelp(page: HelpPage): string {
  const full = [TOOLS, page.path].filter(Boolean).join(" ");
  const out = [...wrap(page.summary, ""), "", `Usage: ${usageLine(page)}`];
  if (page.commands) {
    const pad = Math.max(...page.commands.map((c) => c.name.length));
    out.push("", "Commands:");
    for (const c of page.commands) {
      out.push(`  ${c.name.padEnd(pad)}  ${c.summary}`);
    }
    out.push("", `Run '${full} <command> --help' for one command's arguments.`);
    return out.join("\n");
  }
  if (page.args.length || page.rest) {
    out.push("", "Arguments:");
    for (const arg of page.args) {
      out.push(`  ${label(arg)}  (${notes(arg)})`, ...wrap(arg.help, "      "));
    }
    if (page.rest) {
      out.push(
        `  -- <${page.rest.name}...>  (required)`,
        ...wrap(page.rest.help, "      "),
      );
    }
  }
  if (page.example) {
    out.push("", "Example:", `  ${page.example}`);
  }
  return out.join("\n");
}

// A move's page, from its registry entry: the task first, then its one bare
// word, then its flags in the order the move declares them.
export function movePage(verb: string, spec: MoveSpec): HelpPage {
  const orElse = new Map(
    Object.entries(spec.args).flatMap(([name, a]) =>
      a.fileInto ? [[a.fileInto, name] as const] : [],
    ),
  );
  const names = Object.keys(spec.args).sort(
    (a, b) => Number(b === spec.positional) - Number(a === spec.positional),
  );
  const args: HelpArg[] = names.map((name) => {
    const a = spec.args[name];
    return {
      name,
      positional: name === spec.positional,
      takesValue: !a.flag,
      help: a.help,
      required: Boolean(a.required),
      orElse: orElse.get(name),
      values: a.values,
      default: a.default,
    };
  });
  if (spec.task) {
    args.unshift({
      name: "task",
      positional: true,
      takesValue: true,
      help: "the task it acts on, as RIKER-0012",
      required: true,
    });
  }
  return {
    path: `move ${verb}`,
    summary: spec.help,
    args,
    example: [TOOLS, "move", verb, spec.example].filter(Boolean).join(" "),
  };
}

// `move` alone: every move and the first sentence of what it does.
export function movesPage(moves: Record<string, MoveSpec>): HelpPage {
  return {
    path: "move",
    summary:
      "Ask the running Riker to make a move. It runs the move and prints one line back.",
    args: [],
    commands: Object.entries(moves).map(([name, spec]) => ({
      name,
      summary: moveSummary(spec),
    })),
  };
}
