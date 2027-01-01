// Declarative keymap: framework base bindings plus Riker's own, keyed by scope.
// "app" applies anywhere in a mode's pane layout; the rest while focus is
// within that pane. The footer and the ? help both show only what is
// reachable from the focused pane and `relevant` to what is under it
// (`helpBindings`), so neither lists a key that would do nothing here.

import {
  applyKeyOverrides,
  dropShadowed,
  keyProblem,
  keyStrokes,
  type BindingSpec,
  type HelpBinding,
  type KeyGroups,
  type KeymapTable,
  type KeyOverrides,
  type KeyTiming,
  type RefusedOverride,
} from "@andycmaj/opentui-app";
import { Commands } from "./commands";
import type { KeysConfig, LegacyKeysConfig } from "@riker/core/config";
import { RAIL_FILTERS } from "@riker/core/rail";
import { CHILD_ACTIONS, ChildKind } from "./rail-child";
import {
  LINK_COMMANDS,
  LINK_MORE_KEY,
  LINK_PREFIX,
  keyLabel,
  linkDigit,
  moreLabel,
} from "./link-keys";

// What the footer needs to know to show only the moves that apply.
export interface HelpCtx {
  // message, fyi and idea are Inbox rows (the Board's tab), never the rail's.
  item:
    | "task"
    | "message"
    | "fyi"
    | "idea"
    | "project"
    | "doc"
    | "pr"
    | "timer"
    | null;
  kind: string | null;
  hasDraft: boolean;
  live: boolean;
  coding: boolean;
  // Its agent has run at least once: the brief is settled.
  started: boolean;
  // Its brief is a plan step's file, edited at any time.
  stepBrief?: boolean;
  // Done or dropped: d reopens it rather than marks it done.
  closed?: boolean;
  // The task has a pull request ghdash can show (on a nested row: that row
  // is a PR).
  pr: boolean;
  // The rail's cursor is on a row nested under a task's: a PR, a thread, or
  // the +N row. Its own keys come first (rail-child.ts).
  child?: ChildKind | null;
  // The task actions offered on this row (actionsFor), so an action's own
  // key shows only where it runs. Unset: every work row.
  actions?: string[];
  // A task action is setting up or running on it: it can be cancelled.
  actionRunning?: boolean;
  // A text box has focus: only its own keys are worth showing.
  typing?: boolean;
  // The rail's status filter hides some rows.
  filtered?: boolean;
  // An embedded terminal owns the keyboard: only its scope's keys reach Riker.
  attached?: boolean;
  // The Board's tab, while focus is on the Board.
  board?: BoardTab;
  // The Canvas shows a task's tabs (Brief, Notes, Updates): no agent's
  // terminal over them.
  canvasTabs?: boolean;
  // Of those tabs, the Updates show.
  updatesTab?: boolean;
  // A project's Plan tab shows, and the Canvas has the keys.
  planTab?: boolean;
  // A project row: it syncs to a tracker outside Riker.
  synced?: boolean;
  // A project row the owner marked done.
  projectDone?: boolean;
  // An Inbox row: it made or joined a task (an idea: it is about one).
  inboxTask?: boolean;
  // An Inbox idea already approved or dismissed.
  handled?: boolean;
  // An Inbox message already read (dismissed): it has left "actionable".
  inboxRead?: boolean;
  // An Inbox message that made its task (not one that joined a task).
  inboxMade?: boolean;
  // An Inbox row's task Start and Move act on: the one a message made or
  // joined, or the one an approved idea made.
  inboxWork?: boolean;
  // The Wins tab shows today (l and 0 have nowhere to go).
  winsToday?: boolean;
  // A Wins row t,w acts on: its task is open, or one of today's Wins.
  winPin?: boolean;
  // A Docs row a task or project owns (t has somewhere to go).
  docOwned?: boolean;
  // A Docs row someone attached, so it can be taken off.
  docRemovable?: boolean;
  // A Timers row that already fired and still rings (not one still set).
  timerRang?: boolean;
  // A Timers row that can be pushed back: not a schedule that rang.
  timerSnoozable?: boolean;
  // A project's row, or a task filed under a project: the project's keys
  // reach it.
  inProject?: boolean;
  // The Canvas shows a review on one of the task's PRs.
  reviewShown?: boolean;
  // An Inbox message on a PR an open task works on.
  inboxFeedback?: boolean;
  // The rail shows the PR lens (the owner's open PRs), not the tasks.
  prLens?: boolean;
  // The rail shows the Code Reviews lens, not the tasks.
  reviewsLens?: boolean;
  // The titles of the links on the task or project under the keys, in
  // their digits' order (l and a digit).
  linkTitles?: string[];
}

// In tab order (g,w g,o g,k g,i g,$ g,d g,T): Wins first.
export const BoardTab = {
  wins: "wins",
  columns: "columns",
  knowledge: "knowledge",
  inbox: "inbox",
  cost: "cost",
  docs: "docs",
  timers: "timers",
} as const;
export type BoardTab = (typeof BoardTab)[keyof typeof BoardTab];

// Section titles for the ? help, one per scope.
export const SCOPE_LABELS: Record<string, string> = {
  toast: "An error toast (while one is up)",
  terminal: "The terminal (every other key goes to it)",
  input: "The chat box",
  rail: "The rail",
  canvas: "The Canvas",
  board: "The Board",
  app: "Anywhere",
};

// What the footer and help show from the bindings reachable from the focused
// pane (innermost layer first): the relevant ones, then the first per key,
// since that is the one that runs (`dropShadowed`). While a terminal is
// attached, every key but its own goes to it.
export function helpBindings<B extends HelpBinding<HelpCtx>>(
  reachable: B[],
  ctx: HelpCtx,
): B[] {
  const live = reachable.filter(
    (b) =>
      (!ctx.attached || b.scope === "terminal") && (b.relevant?.(ctx) ?? true),
  );
  // dropShadowed filters without copying; keep the caller's element type.
  const kept = new Set<HelpBinding<HelpCtx>>(dropShadowed(live));
  return live.filter((b) => kept.has(b));
}

// Keys whose handlers still act while the chat box has focus (shell.tsx
// wraps the rest in unlessTyping; a key that types never dispatches there).
const WORK_WHILE_TYPING = new Set<string>([
  Commands.FOCUS_NEXT,
  Commands.SIDEBAR_TOGGLE,
  Commands.APP_QUIT,
]);

// Hide a binding from the footer and help while typing: its handler declines
// then, so the key types instead.
function quietWhileTyping(
  specs: BindingSpec<HelpCtx>[],
): BindingSpec<HelpCtx>[] {
  return specs.map((spec) =>
    WORK_WHILE_TYPING.has(spec.cmd)
      ? spec
      : {
          ...spec,
          relevant: (c: HelpCtx) => !c.typing && (spec.relevant?.(c) ?? true),
        },
  );
}

