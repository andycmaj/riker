import { expect, test } from "bun:test";
import {
  filterRelevant,
  getHelpItems,
  getScopeBindings,
  keyStrokes,
  whichKeyEntries,
} from "@andycmaj/opentui-app";
import { Commands } from "../src/commands";
import { ChildKind } from "../src/rail-child";
import { RAIL_FILTERS } from "@riker/core/rail";
import {
  BoardTab,
  actionCommand,
  actionKeys,
  buildKeymap,
  helpBindings,
  KEY_GROUP_EMPTY,
  KEY_GROUPS,
  keyTiming,
  keymap,
  legacyBinds,
  RIKER_KEY_TIMING,
  legacyKeyNames,
  type HelpCtx,
} from "../src/keymap";

function base(): HelpCtx {
  return {
    item: null,
    kind: null,
    hasDraft: false,
    live: false,
    coding: false,
    started: false,
    pr: false,
  };
}

const quiet: HelpCtx = {
  item: "task",
  kind: "coding",
  hasDraft: false,
  live: true,
  coding: true,
  started: true,
  pr: true,
};

// What the footer and ? help list from a pane: its layers innermost first,
// as the keymap reports them. Keys as spelled ("g,r"), to their command.
function shown(
  scopes: string[],
  ctx: HelpCtx,
  table = keymap,
): Map<string, string> {
  const reachable = scopes.flatMap((scope) =>
    (table[scope] ?? []).map((spec) => ({
      cmd: spec.cmd,
      keys: spec.key,
      desc: spec.desc,
      scope,
      ...(spec.relevant ? { relevant: spec.relevant.bind(spec) } : {}),
    })),
  );
  return new Map(helpBindings(reachable, ctx).map((b) => [b.keys, b.cmd]));
}

// The footer at rest: groups folded as Riker's footer folds them.
function footer(scopes: string[], ctx: HelpCtx): Map<string, string> {
  const bindings = scopes.flatMap((scope) => getScopeBindings(keymap, scope));
  const items = getHelpItems(
    filterRelevant(bindings, ctx).map((b) => ({ ...b, relevant: undefined })),
    { groups: KEY_GROUPS },
  );
  return new Map(items.map((item) => [item.keys, item.text]));
}

const MOVEMENT = new Set<string>([
  Commands.NAV_DOWN,
  Commands.NAV_UP,
  Commands.BOARD_LEFT,
  Commands.BOARD_RIGHT,
]);

// Every command has one key, the same in every scope that binds it; the
// arrows beside j/k/h/l are the only second keys.
test("each command has one key, wherever it is bound", () => {
  const keys = new Map<string, Set<string>>();
  for (const specs of Object.values(keymap)) {
    for (const spec of specs) {
      keys.set(spec.cmd, (keys.get(spec.cmd) ?? new Set()).add(spec.key));
    }
  }
  const several = [...keys]
    .filter(([cmd, set]) => set.size > 1 && !MOVEMENT.has(cmd))
    .map(([cmd, set]) => `${cmd}: ${[...set].join(", ")}`);
  expect(several).toEqual([]);
});

// A pane's keys and the app's above it: no key runs two commands there.
// The chat box is left out: its own keys (tab, up, down) take the key from
// the panes under it only while it has focus, which no other pane does.
test("in each pane, no key is bound to two commands", () => {
  const clashes: string[] = [];
  for (const scope of ["rail", "canvas", "board", "terminal"]) {
    const byKey = new Map<string, Set<string>>();
    for (const s of [scope, "app"]) {
      for (const spec of keymap[s] ?? []) {
        byKey.set(spec.key, (byKey.get(spec.key) ?? new Set()).add(spec.cmd));
      }
    }
    for (const [key, cmds] of byKey) {
      if (cmds.size > 1) {
        clashes.push(`${scope} ${key}: ${[...cmds].join(", ")}`);
      }
    }
  }
  expect(clashes).toEqual([]);
});

