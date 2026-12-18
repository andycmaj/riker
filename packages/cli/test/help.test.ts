// Every riker-tools command and every move has a whole help page: each arg
// it declares described, whether it is required, the values it takes, a
// usage line, and an example that calls it with only what it declares.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { argText, badValue, MOVES, moveSummary } from "@riker/core/moves";
import { renderHelp, TOOLS, usageLine, type HelpPage } from "../src/help";
import { allCommands, pageOf, resolveArgv } from "../src/tools";

const ENTRY = join(import.meta.dir, "../src/riker-tools.ts");

const pages = allCommands().map(({ path, cmd }) => pageOf(path, cmd));
const leaves = pages.filter((p) => !p.commands);

// A command line's words, quotes taken off (the examples are shell lines).
function words(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map(
    (m) => m[1] ?? m[2] ?? m[3],
  );
}

// What a page lacks, in words; [] when it is whole.
function gaps(page: HelpPage): string[] {
  const out: string[] = [];
  const at = page.path;
  if (!page.summary.trim()) {
    out.push(`${at}: no summary`);
  }
  for (const arg of page.args) {
    if (!arg.help.trim()) {
      out.push(`${at}: ${arg.name} has no help`);
    }
  }
  if (!page.example) {
    out.push(`${at}: no example`);
    return out;
  }
  const prefix = [TOOLS, ...page.path.split(" ")];
  const given = words(page.example);
  if (given.slice(0, prefix.length).join(" ") !== prefix.join(" ")) {
    out.push(`${at}: example does not start with ${prefix.join(" ")}`);
    return out;
  }
  const flags = new Set<string>();
  let positionals = 0;
  const rest = given.slice(prefix.length);
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === "--") {
      break;
    }
    if (!word.startsWith("--")) {
      positionals++;
      continue;
    }
    const name = word.slice(2);
    const arg = page.args.find((a) => !a.positional && a.name === name);
    if (!arg) {
      out.push(`${at}: example gives --${name}, which it does not declare`);
      continue;
    }
    flags.add(name);
    if (arg.takesValue) {
      const value = rest[++i] ?? "";
      if (
        arg.values &&
        !arg.values.some((v) => v.toLowerCase() === value.toLowerCase())
      ) {
        out.push(`${at}: example gives --${name} ${value}, not one it takes`);
      }
    }
  }
  const positional = page.args.filter((a) => a.positional);
  const needed = positional.filter((a) => a.required && !a.orElse).length;
  if (positionals < needed || positionals > positional.length) {
    out.push(
      `${at}: example gives ${positionals} bare words; it takes ${needed} to ${positional.length}`,
    );
  }
  for (const arg of page.args) {
    if (
      !arg.positional &&
      arg.required &&
      !flags.has(arg.name) &&
      !(arg.orElse && flags.has(arg.orElse))
    ) {
      out.push(`${at}: example leaves out required --${arg.name}`);
    }
  }
  return out;
}

const flat = (s: string) => s.replace(/\s+/g, " ");