export const CHAT_PANES = ["rail", "canvas", "input"];
export const BOARD_PANES = ["board"];

// Sequence prefixes: the footer shows each as one hint, the which-key popup
// marks it as a group. No prefix is a movement key (j k h n N G), and g's
// own g is the top of a list. l moves right only on the Board, so it is a
// prefix on the rail and the Canvas alone.
export const KEY_GROUPS: KeyGroups = {
  g: "go to",
  t: "task",
  x: "clear",
  a: "agent",
  d: "draft",
  o: "open",
  p: "project",
  y: "proposal",
  f: "filter",
  i: "inbox",
  w: "wins",
  D: "docs",
  T: "timers",
  r: "riker",
  [LINK_PREFIX]: "links",
};

// What which-key says on a prefix with nothing under it for this row.
export const KEY_GROUP_EMPTY: Record<string, string> = {
  [LINK_PREFIX]: "no links",
};

// Movement in a list: vim's, with g,g for the top since g starts sequences.
const listNav = (): BindingSpec<HelpCtx>[] => [
  { key: "j", cmd: Commands.NAV_DOWN, desc: "down" },
  { key: "down", cmd: Commands.NAV_DOWN, desc: "down" },
  { key: "k", cmd: Commands.NAV_UP, desc: "up" },
  { key: "up", cmd: Commands.NAV_UP, desc: "up" },
  { key: "g,g", cmd: Commands.NAV_TOP, desc: "top" },
  { key: "G", cmd: Commands.NAV_BOTTOM, desc: "bottom" },
];
const pageNav = (): BindingSpec<HelpCtx>[] => [
  { key: "pageup", cmd: Commands.SCROLL_PAGEUP, desc: "page up" },
  { key: "pagedown", cmd: Commands.SCROLL_PAGEDOWN, desc: "page down" },
];

// The rail's filter bar: f then the pill's digit, as the bar numbers them.
export const FILTER_COMMANDS = [
  Commands.FILTER_1,
  Commands.FILTER_2,
  Commands.FILTER_3,
  Commands.FILTER_4,
  Commands.FILTER_5,
  Commands.FILTER_6,
  Commands.FILTER_7,
  Commands.FILTER_8,
  Commands.FILTER_9,
] as const;

// A status pill as its keys name it: the mark the bar draws, then its name.
export function filterLabel(f: { mark: string; filter: string }): string {
  return `${f.mark} ${f.filter}`;
}

// The status filters narrow the tasks lens only.
const tasksLens = (c: HelpCtx) => !c.prLens && !c.reviewsLens;

const railFilters: BindingSpec<HelpCtx>[] = [
  {
    key: "f,f",
    cmd: Commands.FILTER_CYCLE,
    help: "filter",
    desc: "filter by status: the next one with tasks",
    relevant: tasksLens,
  },
  {
    key: "f,0",
    cmd: Commands.FILTER_CLEAR,
    help: "all",
    desc: "filter: show every status",
    relevant: (c) => Boolean(c.filtered) && tasksLens(c),
  },
  // Not a pill: it narrows every status to tasks whose agent has ever run.
  {
    key: "f,s",
    cmd: Commands.FILTER_STARTED,
    help: "started",
    desc: "filter: only started tasks (hide never-started ones), on / off",
    relevant: tasksLens,
  },
  // Not a filter of the tasks: the rail lists the owner's open PRs instead.
  {
    key: "f,p",
    cmd: Commands.LENS_PRS,
    help: "my PRs",
    desc: "lens: my open PRs, by repo, instead of the tasks (again: back)",
  },
  {
    key: "f,r",
    cmd: Commands.LENS_REVIEWS,
    help: "code reviews",
    desc: "lens: the Code Reviews asked of me, instead of the tasks (again: back)",
  },
  // Each named by its pill's mark and name, since the bar shows only marks
  // and counts: the which-key popup and the ? help say which is which.
  ...RAIL_FILTERS.map((f, i) => ({
    key: `f,${i + 1}`,
    cmd: FILTER_COMMANDS[i],
    help: filterLabel(f),
    desc: `filter: ${filterLabel(f)} (${f.word})`,
    relevant: tasksLens,
  })),
];

// l and a digit: the task's or project's links, numbered as they were added,
// each key only where that many exist, which-key naming each by its title.
// Past ten, l,m picks from them all.
const linkCount = (c: HelpCtx) => c.linkTitles?.length ?? 0;
const linkBindings: BindingSpec<HelpCtx>[] = [
  ...LINK_COMMANDS.map((cmd, i) => ({
    key: `${LINK_PREFIX},${linkDigit(i)}`,
    cmd,
    help: "open link",
    desc: "open a link on the task or project by its number (0 is the tenth; the popup names each)",
    relevant: (c: HelpCtx) => linkCount(c) > i,
    label: (c: HelpCtx) => {
      const title = c.linkTitles?.[i];
      return title === undefined ? null : keyLabel(title);
    },
  })),
  {
    key: `${LINK_PREFIX},${LINK_MORE_KEY}`,
    cmd: Commands.LINK_MORE,
    help: "all links",
    desc: `pick from every link on the task or project (past ${LINK_COMMANDS.length})`,
    relevant: (c: HelpCtx) => linkCount(c) > LINK_COMMANDS.length,
    label: (c: HelpCtx) => moreLabel(linkCount(c)),
  },
];

// A nested row's own keys, by what it is; listed ahead of the task's, so
// the footer names what the key does to this row.
const childBindings: BindingSpec<HelpCtx>[] = (
  Object.entries(CHILD_ACTIONS) as [
    ChildKind,
    (typeof CHILD_ACTIONS)[ChildKind],
  ][]
).flatMap(([kind, actions]) =>
  actions.map((a) => ({
    key: a.key,
    cmd: a.cmd,
    desc: a.desc,
    help: a.word,
    // A PR lens row no task has is a PR too: it can become a review.
    relevant: (c: HelpCtx) =>
      c.child === kind || (a.cmd === Commands.REVIEW_PR && c.item === "pr"),
  })),
);

const isTask = (c: HelpCtx) => c.item === "task";
// Home is a task row but not work: no done, later, kind or priority. Nor is
// a System task (Riker asking about its docs): it has its own keys.
const isWork = (c: HelpCtx) =>
  isTask(c) && c.kind !== "home" && c.kind !== "system";