// A key that runs a command and starts a sequence would wait every time.
// An escape sequence never reaches the engine (the pane or box holds it), so
// its first letter never waits.
test("no key is both a command and the start of a sequence", () => {
  const both: string[] = [];
  for (const scope of ["rail", "canvas", "board", "input"]) {
    const specs = [...(keymap[scope] ?? []), ...(keymap.app ?? [])];
    const prefixes = new Set(
      specs
        .filter((s) => keyStrokes(s.key).length > 1 && !s.escape)
        .map((s) => keyStrokes(s.key)[0]),
    );
    for (const s of specs) {
      if (keyStrokes(s.key).length === 1 && prefixes.has(s.key)) {
        both.push(`${scope} ${s.key}: ${s.cmd}`);
      }
    }
  }
  expect(both).toEqual([]);
});

test("every sequence starts with a labeled group, never a movement key", () => {
  for (const specs of Object.values(keymap)) {
    for (const spec of specs) {
      const strokes = keyStrokes(spec.key);
      if (strokes.length > 1 && !spec.escape) {
        expect(
          `${spec.key} ${KEY_GROUPS[strokes[0] ?? ""] ?? "unlabeled"}`,
        ).not.toEndWith("unlabeled");
      }
    }
  }
  for (const prefix of Object.keys(KEY_GROUPS)) {
    expect(["j", "k", "h", "n", "N", "G"]).not.toContain(prefix);
  }
});

// l moves right on the Board, so its links group lives where l moves
// nothing: the rail and the Canvas, never the Board or app-wide.
test("l starts sequences only on the rail and the Canvas", () => {
  const scopes = Object.entries(keymap)
    .filter(([, specs]) => specs.some((s) => keyStrokes(s.key)[0] === "l"))
    .map(([scope, specs]) => [
      scope,
      specs.some((s) => keyStrokes(s.key).length > 1 && s.key.startsWith("l,")),
    ]);
  expect(scopes).toEqual([
    ["rail", true],
    ["canvas", true],
    ["board", false],
  ]);
});

const titles = (n: number) =>
  Array.from({ length: n }, (_, i) => `Doc ${i + 1}`);

test("l lists a digit per link the row has, 0 for the tenth, m past it", () => {
  const links = (n: number) =>
    [
      ...shown(["rail", "app"], { ...quiet, linkTitles: titles(n) }).keys(),
    ].filter((k) => k.startsWith("l,"));
  expect(links(0)).toEqual([]);
  expect(links(2)).toEqual(["l,1", "l,2"]);
  expect(links(10)).toContain("l,0");
  expect(links(10)).not.toContain("l,m");
  expect(links(11)).toContain("l,m");
  expect(links(11)).toHaveLength(11);
  const onProject = shown(["canvas", "app"], {
    ...base(),
    item: "project",
    inProject: true,
    linkTitles: titles(1),
  });
  expect(onProject.get("l,1")).toBe(Commands.LINK_1);
});

test("which-key names each link key by its title, or says there are none", () => {
  const reachable = ["rail", "app"].flatMap((scope) =>
    getScopeBindings(keymap, scope),
  );
  const popup = (linkTitles: string[]) =>
    whichKeyEntries(
      reachable,
      "l",
      KEY_GROUPS,
      { ...quiet, linkTitles },
      {
        empty: KEY_GROUP_EMPTY,
      },
    ).map((e) => `${e.key} ${e.desc}`);
  expect(popup(["Design doc", "Incident thread"])).toEqual([
    "1 Design doc",
    "2 Incident thread",
  ]);
  const twelve = popup(titles(12));
  expect(twelve).toHaveLength(11);
  expect(twelve[9]).toBe("0 Doc 10");
  expect(twelve[10]).toBe("m +2 more: pick from all");
  expect(popup([])).toEqual([" no links"]);
  const long = popup(["x".repeat(80)])[0] ?? "";
  expect(long.length).toBeLessThan(60);
  expect(long.endsWith("…")).toBe(true);
});

test("the footer folds the links into l, only where there are some", () => {
  expect(
    footer(["rail", "app"], { ...quiet, linkTitles: titles(3) }).get("l"),
  ).toBe("links");
  expect(footer(["rail", "app"], { ...quiet, linkTitles: [] }).has("l")).toBe(
    false,
  );
});

