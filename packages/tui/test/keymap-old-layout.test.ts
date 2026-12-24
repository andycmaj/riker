// Every command the single-key layout bound still has a key, or its leaving
// is written down here with what took its place. OLD_LAYOUT is that layout's
// table as data (scope to command ids), frozen: a command that loses its key
// fails here until it gets one back or joins RETIRED.
import { expect, test } from "bun:test";
import { Commands } from "../src/commands";
import { keymap } from "../src/keymap";

const OLD_LAYOUT: Record<string, string[]> = {
  app: [
    "app.help",
    "app.palette",
    "app.quit",
    "assistant.go",
    "assistant.open",
    "docs.open",
    "focus.next",
    "focus.sidebar.toggle",
    "ingest.poll",
    "move.undo",
    "nav.back",
    "nav.goto",
    "nav.history.back",
    "nav.history.forward",
    "search.open",
    "status.open",
    "task.new",
    "view.toggle",
    "walk.back",
    "walk.next",
  ],
  board: [
    "agent.jump",
    "agent.nudge",
    "agent.start",
    "agent.stop",
    "board.compose.knowledge",
    "board.left",
    "board.right",
    "board.tab.1",
    "board.tab.2",
    "board.tab.3",
    "board.tab.4",
    "board.tab.5",
    "board.tab.6",
    "documents.attach",
    "documents.copy",
    "documents.expand",
    "documents.go",
    "documents.group",
    "documents.kind",
    "documents.open-link",
    "documents.project",
    "documents.remove",
    "documents.search",
    "idea.dismiss",
    "inbox.body",
    "inbox.expand",
    "inbox.filter",
    "inbox.go",
    "inbox.noise",
    "inbox.read",
    "inbox.retriage",
    "inbox.search",
    "item.open",
    "item.task",
    "item.url",
    "nav.bottom",
    "nav.down",
    "nav.top",
    "nav.up",
    "pr.dash",
    "project.adopt",
    "project.repos",
    "task.actions",
    "task.done",
    "task.ignore",
    "task.project",
    "task.reopen",
    "wins.carry",
    "wins.expand",
    "wins.go",
    "wins.next-day",
    "wins.prev-day",
    "wins.today",
  ],
  canvas: [
    "action.edit",
    "action.redraft",
    "action.send",
    "agent.jump",
    "agent.nudge",
    "agent.start",
    "agent.stop",
    "canvas.tab.1",
    "canvas.tab.2",
    "canvas.tab.3",
    "card.toggle",
    "chat.type",
    "docs.accept",
    "docs.reject",
    "docs.review",
    "item.file.edit",
    "item.info",
    "item.url",
    "nav.bottom",
    "nav.down",
    "nav.top",
    "nav.up",
    "pr.dash",
    "project.archive",
    "project.edit",
    "project.journal",
    "project.journal.read",
    "project.talk",
    "scroll.pagedown",
    "scroll.pageup",
    "task.actions",
    "task.back",
    "task.brief",
    "task.done",
    "task.ignore",
    "task.kind",
    "task.priority",
    "task.project",
    "task.remind",
    "task.reopen",
    "task.story",
    "task.story.read",
    "task.waiton",
    "task.win",
  ],
  input: [
    "card.down",
    "card.toggle",
    "card.up",
    "input.complete",
    "input.editor",
    "input.leave",
    "input.pick.down",
    "input.pick.up",
    "input.rail",
    "input.submit",
  ],
  rail: [
    "action.edit",
    "action.redraft",
    "action.send",
    "agent.jump",
    "agent.nudge",
    "agent.start",
    "agent.stop",
    "chat.type",
    "docs.accept",
    "docs.reject",
    "docs.review",
    "item.file.edit",
    "item.info",
    "item.open",
    "item.url",
    "nav.bottom",
    "nav.down",
    "nav.top",
    "nav.up",
    "pr.dash",
    "project.archive",
    "project.edit",
    "project.journal",
    "project.journal.read",
    "project.talk",
    "rail.expand",
    "rail.filter.1",
    "rail.filter.2",
    "rail.filter.3",
    "rail.filter.4",
    "rail.filter.5",
    "rail.filter.6",
    "rail.filter.7",
    "rail.filter.8",
    "rail.filter.9",
    "rail.filter.clear",
    "rail.filter.cycle",
    "rail.filter.started",
    "rail.fold",
    "task.actions",
    "task.brief",
    "task.done",
    "task.ignore",
    "task.kind",
    "task.priority",
    "task.project",
    "task.remind",
    "task.reopen",
    "task.story",
    "task.story.read",
    "task.waiton",
    "task.win",
  ],
  terminal: [
    "assistant.go",
    "focus.sidebar.toggle",
    "nav.goto",
    "terminal.back",
    "terminal.back.kitty",
    "terminal.detach",
    "terminal.jump",
  ],
  toast: ["toast.dismiss"],
};