const inProject = (c: HelpCtx) => Boolean(c.inProject);
const isSystem = (c: HelpCtx) => isTask(c) && c.kind === "system";
// The rows whose Canvas has Brief, Notes and Updates (`hasTabs`): work.
const hasTaskTabs = isWork;
const onColumns = (c: HelpCtx) => c.board === BoardTab.columns;
const onInbox = (c: HelpCtx) => c.board === BoardTab.inbox;
const onWins = (c: HelpCtx) => c.board === BoardTab.wins;
const onDocs = (c: HelpCtx) => c.board === BoardTab.docs;
const onDoc = (c: HelpCtx) => onDocs(c) && c.item === "doc";
const onTimers = (c: HelpCtx) => c.board === BoardTab.timers;
const onTimer = (c: HelpCtx) => onTimers(c) && c.item === "timer";
// An Inbox message (an FYI or not), not an idea.
const inboxMessage = (c: HelpCtx) =>
  onInbox(c) && (c.item === "message" || c.item === "fyi");

// A row's agent: start, stop, nudge, type, actions. Shared by the rail, the
// Canvas and the Board's cards.
const agentKeys = (
  startRelevant: (c: HelpCtx) => boolean,
): BindingSpec<HelpCtx>[] => [
  {
    key: "a,s",
    cmd: Commands.START,
    desc: "start / continue the agent",
    help: "start",
    relevant: startRelevant,
  },
  {
    key: "a,q",
    cmd: Commands.STOP,
    desc: "stop the agent and save",
    help: "stop",
    relevant: (c) => c.live,
  },
  {
    key: "a,u",
    cmd: Commands.NUDGE,
    help: "nudge",
    desc: "nudge the agent to read new reviews / CI",
    relevant: (c) => c.coding,
  },
  {
    key: "a,a",
    cmd: Commands.ACTIONS,
    help: "actions",
    desc: "actions: summarize the work, ... (pick one)",
    relevant: isWork,
  },
  {
    key: "a,x",
    cmd: Commands.CANCEL_ACTION,
    help: "cancel action",
    desc: "cancel the action setting up or running (its worktree and turn taken back)",
    relevant: (c) => Boolean(c.actionRunning),
  },
  {
    key: "g,s",
    cmd: Commands.JUMP,
    help: "tmux",
    desc: "jump your tmux client to the agent's or project's window",
    relevant: (c) => c.coding || c.item === "project",
  },
];