// ctrl+j/m/i/h are the newline, Enter, Tab and Backspace bytes, ctrl+b is
// tmux's prefix, and vim-tmux-navigator (a common tmux plugin) takes
// ctrl+h/j/k/l: none of them reaches Riker inside tmux.
test("no binding needs a chord tmux or the terminal keeps", () => {
  const kept = [
    "ctrl+j",
    "ctrl+m",
    "ctrl+i",
    "ctrl+h",
    "ctrl+b",
    "ctrl+k",
    "ctrl+l",
    "ctrl+[",
    "linefeed",
  ];
  for (const [scope, bindings] of Object.entries(keymap)) {
    for (const b of bindings ?? []) {
      expect(`${scope}:${b.key}:${kept.includes(b.key)}`).toBe(
        `${scope}:${b.key}:false`,
      );
    }
  }
});

test("attached to a terminal, only its own keys are listed", () => {
  const keys = shown(["terminal", "canvas", "app"], {
    ...quiet,
    attached: true,
  });
  expect(Object.fromEntries(keys)).toEqual({
    "ctrl+\\": Commands.TERMINAL_DETACH,
    "k,j": Commands.ESCAPE_RAIL,
    "ctrl+e": Commands.SIDEBAR_TOGGLE,
  });
});

test("ctrl+\\ detaches, and is bound nowhere else", () => {
  const uses = Object.entries(keymap).flatMap(([scope, bindings]) =>
    bindings.filter((b) => b.key === "ctrl+\\").map((b) => `${scope}:${b.cmd}`),
  );
  expect(uses).toEqual([`terminal:${Commands.TERMINAL_DETACH}`]);
});

test("k,j back to the rail is typed fast from everywhere but the rail", () => {
  const uses = Object.entries(keymap).flatMap(([scope, bindings]) =>
    bindings.filter((b) => b.escape).map((b) => `${scope}:${b.key}:${b.cmd}`),
  );
  expect(uses.sort()).toEqual([
    `board:k,j:${Commands.ESCAPE_RAIL}`,
    `canvas:k,j:${Commands.ESCAPE_RAIL}`,
    `input:k,j:${Commands.ESCAPE_RAIL}`,
    `terminal:k,j:${Commands.ESCAPE_RAIL}`,
  ]);
});

test("typing in the chat box lists the box's keys, not the Canvas's", () => {
  const keys = shown(["input", "canvas", "app"], { ...quiet, typing: true });
  expect(keys.get("escape")).toBe(Commands.INPUT_LEAVE);
  expect(keys.get("k,j")).toBe(Commands.ESCAPE_RAIL);
  for (const k of ["j", "t,d", "a,s", "?", ":", "g,r", "ctrl+z"]) {
    expect(keys.has(k)).toBe(false);
  }
  // These still act while typing.
  expect(keys.has("tab")).toBe(true);
  expect(keys.has("ctrl+e")).toBe(true);
  expect(keys.has("ctrl+c")).toBe(true);
});

test("the footer folds each group into its prefix", () => {
  const work: HelpCtx = { ...base(), item: "task", kind: "task" };
  const f = footer(["rail", "app"], work);
  for (const [prefix, label] of [
    ["g", "go to"],
    ["t", "task"],
    ["o", "open"],
    ["f", "filter"],
  ]) {
    expect(f.get(prefix ?? "")).toBe(label);
  }
  // A group with one move for this row names the move instead.
  const project = footer(["rail", "app"], { ...base(), item: "project" });
  expect(project.get("xa")).toBe("archive");
  expect(project.has("x")).toBe(false);
});

