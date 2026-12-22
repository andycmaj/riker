// The data behind docs/keyboard.html: what the footer and ? help would list
// in each place (the same `helpBindings` over the same table), the sequence
// groups, the chords, every binding by scope, and the keys that changed.
// `bun run docs:keys` writes it into the page, and keys-doc.test.ts fails
// while the page lags the keymap.

import {
  formatKey,
  getHelpItems,
  getScopeBindings,
  ModalCommands,
  type HelpBinding,
  type HelpItem,
} from "@andycmaj/opentui-app";
import { Commands } from "./commands";
import {
  BoardTab,
  helpBindings,
  KEY_GROUPS,
  keymap,
  SCOPE_LABELS,
  type HelpCtx,
} from "./keymap";

export interface KeyRow {
  // Each key a command has here, a sequence's strokes spaced ("g r"),
  // several keys " / " apart.
  keys: string;
  desc: string;
  cmd: string;
}

export interface KeyPlace {
  id: string;
  title: string;
  where: string;
  rows: KeyRow[];
  // The footer at rest here, before it drops what does not fit.
  footer: HelpItem[];
}

export interface KeyGroup {
  prefix: string;
  label: string;
  rows: KeyRow[];
}

// A key that changed: what it was, and its command's key now.
export interface KeyChange {
  was: string;
  now: string;
  desc: string;
}

export interface KeyScope {
  scope: string;
  title: string;
  rows: (KeyRow & { sometimes: boolean })[];
}

export interface KeysDoc {
  places: KeyPlace[];
  groups: KeyGroup[];
  chords: KeyRow[];
  escapes: KeyRow[];
  scopes: KeyScope[];
  changes: KeyChange[];
}

// The keys before sequences, by the command that has them now.
const CHANGES: [string, string][] = [
  ["S", Commands.STOP],
  ["s", Commands.START],
  ["d", Commands.DONE],
  ["y", Commands.SEND],
  ["e", Commands.EDIT_DRAFT],
  ["E", Commands.REDRAFT],
  ["x", Commands.IGNORE],
  ["r", Commands.REMIND],
  ["w", Commands.WIN],
  ["p", Commands.PRIORITY],
  ["t", Commands.KIND],
  ["W", Commands.WAIT_ON],
  ["M", Commands.MOVE_TO_PROJECT],
  ["u", Commands.NUDGE],
  ["T / ^t", Commands.JUMP],
  ["I", Commands.INFO],
  ["i", Commands.TYPE],
  [".", Commands.ACTIONS],
  ["o", Commands.OPEN_URL],
  ["O", Commands.EDIT_FILE],
  ["P", Commands.PR_DASH],
  ["J", Commands.STORY_SWITCH],
  ["V", Commands.STORY_READ],
  ["N", Commands.NEW_TASK],
  ["a / ^a", Commands.GO_HOME],
  ["v", Commands.VIEW_TOGGLE],
  ["b", Commands.WALK_PREV],
  ["^o / ^[", Commands.HISTORY_BACK],
  ["^\\", Commands.SEARCH_OPEN],
  ["^]", Commands.TERMINAL_DETACH],
  ["jk / kj", Commands.ESCAPE_RAIL],
  ["^r", Commands.POLL_NOW],
  ["D", Commands.DOCS_OPEN],
  ["C", Commands.STATUS_OPEN],
  ["R", Commands.REPOS],
  ["A", Commands.PROJECT_ADOPT],
  ["^p", Commands.PALETTE_OPEN],
  ["q", Commands.APP_QUIT],
  ["g", Commands.NAV_TOP],
  ["1-9", Commands.FILTER_1],
  ["f", Commands.FILTER_CYCLE],
  ["F", Commands.FILTER_STARTED],
  ["1-3 (Canvas)", Commands.CANVAS_TAB_1],
  ["1-6 (Board)", Commands.BOARD_TAB_1],
  ["m", Commands.MAKE_TASK],
];

const task: HelpCtx = {
  item: "task",
  kind: "task",
  hasDraft: false,
  live: false,
  coding: false,
  started: true,
  pr: false,
};
const coding: HelpCtx = {
  ...task,
  kind: "coding",
  coding: true,
  live: true,
  pr: true,
};
const quiet: HelpCtx = { ...task, item: null, kind: null, started: false };