// The actions on a row, the same from the rail and from the Canvas.
const taskActions: BindingSpec<HelpCtx>[] = [
  ...agentKeys((c) => isWork(c) && !c.live),
  // The Canvas's; a review row on the rail has its own (rail-child.ts).
  {
    key: "a,f",
    cmd: Commands.SEND_FEEDBACK,
    help: "send to agent",
    desc: "send the review shown to the agent of the task that works on the PR (starts one that stopped)",
    relevant: (c) => Boolean(c.reviewShown),
  },
  // Chat only: the Board's cards have no Canvas to attach on.
  {
    key: "a,S",
    cmd: Commands.START_ATTACH,
    desc: "start / continue the agent and attach to it",
    help: "start+attach",
    relevant: (c) => c.coding && !c.closed,
  },
  {
    key: "a,i",
    cmd: Commands.TYPE,
    help: "type",
    desc: "type to the agent",
    relevant: (c) => isTask(c) && !c.coding,
  },
  // Its draft.
  {
    key: "d,y",
    cmd: Commands.SEND,
    desc: "send the draft (asks first)",
    help: "send",
    relevant: (c) => c.hasDraft,
  },
  {
    key: "d,e",
    cmd: Commands.EDIT_DRAFT,
    help: "edit",
    desc: "edit the draft in $EDITOR",
    relevant: (c) => c.hasDraft,
  },
  {
    key: "d,r",
    cmd: Commands.REDRAFT,
    help: "redraft",
    desc: "ask for a different draft",
    relevant: (c) => c.hasDraft,
  },
  {
    key: "d,x",
    cmd: Commands.DISMISS_DRAFT,
    help: "dismiss",
    desc: "dismiss the draft unsent",
    relevant: (c) => c.hasDraft,
  },
  // The task itself.
  {
    key: "t,d",
    cmd: Commands.DONE,
    help: "done",
    desc: "mark done",
    relevant: (c) => isWork(c) && !c.closed,
  },
  {
    key: "t,o",
    cmd: Commands.REOPEN,
    help: "reopen",
    desc: "reopen (done or dropped; its agent does not start)",
    relevant: (c) => isWork(c) && Boolean(c.closed),
  },
  {
    key: "t,r",
    cmd: Commands.REMIND,
    help: "later",
    desc: "remind me later",
    relevant: isWork,
  },
  {
    key: "t,w",
    cmd: Commands.WIN,
    help: "win",
    desc: "pin as one of today's Wins / unpin",
    relevant: isWork,
  },
  {
    key: "t,p",
    cmd: Commands.PRIORITY,
    help: "priority",
    desc: "cycle priority",
    relevant: isWork,
  },
  {
    key: "t,k",
    cmd: Commands.KIND,
    help: "kind",
    desc: "change what kind of work it is",
    relevant: isWork,
  },
  {
    key: "t,m",
    cmd: Commands.MOVE_TO_PROJECT,
    help: "move",
    desc: "move it to a project",
    relevant: (c) => c.coding,
  },
  {
    key: "t,W",
    cmd: Commands.WAIT_ON,
    help: "wait on",
    desc: "hand it to a person (waiting on them)",
    relevant: isWork,
  },
  {
    key: "t,e",
    cmd: Commands.EDIT_BRIEF,
    help: "brief",
    desc: "edit the brief in $EDITOR (before it starts; a plan step's at any time)",
    relevant: (c) => isWork(c) && (!c.started || Boolean(c.stepBrief)),
  },
  {
    key: "t,i",
    cmd: Commands.INFO,
    help: "info",
    desc: "everything Riker knows about it",
    relevant: (c) => c.item !== null,
  },
  {
    key: "t,t",
    cmd: Commands.RETITLE,
    help: "retitle",
    desc: "give the task a new title",
    relevant: isWork,
  },
  {
    key: "t,s",
    cmd: Commands.SIDE_SHELL,
    help: "shell",
    desc: "a shell beside the agent, in the task's checkout (exit closes it; the agent runs on)",
    relevant: isWork,
  },
  {
    key: "t,v",
    cmd: Commands.SIDE_NVIM,
    help: "nvim",
    desc: "nvim beside the agent, in the task's checkout (one side pane: open, it gets the keys)",
    relevant: isWork,
  },
  {
    key: "x,i",
    cmd: Commands.IGNORE,
    help: "ignore",
    desc: "ignore: not work, dropped (ctrl+z or t,o undoes)",
    relevant: isWork,
  },
  // What it links to.
  {
    key: "o,o",
    cmd: Commands.OPEN_URL,
    help: "open",
    desc: "open the link, or pick: its PRs and threads, a link on the task or project, a file the agent made",
    // A project has only its links to open.
    relevant: (c) =>
      c.item === "task" ||
      c.item === "pr" ||
      (c.item === "project" && linkCount(c) > 0),
  },
  {
    key: "o,f",
    cmd: Commands.EDIT_FILE,
    help: "edit file",
    desc: "edit a file the agent made in $EDITOR",
    relevant: isTask,
  },
  {
    key: "o,p",
    cmd: Commands.PR_DASH,
    help: "PR",
    desc: "the PR row's PR in ghdash, on the Canvas (several ask; again closes)",
    relevant: (c) => c.pr,
  },
  ...linkBindings,
  {
    key: "o,s",
    cmd: Commands.STORY_READ,
    help: "read story",
    desc: "read the task's story as markdown (e there rewrites it in $EDITOR)",
    relevant: isWork,
  },
  {
    key: "o,j",
    cmd: Commands.JOURNAL_READ,
    help: "read journal",
    desc: "read the project's journal as markdown (e there opens the file in $EDITOR)",
    relevant: inProject,
  },
  // A project's row, or a task in the project: these act on the project.
  {
    key: "p,e",
    cmd: Commands.PROJECT_EDIT,
    help: "edit",
    desc: "edit the project's name, repos and docs in $EDITOR",
    relevant: inProject,
  },
  {
    key: "p,p",
    cmd: Commands.PLAN_TAB,
    help: "plan",
    desc: "the project's plan on its Canvas, each step with its work (again: its chat)",
    relevant: inProject,
  },
  {
    key: "p,E",
    cmd: Commands.PLAN_EDIT,
    help: "edit plan",
    desc: "edit the project's plan in $EDITOR (a bucket: write its first)",
    relevant: inProject,
  },
  {
    key: "p,i",
    cmd: Commands.PROJECT_TALK,
    help: "talk",
    desc: "talk to the project's manager (made on your first line)",
    relevant: inProject,
  },
  {
    key: "p,r",
    cmd: Commands.PROJECT_RENAME,
    help: "rename",
    desc: "rename the project: its tmux session and journal folder follow, its agents keep running",
    relevant: inProject,
  },
  {
    key: "p,a",
    cmd: Commands.AUTO_START,
    help: "auto-start",
    desc: "auto-start on/off: the plan starts its next ready step by itself, stopping at holds",
    relevant: inProject,
  },
  {
    key: "p,s",
    cmd: Commands.SYNC_SETUP,
    help: "set up sync",
    desc: "set up sync: an interview drafts where the project and its tasks go outside Riker; nothing syncs until you approve it",
    relevant: (c) => c.item === "project" && !c.synced,
  },
  {
    key: "p,c",
    cmd: Commands.SYNC_EDIT,
    help: "edit sync",
    desc: "edit the sync configuration: an interview drafts the change; it waits for your approval",
    relevant: (c) => c.item === "project" && c.synced === true,
  },
  {
    key: "p,S",
    cmd: Commands.SYNC_NOW,
    help: "sync now",
    desc: "sync the project now, instead of at the next pass",
    relevant: (c) => c.item === "project" && c.synced === true,
  },
  {
    key: "p,d",
    cmd: Commands.PROJECT_DONE,
    help: "mark done",
    desc: "mark the project done (only your mark sets it; a synced project shows done there)",
    relevant: (c) => c.item === "project" && !c.projectDone,
  },
  {
    key: "p,o",
    cmd: Commands.PROJECT_REOPEN,
    help: "reopen",
    desc: "reopen a project you marked done",
    relevant: (c) => c.item === "project" && c.projectDone === true,
  },
  {
    key: "p,f",
    cmd: Commands.FORWARD_SWITCH,
    help: "forward reviews",
    desc: "forward reviews on/off: new reviews and comments on its tasks' PRs go to their agents by themselves, starting one that stopped",
    relevant: inProject,
  },
  {
    key: "x,a",
    cmd: Commands.PROJECT_ARCHIVE,
    help: "archive",
    desc: "archive the project",
    relevant: (c) => c.item === "project",
  },
  // A System task: Riker's proposal about its docs.
  {
    key: "y,y",
    cmd: Commands.DOC_ACCEPT,
    desc: "System: accept (take the shipped doc, write the drafts, or start the interview)",
    help: "accept",
    relevant: isSystem,
  },
  {
    key: "y,n",
    cmd: Commands.DOC_REJECT,
    help: "reject",
    desc: "System: reject (keep your doc, or skip)",
    relevant: isSystem,
  },
  {
    key: "y,d",
    cmd: Commands.DOC_REVIEW,
    help: "diff",
    desc: "System: read the diff in revdiff (notes you leave redraft it)",
    relevant: isSystem,
  },
];