test("a project's Canvas footer lists only the prefixes that act on it", () => {
  const project: HelpCtx = {
    ...base(),
    item: "project",
    inProject: true,
  };
  const keys = shown(["canvas", "app"], project);
  // A task's tabs find nothing on a project, and o,o nothing on one with
  // no links.
  for (const k of ["g,b", "g,n", "g,u", "o,o"]) {
    expect(keys.has(k)).toBe(false);
  }
  const linked = shown(["canvas", "app"], {
    ...project,
    linkTitles: ["Runbook"],
  });
  expect(linked.get("o,o")).toBe(Commands.OPEN_URL);
  const f = footer(["canvas", "app"], project);
  expect(f.get("p")).toBe("project");
  expect(f.get("xa")).toBe("archive");
  expect(f.get("oj")).toBe("read journal");
  expect(f.get("t")).toBe("task");
  for (const prefix of ["o", "a", "d", "y", "f", "l"]) {
    expect(f.has(prefix)).toBe(false);
  }
  // Each prefix shown has a key under it that acts on a project.
  const prefixes = [...f.keys()].filter((k) => k in KEY_GROUPS);
  for (const prefix of prefixes) {
    expect([...keys.keys()].some((k) => k.startsWith(`${prefix},`))).toBe(true);
  }
  // The task's own keys are still there on a work task.
  const work = shown(["canvas", "app"], { ...base(), item: "task" });
  expect(work.get("g,b")).toBe(Commands.CANVAS_TAB_1);
  expect(work.get("o,o")).toBe(Commands.OPEN_URL);
});

test("a row's keys follow what it is", () => {
  const rail = (ctx: HelpCtx) => shown(["rail", "app"], ctx);
  const task: HelpCtx = { ...base(), item: "task", kind: "task" };
  expect(rail(task).get("t,d")).toBe(Commands.DONE);
  expect(rail(task).has("t,o")).toBe(false);
  expect(rail({ ...task, closed: true }).get("t,o")).toBe(Commands.REOPEN);
  expect(rail(task).get("x,i")).toBe(Commands.IGNORE);
  expect(rail(task).has("o,p")).toBe(false);
  expect(rail({ ...task, pr: true }).get("o,p")).toBe(Commands.PR_DASH);
  expect(rail({ ...task, hasDraft: true }).get("d,y")).toBe(Commands.SEND);
  const project: HelpCtx = { ...base(), item: "project" };
  expect(rail(project).get("x,a")).toBe(Commands.PROJECT_ARCHIVE);
  expect(rail(project).has("x,i")).toBe(false);
  expect(rail(project).get("space")).toBe(Commands.FOLD);
  // Home is not work, and its row has nowhere Home to go.
  const home: HelpCtx = { ...task, kind: "home" };
  expect(rail(home).has("t,d")).toBe(false);
  expect(rail(home).has("g,h")).toBe(false);
  expect(rail(task).get("g,h")).toBe(Commands.GO_HOME);
  const system: HelpCtx = { ...task, kind: "system" };
  expect(rail(system).get("y,y")).toBe(Commands.DOC_ACCEPT);
  expect(rail(task).has("y,y")).toBe(false);
});

test("a nested row's own keys come first, by what it is", () => {
  const ctx: HelpCtx = { ...quiet, live: false };
  const keys = (child: ChildKind) =>
    shown(["rail", "app"], { ...ctx, child, pr: child === ChildKind.pr });
  expect(keys(ChildKind.pr).get("o,p")).toBe(Commands.PR_DASH);
  expect(keys(ChildKind.thread).get("o,o")).toBe(Commands.OPEN_URL);
  expect(keys(ChildKind.more).get("space")).toBe(Commands.FOLD);
  expect(keys(ChildKind.thread).has("space")).toBe(false);
});

test("each rail filter pill is f and its digit", () => {
  const pills = getScopeBindings(keymap, "rail").filter((b) =>
    /^f,[1-9]$/.test(b.strokes?.join(",") ?? ""),
  );
  expect(pills.length).toBe(RAIL_FILTERS.length);
  expect(new Set(pills.map((b) => b.cmd)).size).toBe(RAIL_FILTERS.length);
});