// One place per thing the owner can be looking at, with the panes whose
// keys reach it, innermost first, as the app layers them.
const PLACES: {
  id: string;
  title: string;
  where: string;
  scopes: string[];
  ctx: HelpCtx;
}[] = [
  {
    id: "rail-task",
    title: "Rail · a task with a draft",
    where:
      "Chat, the rail's cursor on a chat task with two links, whose reply waits for your d y",
    scopes: ["rail", "app"],
    ctx: { ...task, hasDraft: true, linkTitles: ["Design doc", "Runbook"] },
  },
  {
    id: "rail-coding",
    title: "Rail · a coding task",
    where:
      "Chat, the rail's cursor on a coding task with a live agent and a PR",
    scopes: ["rail", "app"],
    ctx: { ...coding, inProject: true },
  },
  {
    id: "rail-project",
    title: "Rail · a project",
    where: "Chat, the rail's cursor on a project heading with a link",
    scopes: ["rail", "app"],
    ctx: {
      ...quiet,
      item: "project",
      inProject: true,
      linkTitles: ["Roadmap"],
    },
  },
  {
    id: "home",
    title: "Home",
    where: "Chat, Home selected (the Assistant), focus on the Canvas",
    scopes: ["canvas", "app"],
    ctx: { ...task, kind: "home" },
  },
  {
    id: "canvas-coding",
    title: "Canvas · a coding task",
    where:
      "Chat, a stopped coding task selected, focus on the Canvas (its tabs: Brief, Notes, Updates)",
    scopes: ["canvas", "app"],
    ctx: { ...coding, live: false, canvasTabs: true },
  },
  {
    id: "canvas-project",
    title: "Canvas · a project",
    where:
      "Chat, a project with a link selected, its manager's chat (p i), focus on the Canvas",
    scopes: ["canvas", "app"],
    ctx: {
      ...quiet,
      item: "project",
      inProject: true,
      linkTitles: ["Roadmap"],
    },
  },
  {
    id: "canvas-plan",
    title: "Canvas · a project's Plan",
    where:
      "Chat, a project with a plan selected, its Plan tab (p p), focus on the Canvas",
    scopes: ["canvas", "app"],
    ctx: { ...quiet, item: "project", inProject: true, planTab: true },
  },
  {
    id: "typing",
    title: "The chat box",
    where: "Typing in the box under a task, Home or a project's manager",
    scopes: ["input", "canvas", "app"],
    ctx: { ...task, typing: true },
  },
  {
    id: "attached",
    title: "Attached to an agent",
    where:
      "The Canvas shows a live agent and has focus: every other key goes to the agent",
    scopes: ["terminal", "canvas", "app"],
    ctx: { ...coding, attached: true },
  },
  {
    id: "board-wins",
    title: "Board · Wins",
    where: "Board, Wins (g w), on a won task",
    scopes: ["board", "app"],
    ctx: {
      ...task,
      board: BoardTab.wins,
      winsToday: true,
      closed: true,
      winPin: true,
    },
  },
  {
    id: "board-wins-open",
    title: "Board · Wins, an open Win from yesterday",
    where:
      "Board, Wins (g w), on an earlier day's Win whose task is still open",
    scopes: ["board", "app"],
    ctx: { ...task, board: BoardTab.wins, winsToday: true, winPin: true },
  },
  {
    id: "board-columns",
    title: "Board · Columns",
    where: "Board, columns (g o), on a task",
    scopes: ["board", "app"],
    ctx: { ...task, board: BoardTab.columns },
  },
  {
    id: "board-inbox",
    title: "Board · Inbox",
    where: "Board, the Inbox (g i), on a message triage held",
    scopes: ["board", "app"],
    ctx: { ...quiet, item: "message", board: BoardTab.inbox },
  },
  {
    id: "board-docs",
    title: "Board · Docs",
    where: "Board, Docs (g d), on a link someone attached",
    scopes: ["board", "app"],
    ctx: {
      ...quiet,
      item: "doc",
      board: BoardTab.docs,
      docOwned: true,
      docRemovable: true,
    },
  },
  {
    id: "board-timers",
    title: "Board · Timers",
    where: "Board, Timers (g T), on a follow-up still to fire",
    scopes: ["board", "app"],
    ctx: {
      ...quiet,
      item: "timer",
      board: BoardTab.timers,
      timerSnoozable: true,
    },
  },
  {
    id: "board-cost",
    title: "Board · Cost",
    where: "Board, cost (g $)",
    scopes: ["board", "app"],
    ctx: { ...quiet, board: BoardTab.cost },
  },
];