const defaultKeymap: KeymapTable<HelpCtx> = {
  app: quietWhileTyping([
    {
      key: ":",
      cmd: Commands.PALETTE_OPEN,
      desc: "command palette",
      help: "commands",
    },
    { key: "?", cmd: Commands.HELP_OPEN, desc: "keyboard help", help: "help" },
    { key: "tab", cmd: Commands.FOCUS_NEXT, desc: "next pane" },
    { key: "ctrl+c", cmd: Commands.APP_QUIT, desc: "quit" },
    // Attached too (the terminal's scope lets it through): the agent loses
    // ctrl+e (end of line in claude's prompt; End still works).
    {
      key: "ctrl+e",
      cmd: Commands.SIDEBAR_TOGGLE,
      desc: "show / hide the rail",
    },
    // Raw mode turns off the terminal's suspend, so ctrl+z reaches Riker. An
    // attached agent still gets it (not in the terminal scope).
    {
      key: "ctrl+z",
      cmd: Commands.UNDO,
      desc: "undo the last move (yours or the Assistant's)",
    },
    {
      key: "/",
      cmd: Commands.SEARCH_OPEN,
      desc: "search: go to anything, recent rows first (the Inbox and Docs search their list)",
      help: "search",
    },
    { key: "n", cmd: Commands.WALK_NEXT, desc: "next (walk the rail)" },
    { key: "N", cmd: Commands.WALK_PREV, desc: "previous (walk the rail)" },
    // Back closes a dialog and leaves the box first, so it lands on the rail.
    {
      key: "[",
      cmd: Commands.HISTORY_BACK,
      desc: "back to where you were (history)",
    },
    {
      key: "]",
      cmd: Commands.HISTORY_FORWARD,
      desc: "forward again (history)",
    },
    // g: go to.
    {
      key: "g,r",
      cmd: Commands.GOTO_RAIL,
      help: "rail",
      desc: "go to the rail",
    },
    {
      key: "g,a",
      cmd: Commands.GOTO_CANVAS,
      help: "canvas",
      desc: "go to the Canvas (a task's live agent: attached)",
    },
    {
      key: "g,h",
      cmd: Commands.GO_HOME,
      help: "home",
      desc: "go Home: the Assistant",
      relevant: (c) => c.kind !== "home",
    },
    {
      key: "g,v",
      cmd: Commands.VIEW_TOGGLE,
      help: "view",
      desc: "switch Chat / Board",
    },
    {
      key: "g,b",
      cmd: Commands.CANVAS_TAB_1,
      help: "brief",
      desc: "go to the task's brief (over its agent while one runs)",
      relevant: hasTaskTabs,
    },
    {
      key: "g,n",
      cmd: Commands.CANVAS_TAB_2,
      help: "notes",
      desc: "go to the task's notes (over its agent while one runs)",
      relevant: hasTaskTabs,
    },
    {
      key: "g,u",
      cmd: Commands.CANVAS_TAB_3,
      help: "updates",
      desc: "go to the task's updates (over its agent while one runs)",
      relevant: hasTaskTabs,
    },
    {
      key: "g,w",
      cmd: Commands.BOARD_TAB_1,
      help: "wins",
      desc: "go to the Board: Wins",
    },
    {
      key: "g,o",
      cmd: Commands.BOARD_TAB_2,
      help: "columns",
      desc: "go to the Board: columns",
    },
    {
      key: "g,k",
      cmd: Commands.BOARD_TAB_3,
      help: "knowledge",
      desc: "go to the Board: knowledge",
    },
    {
      key: "g,i",
      cmd: Commands.BOARD_TAB_4,
      help: "inbox",
      desc: "go to the Board: Inbox",
    },
    {
      key: "g,$",
      cmd: Commands.BOARD_TAB_5,
      help: "cost",
      desc: "go to the Board: cost",
    },
    {
      key: "g,d",
      cmd: Commands.BOARD_TAB_6,
      help: "docs",
      desc: "go to the Board: Docs",
    },
    {
      key: "g,T",
      cmd: Commands.BOARD_TAB_7,
      help: "timers",
      desc: "go to the Board: Timers (reminders, follow-ups, schedules)",
    },
    { key: "t,n", cmd: Commands.NEW_TASK, help: "new task", desc: "new task" },
    // r: Riker itself.
    {
      key: "r,p",
      cmd: Commands.POLL_NOW,
      help: "poll",
      desc: "check GitHub and Slack now",
    },
    {
      key: "r,d",
      cmd: Commands.DOCS_OPEN,
      help: "brain docs",
      desc: "edit PERSONA / JOB / LEARNED ...",
    },
    {
      key: "r,c",
      cmd: Commands.STATUS_OPEN,
      help: "connections",
      desc: "connections and Advisor status",
    },
    {
      key: "r,r",
      cmd: Commands.REPOS,
      help: "repos",
      desc: "repos: where each is checked out, and checkouts to add",
    },
    {
      key: "r,s",
      cmd: Commands.SETTINGS_OPEN,
      help: "settings",
      desc: "settings: every config.json key, core's and each plugin's",
    },
  ]),
  rail: [
    ...listNav(),
    { key: "return", cmd: Commands.OPEN, desc: "select it" },
    // A project folds; a +N row shows its task's other nested rows.
    {
      key: "space",
      cmd: Commands.FOLD,
      desc: "fold / unfold the project's tasks, or show a task's other nested rows",
      relevant: (c) => c.item === "project" || c.child === ChildKind.more,
    },
    ...childBindings,
    ...railFilters,
    ...taskActions,
  ],
  // The chat box sits inside the Canvas, so all of these are reachable from
  // it, and all decline while it has focus.
  canvas: quietWhileTyping([
    ...listNav(),
    ...pageNav(),
    {
      key: "escape",
      cmd: Commands.BACK_TO_RAIL,
      desc: "back to the rail",
    },
    {
      key: "k,j",
      cmd: Commands.ESCAPE_RAIL,
      desc: "back to the rail (typed fast)",
      escape: true,
    },
    {
      key: "return",
      cmd: Commands.OPEN,
      help: "its task",
      desc: "Plan: select the step's task",
      relevant: (c) => c.planTab === true,
    },
    {
      key: "space",
      cmd: Commands.CANVAS_UNFOLD,
      help: "unfold",
      desc: "Updates: show earlier answers whole, or fold them again; Plan: fold / unfold the step's brief",
      relevant: (c) => c.updatesTab === true || c.planTab === true,
    },
    {
      key: "p,z",
      cmd: Commands.PLAN_FOLD_ALL,
      help: "fold all",
      desc: "Plan: fold or unfold every step's brief",
      relevant: (c) => c.planTab === true,
    },
    ...taskActions,
  ]),
  input: [
    {
      key: "return",
      cmd: Commands.INPUT_SUBMIT,
      desc: "send (or take the @ suggestion)",
    },
    {
      key: "tab",
      cmd: Commands.INPUT_COMPLETE,
      desc: "@: take the suggestion",
    },
    { key: "up", cmd: Commands.INPUT_PICK_UP, desc: "@: previous suggestion" },
    { key: "down", cmd: Commands.INPUT_PICK_DOWN, desc: "@: next suggestion" },
    {
      key: "ctrl+g",
      cmd: Commands.INPUT_EDITOR,
      desc: "write it in $EDITOR (save and quit sends)",
      help: "editor",
    },
    {
      key: "escape",
      cmd: Commands.INPUT_LEAVE,
      desc: "leave the box",
      help: "leave",
    },
    {
      key: "k,j",
      cmd: Commands.ESCAPE_RAIL,
      desc: "back to the rail (typed fast)",
      help: "rail",
      escape: true,
    },
  ],
  // While an error toast is up, over every pane and modal (its layer
  // exists only then): Esc dismisses the newest and does nothing else. An
  // attached agent still gets Esc; detach first.
  toast: [
    {
      key: "escape",
      cmd: Commands.TOAST_DISMISS,
      desc: "dismiss the error (the newest, one at a time)",
      help: "dismiss",
    },
  ],
  // Reserved while a terminal is attached: every other key goes to it.
  // Config's keys.terminal keeps more of Riker's or passes these on
  // (`terminalKeys`).
  terminal: [
    {
      key: "ctrl+\\",
      cmd: Commands.TERMINAL_DETACH,
      desc: "detach from the terminal",
      help: "detach",
    },
    // Unless vim has the keys there (the editor, vim claude opened, a diff
    // viewer split off the agent): vim gets every j and k at once.
    {
      key: "k,j",
      cmd: Commands.ESCAPE_RAIL,
      desc: "detach, back to the rail (typed fast; not in vim)",
      help: "rail",
      escape: true,
    },
    {
      key: "ctrl+e",
      cmd: Commands.SIDEBAR_TOGGLE,
      desc: "show / hide the rail (you stay attached)",
      help: "rail",
    },
  ],
  board: [
    ...listNav(),
    ...pageNav(),
    {
      key: "k,j",
      cmd: Commands.ESCAPE_RAIL,
      desc: "back to Chat's rail (typed fast)",
      escape: true,
    },
    // Columns move between columns; Wins between days.
    {
      key: "h",
      cmd: Commands.BOARD_LEFT,
      desc: "left: the column before; Wins: a day earlier",
      relevant: (c) => onColumns(c) || onWins(c),
    },
    {
      key: "left",
      cmd: Commands.BOARD_LEFT,
      desc: "left: the column before; Wins: a day earlier",
      relevant: (c) => onColumns(c) || onWins(c),
    },
    {
      key: "l",
      cmd: Commands.BOARD_RIGHT,
      desc: "right: the next column; Wins: a day later (never past today)",
      relevant: (c) => onColumns(c) || (onWins(c) && !c.winsToday),
    },
    {
      key: "right",
      cmd: Commands.BOARD_RIGHT,
      desc: "right: the next column; Wins: a day later (never past today)",
      relevant: (c) => onColumns(c) || (onWins(c) && !c.winsToday),
    },
    // Enter opens the card in Chat; on the Inbox, Wins, Docs and Timers it
    // opens the row in place (how triage routed it, that day's events, the
    // address, the whole note).
    {
      key: "return",
      cmd: Commands.OPEN,
      desc: "open: the task in Chat; an Inbox, Wins, Docs or Timers row in place",
      help: "open",
      relevant: (c) => c.item !== null,
    },
    // The Inbox's and Docs' / search their own lists; elsewhere the rail.
    {
      key: "/",
      cmd: Commands.SEARCH_OPEN,
      desc: "search: the Inbox and Docs their list; elsewhere go to anything",
      help: "search",
    },
    {
      key: "g,t",
      cmd: Commands.GOTO_TASK,
      help: "go to task",
      desc: "go to the task this row belongs to",
      relevant: (c) =>
        (onWins(c) && c.item !== null) ||
        (onInbox(c) && Boolean(c.inboxTask)) ||
        (onDoc(c) && Boolean(c.docOwned)) ||
        onTimer(c),
    },
    ...agentKeys(
      (c) => !c.live && (isWork(c) || (onInbox(c) && Boolean(c.inboxWork))),
    ),
    {
      key: "t,d",
      cmd: Commands.DONE,
      help: "done",
      desc: "mark done",
      relevant: (c) => isWork(c) && !c.closed,
    },
    {
      key: "t,o",
      cmd: Commands.REOPEN,
      help: "reopen",
      desc: "reopen (done or dropped; its agent does not start)",
      relevant: (c) => isWork(c) && Boolean(c.closed),
    },
    {
      key: "t,t",
      cmd: Commands.RETITLE,
      help: "retitle",
      desc: "give the task a new title",
      relevant: isTask,
    },
    {
      key: "t,m",
      cmd: Commands.MOVE_TO_PROJECT,
      help: "move",
      desc: "move the task to a project",
      relevant: (c) => isTask(c) || (onInbox(c) && Boolean(c.inboxWork)),
    },
    // The rail's Win toggle, on a Wins row: an earlier day's open Win (or
    // any open task) pinned today, one of today's unpinned.
    {
      key: "t,w",
      cmd: Commands.WIN,
      help: "win",
      desc: "Wins: pin as one of today's Wins (an earlier day's too) / unpin",
      relevant: (c) => onWins(c) && Boolean(c.winPin),
    },
    {
      key: "o,p",
      cmd: Commands.PR_DASH,
      help: "PR",
      desc: "its PR in ghdash (in Chat)",
      relevant: (c) => c.pr && !onDocs(c),
    },
    // Strays are agents too: the agents' view adopts them.
    {
      key: "p,A",
      cmd: Commands.PROJECT_ADOPT,
      help: "adopt",
      desc: "adopt a tmux session or a stray claude as a project",
      relevant: onColumns,
    },
    {
      key: "r,k",
      cmd: Commands.BOARD_COMPOSE_KNOWLEDGE,
      help: "write",
      desc: "write a knowledge entry",
      relevant: (c) => c.board === BoardTab.knowledge,
    },
    // Wins: a day's Wins and what else got done, the day before beside it.
    {
      key: "w,t",
      cmd: Commands.WINS_TODAY,
      help: "today",
      desc: "Wins: back to today",
      relevant: (c) => onWins(c) && !c.winsToday,
    },
    // Docs: every link and doc Riker holds, one row per address.
    {
      key: "D,o",
      cmd: Commands.DOCUMENTS_OPEN_LINK,
      help: "open",
      desc: "Docs: open it (a web link in the browser, a file in $EDITOR)",
      relevant: onDoc,
    },
    {
      key: "D,y",
      cmd: Commands.DOCUMENTS_COPY,
      help: "copy",
      desc: "Docs: copy the address",
      relevant: onDoc,
    },
    {
      key: "D,a",
      cmd: Commands.DOCUMENTS_ATTACH,
      help: "attach",
      desc: "Docs: attach it to another task",
      relevant: onDoc,
    },
    {
      key: "D,x",
      cmd: Commands.DOCUMENTS_REMOVE,
      help: "remove",
      desc: "Docs: take it off where it was attached (asks first; nothing outside Riker changes)",
      relevant: (c) => onDoc(c) && Boolean(c.docRemovable),
    },
    {
      key: "D,k",
      cmd: Commands.DOCUMENTS_KIND,
      help: "kind",
      desc: "Docs: next kind (PR, issue, doc, thread, file, other)",
      relevant: onDocs,
    },
    {
      key: "D,p",
      cmd: Commands.DOCUMENTS_PROJECT,
      help: "project",
      desc: "Docs: next project",
      relevant: onDocs,
    },
    {
      key: "D,g",
      cmd: Commands.DOCUMENTS_GROUP,
      help: "group",
      desc: "Docs: group by project, or one list",
      relevant: onDocs,
    },
    // Timers: every reminder, follow-up and schedule set, and what rang.
    {
      key: "T,e",
      cmd: Commands.TIMERS_EDIT,
      help: "change",
      desc: "Timers: change when it fires (a schedule: its rule), in your words",
      relevant: (c) => onTimer(c) && !c.timerRang,
    },
    {
      key: "T,s",
      cmd: Commands.TIMERS_SNOOZE,
      help: "snooze",
      desc: "Timers: push it back (a schedule skips its next time; one that rang: set it again)",
      relevant: (c) => onTimer(c) && Boolean(c.timerSnoozable),
    },
    {
      key: "T,x",
      cmd: Commands.TIMERS_CANCEL,
      help: "cancel",
      desc: "Timers: cancel it (a reminder brings its task back now; one that rang stops ringing)",
      relevant: onTimer,
    },
    {
      key: "T,n",
      cmd: Commands.TIMERS_NEW,
      help: "new",
      desc: "Timers: set a new follow-up, schedule or reminder on a task, in your words",
      relevant: onTimers,
    },
    {
      key: "T,f",
      cmd: Commands.TIMERS_FILTER,
      help: "filter",
      desc: "Timers: next filter (follow-ups, schedules, reminders, rang)",
      relevant: onTimers,
    },
    // The Inbox: every message triage saw and every Advisor idea.
    {
      key: "i,m",
      cmd: Commands.MAKE_TASK,
      help: "make task",
      desc: "Inbox: make it a task (an idea: approve it)",
      relevant: (c) =>
        onInbox(c) &&
        ((c.item === "idea" && !c.handled) ||
          (inboxMessage(c) && !c.inboxTask)),
    },
    {
      key: "i,d",
      cmd: Commands.DISMISS_IDEA,
      help: "dismiss",
      desc: "Inbox: dismiss the Advisor idea",
      relevant: (c) => onInbox(c) && c.item === "idea" && !c.handled,
    },
    // i,x on any message clears it off "actionable" and changes nothing
    // else: the task it made or joined stays. Undoing that task is x,i, and
    // only on the message that made it, never one that joined another's.
    {
      key: "i,x",
      cmd: Commands.INBOX_READ,
      help: "dismiss",
      desc: "Inbox: dismiss it (marked read, it leaves actionable; its task stays)",
      relevant: (c) => inboxMessage(c) && !c.inboxRead,
    },
    {
      key: "x,i",
      cmd: Commands.IGNORE,
      help: "ignore",
      desc: "Inbox: ignore (drops the task it made; ctrl+z undoes)",
      relevant: (c) =>
        onInbox(c) && c.item === "message" && Boolean(c.inboxMade),
    },
    {
      key: "o,o",
      cmd: Commands.OPEN_URL,
      help: "open",
      desc: "open the link (an Inbox message's)",
      relevant: inboxMessage,
    },
    {
      key: "i,f",
      cmd: Commands.INBOX_FILTER,
      help: "filter",
      desc: "Inbox: next filter",
      relevant: onInbox,
    },
    {
      key: "i,n",
      cmd: Commands.INBOX_NOISE,
      help: "noise filter",
      desc: "Inbox: create noise filter (triage files its like as FYI)",
      relevant: (c) => inboxMessage(c) && !c.inboxTask,
    },
    {
      key: "i,u",
      cmd: Commands.INBOX_RETRIAGE,
      help: "re-triage",
      desc: "Inbox: re-run triage on it",
      relevant: (c) => inboxMessage(c) && !c.inboxTask,
    },
    {
      key: "a,f",
      cmd: Commands.SEND_FEEDBACK,
      help: "send to agent",
      desc: "Inbox: send this comment to the agent of the task that works on its PR (starts one that stopped)",
      relevant: (c) => inboxMessage(c) && Boolean(c.inboxFeedback),
    },
    {
      key: "i,b",
      cmd: Commands.INBOX_BODY,
      help: "body",
      desc: "Inbox: show the whole message, or cap it again",
      relevant: inboxMessage,
    },
  ],
};