test("each filter key names its pill's name and mark, where it is listed", () => {
  const reachable = ["rail", "app"].flatMap((scope) =>
    getScopeBindings(keymap, scope),
  );
  const popup = whichKeyEntries(reachable, "f", KEY_GROUPS, base());
  const help = helpBindings(reachable, base());
  RAIL_FILTERS.forEach((f, i) => {
    const key = String(i + 1);
    const entry = popup.find((e) => e.key === key);
    expect(entry?.desc).toContain(f.filter);
    expect(entry?.desc).toContain(f.mark);
    const row = help.find((b) => b.strokes?.join(",") === `f,${key}`);
    expect(row?.desc).toContain(f.filter);
    expect(row?.desc).toContain(f.mark);
    expect(row?.help).toContain(f.filter);
    expect(row?.help).toContain(f.mark);
  });
  expect(new Set(popup.map((e) => e.desc)).size).toBe(popup.length);
});

test("the Board lists each tab's own keys", () => {
  const board = (tab: HelpCtx["board"], extra: Partial<HelpCtx> = {}) =>
    shown(["board", "app"], { ...base(), board: tab, ...extra });
  expect(board(BoardTab.knowledge).get("r,k")).toBe(
    Commands.BOARD_COMPOSE_KNOWLEDGE,
  );
  expect(board(BoardTab.columns).has("r,k")).toBe(false);
  expect(board(BoardTab.columns).get("h")).toBe(Commands.BOARD_LEFT);
  expect(board(BoardTab.wins).get("h")).toBe(Commands.BOARD_LEFT);
  expect(board(BoardTab.knowledge).has("h")).toBe(false);
  expect(board(BoardTab.columns).get("p,A")).toBe(Commands.PROJECT_ADOPT);
  expect(board(BoardTab.wins).has("p,A")).toBe(false);
  expect(board(BoardTab.columns).has("return")).toBe(false);
  expect(board(BoardTab.wins, { item: "task" }).get("return")).toBe(
    Commands.OPEN,
  );
  // Wins: today has no later day.
  expect(board(BoardTab.wins, { winsToday: true }).has("l")).toBe(false);
  expect(board(BoardTab.wins, { winsToday: false }).get("w,t")).toBe(
    Commands.WINS_TODAY,
  );
  // Wins is the first tab.
  expect(Object.values(BoardTab)[0]).toBe(BoardTab.wins);
});

test("the Inbox's keys follow each row", () => {
  const inbox = (item: HelpCtx["item"], extra: Partial<HelpCtx> = {}) =>
    shown(["board", "app"], {
      ...base(),
      item,
      board: BoardTab.inbox,
      ...extra,
    });
  const idea = inbox("idea");
  expect([idea.get("i,d"), idea.get("i,m")]).toEqual([
    Commands.DISMISS_IDEA,
    Commands.MAKE_TASK,
  ]);
  expect(inbox("idea", { handled: true }).has("i,d")).toBe(false);
  const fyi = inbox("fyi");
  expect([fyi.get("i,x"), fyi.get("i,n"), fyi.get("i,u")]).toEqual([
    Commands.INBOX_READ,
    Commands.INBOX_NOISE,
    Commands.INBOX_RETRIAGE,
  ]);
  // i,x dismisses every message and drops no task; x,i drops the task a
  // message made, never one it only joined.
  const made = inbox("message", {
    inboxTask: true,
    inboxWork: true,
    inboxMade: true,
  });
  expect([made.get("x,i"), made.get("g,t"), made.get("a,s")]).toEqual([
    Commands.IGNORE,
    Commands.GOTO_TASK,
    Commands.START,
  ]);
  expect(made.has("i,m")).toBe(false);
  const joined = inbox("message", { inboxTask: true, inboxWork: true });
  expect(joined.has("x,i")).toBe(false);
  expect(inbox("message", { inboxRead: true }).has("i,x")).toBe(false);
  expect(inbox(null).get("/")).toBe(Commands.SEARCH_OPEN);
  expect(inbox(null).get("i,f")).toBe(Commands.INBOX_FILTER);
});