describe("help pages", () => {
  test("every command and move is listed, each move at move <verb>", () => {
    const paths = new Set(leaves.map((p) => p.path));
    for (const verb of Object.keys(MOVES)) {
      expect(paths.has(`move ${verb}`)).toBe(true);
    }
    expect(paths.has("done")).toBe(true);
    expect(paths.has("knowledge add")).toBe(true);
  });

  test("no command or move lacks help for an arg, an example or a summary", () => {
    expect(leaves.flatMap(gaps)).toEqual([]);
  });

  test("the check names an arg declared with no help", () => {
    const page: HelpPage = {
      path: "move remind",
      summary: "Put the task away",
      args: [
        {
          name: "days",
          positional: false,
          takesValue: true,
          help: "",
          required: true,
        },
      ],
      example: "riker-tools move remind --nope",
    };
    expect(gaps(page)).toEqual([
      "move remind: days has no help",
      "move remind: example gives --nope, which it does not declare",
      "move remind: example leaves out required --days",
    ]);
  });

  test("each page shows its usage, every arg's help and its example", () => {
    for (const page of leaves) {
      const text = renderHelp(page);
      expect(text).toContain(`Usage: ${usageLine(page)}`);
      for (const arg of page.args) {
        expect(flat(text)).toContain(flat(arg.help));
        expect(text).toMatch(arg.required ? /\(required/ : /\(optional/);
        if (arg.values) {
          expect(text).toContain(`one of: ${arg.values.join(" | ")}`);
        }
      }
      expect(text).toContain(`Example:\n  ${page.example}`);
    }
  });

  test("a move's page names its values, its default and what stands in for an arg", () => {
    const link = renderHelp(pageOf("move link", findCommand("move link")));
    expect(link).toContain(
      "--as <as>  (optional; one of: refs | follows | works_on | reviews; default: refs)",
    );
    expect(link).toContain("Usage: riker-tools move link <task> <url>");
    const note = renderHelp(pageOf("move note", findCommand("move note")));
    expect(note).toContain("<text>  (required unless --file)");
  });

  test("move alone lists every move with the first sentence of its help", () => {
    const text = renderHelp(pageOf("move", findCommand("move")));
    const width = Math.max(...Object.keys(MOVES).map((verb) => verb.length));
    for (const [verb, spec] of Object.entries(MOVES)) {
      expect(text).toContain(`  ${verb.padEnd(width)}  ${moveSummary(spec)}`);
    }
  });
});

function findCommand(path: string) {
  const found = allCommands().find((c) => c.path === path);
  if (!found) {
    throw new Error(`no command ${path}`);
  }
  return found.cmd;
}

describe("move values", () => {
  test("a value a move does not take is refused, without case", () => {
    expect(badValue(MOVES.priority, { level: "nope" })).toBe(
      "--level takes urgent | important | regular: got nope",
    );
    expect(badValue(MOVES.priority, { level: "URGENT" })).toBeNull();
    expect(badValue(MOVES.win, {})).toBeNull();
  });

  test("the Assistant's line for an arg carries its values and default", () => {
    expect(argText(MOVES.link.args.as)).toBe(
      "how the task has it: refs a doc or ticket, follows a thread, works_on or reviews a PR (one of: refs | follows | works_on | reviews; default: refs)",
    );
  });
});

describe("what an argv asks for", () => {
  test("--help on a move names that move", () => {
    expect(resolveArgv(["move", "done", "--help"])).toMatchObject({
      path: "move done",
      help: true,
      bare: false,
    });
  });

  test("a group with no command named is bare; an unknown one is citty's", () => {
    expect(resolveArgv(["move"])).toMatchObject({ path: "move", bare: true });
    expect(resolveArgv([])).toMatchObject({ path: "", bare: true });
    expect(resolveArgv(["move", "nosuch"]).bare).toBe(false);
  });

  test("a --help after -- belongs to pane's command", () => {
    expect(
      resolveArgv(["pane", "--wait", "--", "revdiff", "--help"]).help,
    ).toBe(false);
  });

  test("a flag's value is not read as a command", () => {
    expect(
      resolveArgv(["note", "--label", "working on", "the poller"]),
    ).toMatchObject({ path: "note", help: false, bare: false });
  });
});

describe("riker-tools prints them", () => {
  const run = (args: string[]) => {
    const proc = Bun.spawnSync(["bun", ENTRY, ...args], {
      env: { ...process.env, RIKER_TASK_ID: "", RIKER_ASKED_BY: "" },
    });
    return { code: proc.exitCode, out: proc.stdout.toString() };
  };

  test("move done --help prints the move's page", () => {
    const { code, out } = run(["move", "done", "--help"]);
    expect(code).toBe(0);
    expect(out).toBe(
      `${renderHelp(pageOf("move done", findCommand("move done")))}\n`,
    );
  });

  test("move alone lists the moves and exits 0", () => {
    const { code, out } = run(["move"]);
    expect(code).toBe(0);
    expect(out).toContain("  remind  ");
  });
});