// The binding table with config's keys laid over the defaults (`keys.bind`,
// an older config's names under it), a key per task action that asks for
// one (config.json `actions.<name>.key`), on the rail and Canvas, and the
// keys an attached terminal leaves to Riker (`keys.terminal`). What could
// not apply comes back in `refused` and `terminalRefused`.
export function buildKeymap(
  keys: KeysConfig & LegacyKeysConfig = {},
  actions: ActionKey[] = [],
): {
  table: KeymapTable<HelpCtx>;
  refused: RefusedOverride[];
  terminalRefused: TerminalRefusal[];
} {
  const { table: laid, refused } = layOverrides({
    ...legacyBinds(keys),
    ...keys.bind,
  });
  const withActions = withActionKeys(laid, actions);
  const { table, refused: terminalRefused } = terminalKeys(
    withActions,
    keys.terminal ?? {},
  );
  return { table, refused, terminalRefused };
}

// The scopes that are live together: a pane's and the app's above it.
const PANE_STACKS = ["rail", "canvas", "input", "board"].map((pane) => [
  pane,
  "app",
]);

// The longer key, when one key's strokes start the other's. A key that both
// runs a command and starts a sequence holds every time for
// `keys.sequenceMs`, waiting to see which was meant.
export function startsOther(a: string, b: string): string | null {
  const [short, long] =
    keyStrokes(a).length <= keyStrokes(b).length ? [a, b] : [b, a];
  const s = keyStrokes(short);
  const l = keyStrokes(long);
  if (s.length === l.length) {
    return null;
  }
  return s.every((stroke, i) => l[i] === stroke) ? long : null;
}