// Old "scope command" to the command that does its job now, in the same
// scope or app-wide (a terminal one's, once detached).
const RETIRED: Record<string, { now: string; why: string }> = {
  "app assistant.open": {
    now: Commands.GO_HOME,
    why: "Home is the Assistant; g,h goes there",
  },
  "app nav.back": {
    now: Commands.HISTORY_BACK,
    why: "[ goes back; ctrl+o is the agent's again",
  },
  "app nav.goto": {
    now: Commands.SEARCH_OPEN,
    why: "/ goes to anything; ctrl+\\ detaches",
  },
  "app walk.back": { now: Commands.WALK_PREV, why: "N walks back" },
  "board documents.expand": {
    now: Commands.OPEN,
    why: "Enter is one command that asks the tab",
  },
  "board inbox.expand": {
    now: Commands.OPEN,
    why: "Enter is one command that asks the tab",
  },
  "board wins.expand": {
    now: Commands.OPEN,
    why: "Enter is one command that asks the tab",
  },
  "board documents.go": {
    now: Commands.GOTO_TASK,
    why: "g,t is one command that asks the tab",
  },
  "board inbox.go": {
    now: Commands.GOTO_TASK,
    why: "g,t is one command that asks the tab",
  },
  "board wins.go": {
    now: Commands.GOTO_TASK,
    why: "g,t is one command that asks the tab",
  },
  "board documents.search": {
    now: Commands.SEARCH_OPEN,
    why: "/ is one command that asks the tab",
  },
  "board inbox.search": {
    now: Commands.SEARCH_OPEN,
    why: "/ is one command that asks the tab",
  },
  "board wins.carry": {
    now: Commands.WIN,
    why: "t,w pins a Wins row's task today, an earlier day's open Win too",
  },
  "board wins.prev-day": {
    now: Commands.BOARD_LEFT,
    why: "h/l are one command that asks the tab",
  },
  "board wins.next-day": {
    now: Commands.BOARD_RIGHT,
    why: "h/l are one command that asks the tab",
  },
  "canvas card.toggle": {
    now: Commands.NAV_DOWN,
    why: "nothing folds: each turn is its own bubble, j/k scroll",
  },
  "input card.toggle": {
    now: Commands.INPUT_LEAVE,
    why: "nothing folds: leave the box, then j/k scroll",
  },
  "input card.up": {
    now: Commands.INPUT_LEAVE,
    why: "no card cursor: leave the box, then k scrolls",
  },
  "input card.down": {
    now: Commands.INPUT_LEAVE,
    why: "no card cursor: leave the box, then j scrolls",
  },
  "input input.rail": {
    now: Commands.ESCAPE_RAIL,
    why: "k,j typed fast leaves the box",
  },
  "canvas task.story": {
    now: Commands.STORY_READ,
    why: "the switch is a move (move story); o,s reads the story",
  },
  "canvas project.journal": {
    now: Commands.JOURNAL_READ,
    why: "the switch is a move (move journal); o,j reads the journal",
  },
  "rail task.story": {
    now: Commands.STORY_READ,
    why: "the switch is a move (move story); o,s reads the story",
  },
  "rail project.journal": {
    now: Commands.JOURNAL_READ,
    why: "the switch is a move (move journal); o,j reads the journal",
  },
  "rail rail.expand": {
    now: Commands.FOLD,
    why: "space folds a project and opens a +N row",
  },
  "terminal assistant.go": {
    now: Commands.GO_HOME,
    why: "only ctrl+\\ and ctrl+e get past an agent: detach, then g,h",
  },
  "terminal nav.goto": {
    now: Commands.SEARCH_OPEN,
    why: "only ctrl+\\ and ctrl+e get past an agent: detach, then /",
  },
  "terminal terminal.back": {
    now: Commands.TERMINAL_DETACH,
    why: "ctrl+o is the agent's again; ctrl+\\ detaches, then [",
  },
  "terminal terminal.back.kitty": {
    now: Commands.TERMINAL_DETACH,
    why: "ctrl+[ is Esc in tmux; ctrl+\\ detaches, then [",
  },
  "terminal terminal.jump": {
    now: Commands.JUMP,
    why: "ctrl+t is the agent's again: detach, then the jump key",
  },
};

const bound = (scope: string, cmd: string) =>
  (keymap[scope] ?? []).some((b) => b.cmd === cmd);
// App-wide keys reach every pane but an attached terminal.
const boundNear = (scope: string, cmd: string) =>
  bound(scope, cmd) || (scope !== "terminal" && bound("app", cmd));
const boundAnywhere = (cmd: string) =>
  Object.keys(keymap).some((scope) => bound(scope, cmd));

test("every command the old layout bound has a key, or is retired", () => {
  const lost = Object.entries(OLD_LAYOUT).flatMap(([scope, cmds]) =>
    cmds
      .filter((cmd) => !boundNear(scope, cmd))
      .map((cmd) => `${scope} ${cmd}`)
      .filter((pair) => !(pair in RETIRED)),
  );
  expect(lost).toEqual([]);
});

test("a retired command names one that is bound, and is not bound itself", () => {
  for (const [pair, { now }] of Object.entries(RETIRED)) {
    const [scope, cmd] = pair.split(" ");
    expect(OLD_LAYOUT[scope]).toContain(cmd);
    expect(boundNear(scope, cmd)).toBe(false);
    expect(boundAnywhere(now)).toBe(true);
  }
});

test("the Win toggle is a task key on the rail, the Canvas and the Board", () => {
  for (const scope of ["rail", "canvas", "board"]) {
    const keys = keymap[scope].filter((b) => b.cmd === Commands.WIN);
    expect(keys.map((b) => b.key)).toEqual(["t,w"]);
  }
});