test("the Docs tab's keys: attached links can come off, owned ones go to", () => {
  const docs = (extra: Partial<HelpCtx>) =>
    shown(["board", "app"], {
      ...base(),
      item: "doc",
      board: BoardTab.docs,
      ...extra,
    });
  const attached = docs({ docOwned: true, docRemovable: true });
  expect(
    ["D,o", "D,y", "D,a", "D,x", "g,t", "return"].map((k) => attached.get(k)),
  ).toEqual([
    Commands.DOCUMENTS_OPEN_LINK,
    Commands.DOCUMENTS_COPY,
    Commands.DOCUMENTS_ATTACH,
    Commands.DOCUMENTS_REMOVE,
    Commands.GOTO_TASK,
    Commands.OPEN,
  ]);
  const seen = docs({ docOwned: false, docRemovable: false });
  expect([seen.has("D,x"), seen.has("g,t")]).toEqual([false, false]);
});

test("config's keys.bind moves a command's key, and says what it refused", () => {
  const { table, refused } = buildKeymap({
    bind: {
      [Commands.GOTO_RAIL]: "g,g",
      [Commands.NAV_TOP]: "g,t",
      [Commands.FILTER_STARTED]: "F",
      [Commands.WIN]: null,
      [Commands.DONE]: "j",
      "no.such": "z",
    },
  });
  const keyOf = (scope: string, cmd: string) =>
    (table[scope] ?? []).filter((b) => b.cmd === cmd).map((b) => b.key);
  expect(keyOf("app", Commands.GOTO_RAIL)).toEqual(["g,g"]);
  expect(keyOf("rail", Commands.FILTER_STARTED)).toEqual(["F"]);
  expect(keyOf("rail", Commands.WIN)).toEqual([]);
  // j is the rail's down and g,t the Board's go to task: both keep theirs.
  expect(keyOf("rail", Commands.DONE)).toEqual(["t,d"]);
  expect(keyOf("board", Commands.NAV_TOP)).toEqual(["g,g"]);
  expect(refused.map((r) => r.cmd).sort()).toEqual(
    [Commands.DONE, Commands.NAV_TOP, "no.such"].sort(),
  );
  expect(buildKeymap({}).table).toEqual(keymap);
});

// A key that runs a command and starts a sequence waits every time, so
// config cannot make one.
test("config's keys.bind never makes a key both a command and a sequence start", () => {
  const { table, refused } = buildKeymap({
    bind: {
      [Commands.WIN]: "t",
      [Commands.FILTER_STARTED]: "g,r,x",
      [Commands.DONE]: "t,z",
    },
  });
  const keyOf = (scope: string, cmd: string) =>
    (table[scope] ?? []).filter((b) => b.cmd === cmd).map((b) => b.key);
  expect(refused.map((r) => r.cmd).sort()).toEqual(
    [Commands.WIN, Commands.FILTER_STARTED].sort(),
  );
  expect(refused.find((r) => r.cmd === Commands.WIN)?.why).toContain(
    "would make one wait for the other",
  );
  expect(keyOf("rail", Commands.WIN)).toEqual(
    keymap.rail?.filter((b) => b.cmd === Commands.WIN).map((b) => b.key),
  );
  expect(keyOf("rail", Commands.DONE)).toEqual(["t,z"]);
});

test("config's keys.terminal keeps keys for Riker or passes them on, and says what it refused", () => {
  const { table, terminalRefused } = buildKeymap({
    terminal: {
      "ctrl+z": "riker",
      "ctrl+e": "pass",
      "ctrl+\\": "pass",
      "ctrl+q": "riker",
      "ctrl+w": "pass",
      "g,r": "riker",
      "ctrl+t": "keep" as "riker",
    },
  });
  const terminal = (table.terminal ?? []).map((b) => [b.key, b.cmd]);
  expect(terminal).toContainEqual(["ctrl+z", Commands.UNDO]);
  expect(terminal).toContainEqual(["ctrl+\\", Commands.TERMINAL_DETACH]);
  expect(terminal.map(([key]) => key)).not.toContain("ctrl+e");
  expect(terminalRefused.map((r) => r.key).sort()).toEqual(
    ["ctrl+\\", "ctrl+q", "ctrl+w", "g,r", "ctrl+t"].sort(),
  );
  // Every other scope is as it was.
  expect({ ...table, terminal: [] }).toEqual({ ...keymap, terminal: [] });
  expect(buildKeymap({}).terminalRefused).toEqual([]);
});