// Config's overrides laid over the table, in the order config lists them,
// less any that would make a key in a pane both a command and the start of
// a sequence there.
function layOverrides(overrides: KeyOverrides): {
  table: KeymapTable<HelpCtx>;
  refused: RefusedOverride[];
} {
  let kept: KeyOverrides = {};
  const waits: RefusedOverride[] = [];
  for (const [cmd, key] of Object.entries(overrides)) {
    const trial = { ...kept, [cmd]: key };
    const why =
      key === null
        ? null
        : overlapping(applyKeyOverrides(defaultKeymap, trial).table, cmd, key);
    if (why) {
      waits.push({ cmd, key, why });
    } else {
      kept = trial;
    }
  }
  const { table, refused } = applyKeyOverrides(defaultKeymap, kept);
  return { table, refused: [...refused, ...waits] };
}

function overlapping(
  table: KeymapTable<HelpCtx>,
  cmd: string,
  key: string,
): string | null {
  for (const stack of PANE_STACKS) {
    const specs = stack
      .flatMap((scope) => table[scope] ?? [])
      .filter((s) => !s.escape);
    if (!specs.some((s) => s.cmd === cmd && s.key === key)) {
      continue;
    }
    const other = specs.find((s) => startsOther(key, s.key));
    if (other) {
      return `${key} and ${other.key} (${other.desc}) would make one wait for the other in ${stack[0]}`;
    }
  }
  return null;
}