// A key as the page spells it: a sequence's strokes spaced ("g r"), Esc
// as the footer says it.
function label(b: HelpBinding<HelpCtx>): string {
  const strokes = b.strokes ?? [b.keys];
  return strokes.map((s) => (s === "escape" ? "esc" : formatKey(s))).join(" ");
}

// One row per command, its keys in binding order (j / down), as ? help
// merges them; commands that read the same (the rail's nine filter digits)
// share a row.
function rows(bindings: HelpBinding<HelpCtx>[]): KeyRow[] {
  const byDesc = new Map<string, KeyRow>();
  for (const b of bindings) {
    const row = byDesc.get(b.desc);
    if (row) {
      row.keys += ` / ${label(b)}`;
    } else {
      byDesc.set(b.desc, { keys: label(b), desc: b.desc, cmd: b.cmd });
    }
  }
  return [...byDesc.values()];
}

// Every binding in the table, each command once.
function everyBinding(): HelpBinding<HelpCtx>[] {
  const seen = new Set<string>();
  return Object.keys(keymap)
    .flatMap((scope) => getScopeBindings(keymap, scope))
    .filter((b) => {
      if (seen.has(b.cmd)) {
        return false;
      }
      seen.add(b.cmd);
      return true;
    });
}

const isChord = (b: HelpBinding<HelpCtx>) =>
  (b.strokes?.length ?? 1) === 1 && /^(ctrl|alt)\+/.test(b.strokes?.[0] ?? "");

export function keysDoc(): KeysDoc {
  const places = PLACES.map((p) => {
    const reachable = p.scopes.flatMap((s) => getScopeBindings(keymap, s));
    const here = helpBindings(reachable, p.ctx);
    return {
      id: p.id,
      title: p.title,
      where: p.where,
      rows: rows(here),
      footer: getHelpItems(here, { groups: KEY_GROUPS }),
    };
  });
  // A dialog (help, the palette, go to, a confirm) holds focus in a layer of
  // its own: its own keys, Esc to close, and back and Home, which reach past
  // every layer (shell.tsx) unless the dialog has a text box.
  const anywhere = getScopeBindings(keymap, "app").filter(
    (b) => b.cmd === Commands.HISTORY_BACK || b.cmd === Commands.GO_HOME,
  );
  places.push({
    id: "dialog",
    title: "A dialog",
    where: "Help, the palette, go to, a confirm: its own keys are listed in it",
    rows: [
      { keys: "esc", desc: "close", cmd: ModalCommands.MODAL_CLOSE },
      ...rows(anywhere),
    ],
    footer: [],
  });
  const all = everyBinding();
  const groups = Object.entries(KEY_GROUPS).map(([prefix, groupLabel]) => ({
    prefix,
    label: groupLabel,
    rows: rows(
      all.filter(
        (b) => (b.strokes?.length ?? 0) > 1 && b.strokes?.[0] === prefix,
      ),
    ),
  }));
  const keyOf = new Map(all.map((b) => [b.cmd, label(b)]));
  const changes = CHANGES.map(([was, cmd]) => ({
    was,
    now: keyOf.get(cmd) ?? "(none)",
    desc: all.find((b) => b.cmd === cmd)?.desc ?? cmd,
  }));
  const scopes = Object.keys(keymap).map((scope) => {
    const bindings = getScopeBindings(keymap, scope);
    return {
      scope,
      title: SCOPE_LABELS[scope] ?? scope,
      rows: rows(bindings).map((r) => ({
        ...r,
        sometimes: bindings.some(
          (b) => b.desc === r.desc && b.relevant !== undefined,
        ),
      })),
    };
  });
  return {
    places,
    groups,
    chords: rows(all.filter(isChord)),
    escapes: rows(all.filter((b) => b.escape)),
    scopes,
    changes,
  };
}

const OPEN = '<script type="application/json" id="keys-data">';
const CLOSE = "</script>";

// The page with its data block replaced. `<` is escaped so a key like
// `shift+<` can never close the script early.
export function withKeysData(html: string, doc: KeysDoc = keysDoc()): string {
  const start = html.indexOf(OPEN);
  const end = html.indexOf(CLOSE, start);
  if (start < 0 || end < 0) {
    throw new Error("keyboard.html has no keys-data block");
  }
  const json = JSON.stringify(doc).replaceAll("<", "\\u003c");
  return html.slice(0, start + OPEN.length) + json + html.slice(end);
}