test("an older config's key names are read as keys.bind", () => {
  expect(
    legacyBinds({ goTo: "ctrl+g", back: "alt+left", railChord: ["jk"] }),
  ).toEqual({
    [Commands.SEARCH_OPEN]: "ctrl+g",
    [Commands.HISTORY_BACK]: "alt+left",
    [Commands.ESCAPE_RAIL]: "j,k",
  });
  expect(legacyBinds({ railChord: [] })).toEqual({
    [Commands.ESCAPE_RAIL]: null,
  });
  expect(legacyKeyNames({ railChordMs: 200, back: "[" })).toEqual([
    "keys.back",
    "keys.railChordMs",
  ]);
  // keys.bind wins over an older name.
  const { table } = buildKeymap({
    back: "alt+left",
    bind: { [Commands.HISTORY_BACK]: "B" },
  });
  expect(table.app?.find((b) => b.cmd === Commands.HISTORY_BACK)?.key).toBe(
    "B",
  );
  expect(keyTiming({ railChordMs: 200, whichKeyMs: 500 })).toEqual({
    escapeMs: 200,
    whichKeyMs: 500,
    sequenceMs: RIKER_KEY_TIMING.sequenceMs,
  });
});

test("an action with a key gets it on the rail and the Canvas, never over a move", () => {
  const { table } = buildKeymap({}, [
    { name: "summarize", key: "a,z", title: "Summarize" },
    { name: "clash", key: "t,d", title: "Takes done's key" },
    { name: "twice", key: "a,z", title: "Takes summarize's key" },
  ]);
  const keyFor = (scope: string, cmd: string) =>
    (table[scope] ?? []).filter((b) => b.cmd === cmd).map((b) => b.key);
  const cmd = actionCommand("summarize");
  expect(keyFor("rail", cmd)).toEqual(["a,z"]);
  expect(keyFor("canvas", cmd)).toEqual(["a,z"]);
  expect(keyFor("rail", actionCommand("clash"))).toEqual([]);
  expect(keyFor("rail", actionCommand("twice"))).toEqual([]);

  const { refused } = actionKeys([
    { name: "summarize", key: "a,z", title: "Summarize" },
    { name: "clash", key: "t,d", title: "x" },
  ]);
  expect(refused.map((r) => r.name)).toEqual(["clash"]);
  expect(refused[0]!.why).toContain("t,d is taken");

  // Nor where it would make a key both a command and a sequence start.
  const waits = actionKeys([
    { name: "group", key: "t", title: "Takes the task group's prefix" },
    { name: "longer", key: "g,r,x", title: "Starts with go to rail" },
    { name: "fine", key: "a,z", title: "Summarize" },
  ]);
  expect(waits.refused.map((r) => r.name)).toEqual(["group", "longer"]);
  expect(waits.bound.map((a) => a.name)).toEqual(["fine"]);
});

test("an action's own key is listed only on the rows it is offered on", () => {
  const { table } = buildKeymap({}, [
    { name: "guide", key: "a,g", title: "Guided review" },
  ]);
  const listed = (ctx: HelpCtx) => shown(["rail"], ctx, table);
  const review: HelpCtx = {
    ...base(),
    item: "task",
    kind: "coding",
    coding: true,
  };
  expect(
    listed({ ...review, actions: ["guide", "summarize"] }).get("a,g"),
  ).toBe(actionCommand("guide"));
  expect(listed({ ...review, actions: ["summarize"] }).has("a,g")).toBe(false);
  // A view that does not say which actions apply lists it on every work row.
  expect(listed(review).get("a,g")).toBe(actionCommand("guide"));
  expect(
    listed({ ...review, kind: "home", actions: ["guide"] }).has("a,g"),
  ).toBe(false);
});