function withActionKeys(
  laid: KeymapTable<HelpCtx>,
  actions: ActionKey[],
): KeymapTable<HelpCtx> {
  const { bound } = actionKeys(actions, laid);
  if (bound.length === 0) {
    return laid;
  }
  const specs: BindingSpec<HelpCtx>[] = bound.map((a) => ({
    key: a.key,
    cmd: actionCommand(a.name),
    desc: `action: ${a.title}`,
    // In the footer too, on the rows it is offered on (a review that just
    // arrived offers its guide).
    help: a.name,
    relevant: (c: HelpCtx) =>
      isWork(c) && (c.actions?.includes(a.name) ?? true),
  }));
  return {
    ...laid,
    rail: [...(laid.rail ?? []), ...specs],
    canvas: [...(laid.canvas ?? []), ...quietWhileTyping(specs)],
  };
}

export interface TerminalRefusal {
  key: string;
  why: string;
}

// Where a key Riker keeps from an attached terminal finds its command: the
// terminal sits in the Canvas, so the app's keys and the Canvas's apply.
const KEPT_FROM = ["app", "canvas"] as const;

// `keys.terminal` laid over the terminal scope. The passthrough lets every
// key that scope binds go on to the keymap, so keeping a key is a binding
// there naming the command it runs outside (no terminal handler takes it,
// and the app's or the Canvas's does); passing one drops its binding.
export function terminalKeys(
  table: KeymapTable<HelpCtx>,
  wants: Record<string, string>,
): { table: KeymapTable<HelpCtx>; refused: TerminalRefusal[] } {
  const refused: TerminalRefusal[] = [];
  let terminal = [...(table.terminal ?? [])];
  for (const [key, want] of Object.entries(wants)) {
    const refuse = (why: string) => refused.push({ key, why });
    const problem = keyProblem(key);
    if (problem) {
      refuse(problem);
      continue;
    }
    const held = terminal.filter((b) => b.key === key);
    if (want === "pass") {
      if (held.length === 0) {
        refuse("it already goes to the terminal");
        continue;
      }
      const rest = terminal.filter((b) => b.key !== key);
      if (!rest.some((b) => b.cmd === Commands.TERMINAL_DETACH)) {
        refuse("it is the only key that detaches");
        continue;
      }
      terminal = rest;
      continue;
    }
    if (want !== "riker") {
      refuse(`say "riker" or "pass", not ${JSON.stringify(want)}`);
      continue;
    }
    if (held.length > 0) {
      continue;
    }
    if (keyStrokes(key).length > 1) {
      refuse("a sequence: its first key would go to the terminal");
      continue;
    }
    const source = KEPT_FROM.flatMap((scope) => table[scope] ?? []).find(
      (b) => b.key === key && !b.escape,
    );
    if (!source) {
      refuse("Riker binds nothing to it outside a terminal");
      continue;
    }
    const { escape: _escape, typing: _typing, ...kept } = source;
    terminal.push(kept);
  }
  return { table: { ...table, terminal }, refused };
}

// An older config's key names as overrides: goTo was the search chord, back
// and forward history, railChord the two-letter way to the rail.
export function legacyBinds(keys: LegacyKeysConfig): KeyOverrides {
  const out: KeyOverrides = {};
  if (keys.goTo) {
    out[Commands.SEARCH_OPEN] = keys.goTo;
  }
  if (keys.back) {
    out[Commands.HISTORY_BACK] = keys.back;
  }
  if (keys.forward) {
    out[Commands.HISTORY_FORWARD] = keys.forward;
  }
  const chord = keys.railChord?.find((c) => c.length === 2);
  if (keys.railChord && !chord) {
    out[Commands.ESCAPE_RAIL] = null;
  } else if (chord) {
    out[Commands.ESCAPE_RAIL] = `${chord[0]},${chord[1]}`;
  }
  return out;
}

// The names of an older config's keys that are now read through `bind`.
export function legacyKeyNames(keys: LegacyKeysConfig): string[] {
  return (["goTo", "back", "forward", "railChord", "railChordMs"] as const)
    .filter((k) => keys[k] !== undefined)
    .map((k) => `keys.${k}`);
}

// Riker's own over opentui-app's. sequenceMs runs out only on a key that is
// both a command and the start of a sequence, which neither the table nor
// config's keys may make (`startsOther`); any other sequence runs on its
// last key. The which-key popup comes soon after a pause, and the footer
// shows the typed prefix at once.
export const RIKER_KEY_TIMING: Partial<KeyTiming> = {
  whichKeyMs: 200,
  sequenceMs: 500,
};

// How long sequences wait, config's over the defaults (an older config's
// railChordMs is the escape window).
export function keyTiming(
  keys: KeysConfig & LegacyKeysConfig = {},
): Partial<KeyTiming> {
  const ms = (v: number | undefined) =>
    typeof v === "number" && v > 0 ? v : undefined;
  const out: Partial<KeyTiming> = { ...RIKER_KEY_TIMING };
  const escape = ms(keys.escapeMs) ?? ms(keys.railChordMs);
  if (escape) {
    out.escapeMs = escape;
  }
  const whichKey = ms(keys.whichKeyMs);
  if (whichKey) {
    out.whichKeyMs = whichKey;
  }
  const sequence = ms(keys.sequenceMs);
  if (sequence) {
    out.sequenceMs = sequence;
  }
  return out;
}

// A task action's own key: what config asks for, by the action's name.
export interface ActionKey {
  name: string;
  key: string;
  title: string;
}

export const actionCommand = (name: string) => `${Commands.ACTIONS}.${name}`;

// The scopes an action key lands in, and the app scope above them both.
const ACTION_KEY_SCOPES = ["app", "rail", "canvas"];

// Which asked-for keys are bound. A key Riker already uses where the rows are
// (on the rail, the Canvas or app-wide), or one an earlier action took, is
// refused rather than shadowing a move: the action stays in the . picker.
export function actionKeys(
  actions: ActionKey[],
  table: KeymapTable<HelpCtx> = defaultKeymap,
): {
  bound: ActionKey[];
  refused: { name: string; key: string; why: string }[];
} {
  const owner = new Map<string, string>();
  for (const scope of ACTION_KEY_SCOPES) {
    for (const spec of table[scope] ?? []) {
      if (!owner.has(spec.key)) {
        owner.set(spec.key, spec.desc);
      }
    }
  }
  const bound: ActionKey[] = [];
  const refused: { name: string; key: string; why: string }[] = [];
  for (const a of actions) {
    const taken = owner.get(a.key);
    if (taken) {
      refused.push({
        name: a.name,
        key: a.key,
        why: `${a.key} is taken (${taken})`,
      });
      continue;
    }
    const overlap = [...owner.keys()].find((k) => startsOther(a.key, k));
    if (overlap) {
      refused.push({
        name: a.name,
        key: a.key,
        why: `${a.key} and ${overlap} (${owner.get(overlap)}) would make one wait for the other`,
      });
      continue;
    }
    owner.set(a.key, `action: ${a.title}`);
    bound.push(a);
  }
  return { bound, refused };
}

export const keymap = defaultKeymap;
