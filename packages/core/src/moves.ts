// Every move the Assistant or an agent can make, in one registry. riker-tools
// reads it for its commands and help, the desk for its dispatch, which
// runs each on its desk. A move from
// another process goes through the `moves` table: riker-tools inserts it and
// waits, the desk claims it, runs it, and writes back one line of result.

import type { Mutable } from "effect/Types";
import type { NoiseRule } from "./config";
import { runtimesOf } from "./brain";
import type { Desk } from "./desk";
import { inTmux } from "./driver";
import { SwitchValue } from "./digests";
import { DocName, head } from "./docs";
import { docNamed, propose } from "./proposals";
import { setupProject } from "./sync-setup";
import { logger } from "./log";
import {
  describeRule,
  parseAt,
  parseIn,
  parseTimerRef,
  parseWhen,
  DAY_MS,
  TimerError,
  timerLine,
  timerRef,
} from "./timers";
import { findProject, projectLine } from "./lookup";
import { actionNamed, actionsFor, ActionVia } from "./task-actions";
import { EdgeKind, HOLDING, LINK_KINDS, type LinkKind } from "./edges";
import { checkLink, storedLink } from "./links";
import {
  findStep,
  hasPlan,
  parsePlan,
  readPlan,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "./plan";
import {
  parseSubject,
  SubjectSource,
  SubjectType,
  subjectKey,
} from "./subjects";
import { isClosed } from "./rows";
import { plainRunner, sleep, type Timers } from "./runner";
import { noteRef, parseNoteRef } from "./task-notes";
import * as repos from "./repos";
import { type Store, taskRef, parseTaskRef, projectRepos } from "./store";
import { matchStray, strayLabel, strayRef, type Stray } from "./strays";
import {
  Kind,
  MoveStatus,
  ProjectStatus,
  ProposalSource,
  TaskStatus,
  TurnRole,
  type MoveRow,
  type ProjectRow,
  type TaskRow,
  type TimerRow,
} from "./types";

const log = logger("moves");

export class MoveError extends Error {}

export interface MoveArg {
  help: string;
  required?: boolean;
  // The only values it takes, compared without case; runMove refuses any
  // other, so help never names a value the move would not take.
  values?: readonly string[];
  // What the move uses when it is not given.
  default?: string;
  // riker-tools reads this arg as a path (- for stdin) into the arg named
  // here, so long text, quotes and $ never ride the shell.
  fileInto?: string;
  // Given bare (--whole), it reads "true".
  flag?: boolean;
}

export interface MoveSpec {
  help: string;
  // One call's words after `move <verb>`, as help shows it.
  example: string;
  // Acts on one task, named by the `task` arg (RIKER-0012).
  task: boolean;
  // The arg riker-tools takes without a flag (after the task, when the move
  // has one).
  positional?: string;
  args: Record<string, MoveArg>;
  run(
    desk: Desk,
    task: TaskRow | null,
    args: Record<string, string>,
    // "you", "assistant", or "agent RIKER-0012".
    by: string,
  ): string | Promise<string>;
}

const PRIORITIES = ["urgent", "important", "regular"] as const;
const YES_NO = ["yes", "no"] as const;
const SWITCHES = Object.values(SwitchValue);

// An arg's help with the values it takes and its default, as every reader
// (riker-tools help, the Assistant's prompt) says it.
export function argText(arg: MoveArg): string {
  const notes = [
    ...(arg.values ? [`one of: ${arg.values.join(" | ")}`] : []),
    ...(arg.default === undefined ? [] : [`default: ${arg.default}`]),
  ];
  return notes.length ? `${arg.help} (${notes.join("; ")})` : arg.help;
}

// The first sentence of a move's help: its line in a list of moves.
export function moveSummary(spec: MoveSpec): string {
  const end = spec.help.indexOf(". ");
  return end < 0 ? spec.help : spec.help.slice(0, end);
}

// What is wrong when an arg is given a value it does not take, or null.
export function badValue(
  spec: MoveSpec,
  args: Record<string, string>,
): string | null {
  for (const [name, arg] of Object.entries(spec.args)) {
    const given = args[name]?.trim();
    if (!arg.values || !given) {
      continue;
    }
    if (!arg.values.some((v) => v.toLowerCase() === given.toLowerCase())) {
      return `--${name} takes ${arg.values.join(" | ")}: got ${args[name]}`;
    }
  }
  return null;
}

function ref(task: TaskRow | null): string {
  return task ? taskRef(task.id) : "";
}

// Another task named in an argument (--on RIKER-0012).
function taskArg(store: Store, value: string): number {
  const id = parseTaskRef(value);
  if (!id || !store.getTask(id)) {
    throw new MoveError(`no task ${value}`);
  }
  return id;
}

function remindDays(value: string): number {
  const days = Number(value);
  if (!Number.isFinite(days) || days < 1) {
    throw new MoveError(`days must be a number from 1: got ${value}`);
  }
  return days;
}

// A timer named by its ref (T3), and on this task.
function ownTimer(store: Store, task: TaskRow, value: string): TimerRow {
  const id = parseTimerRef(value);
  const timer = id === null ? null : store.getTimer(id);
  if (!timer || timer.task_id !== task.id) {
    throw new MoveError(
      `${ref(task)} has no timer ${value}: its timers are on its header (T3)`,
    );
  }
  return timer;
}

// A timer's words (a rule, a time) that do not parse are the caller's to fix.
async function timerArgAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof TimerError) {
      throw new MoveError(err.message);
    }
    throw err;
  }
}

function timerArg<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TimerError) {
      throw new MoveError(err.message);
    }
    throw err;
  }
}

// Kinds a move may make or set; anything else is Riker's own.
const KINDS = [Kind.general, Kind.coding, Kind.reply, Kind.task] as const;

function kindNamed(name: string): Kind {
  const kind = KINDS.find((k) => k === name.trim());
  if (!kind) {
    throw new MoveError(`kind must be ${KINDS.join(" | ")}: got ${name}`);
  }
  return kind;
}

// A noise rule from a move's args. Each regex compiles before it is saved,
// so a typo is answered now rather than skipped at triage time.
function noiseRule(args: Record<string, string>): NoiseRule {
  const rule: Mutable<NoiseRule> = { reason: args.reason.trim() };
  for (const field of ["author", "title", "body"] as const) {
    const pattern = args[field]?.trim();
    if (!pattern) {
      continue;
    }
    try {
      new RegExp(pattern, "i");
    } catch {
      throw new MoveError(`--${field} is not a regex: ${pattern}`);
    }
    rule[field] = pattern;
  }
  const channel = args.channel?.trim();
  if (channel) {
    if (channel !== "github" && channel !== "slack") {
      throw new MoveError(`channel must be github | slack: got ${channel}`);
    }
    rule.channel = channel;
  }
  const reasons = (args.github_reason ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (reasons.length) {
    rule.githubReason = reasons;
  }
  if (!rule.author && !rule.title && !rule.body && !rule.githubReason) {
    throw new MoveError(
      "noise needs a pattern: --author, --title, --body or --github_reason",
    );
  }
  return rule;
}

// A brief given inline; null when it was not. Line breaks are kept: they
// make a brief readable (BRIEF_STYLE).
function briefText(
  args: Record<string, string>,
  inline: string,
): string | null {
  return args[inline]?.trim() ? args[inline] : null;
}

// How the Assistant writes a brief. Whitespace over symbols: a newline
// costs what a space does, a Markdown marker is a token more. Only in the
// Assistant's prompt, which makes most briefs: in a coding brief it would
// ride every request of every session.
export const BRIEF_STYLE =
  "Write a brief as short plain paragraphs, a blank line between, each under its label on its own line: What to change, Where, Why, Constraints, Related, Owner's words (skip empty ones). No bullets, bold, tables, headings or (1) markers.";

// What a brief leaves out. How work is delivered (push, PR, merge, done) is
// the brain docs' (CODING.md), which every coding agent reads; a brief's
// word outranks them in the agent's eyes, so one there overrides the owner.
export const BRIEF_OMITS =
  "Leave out how the work is delivered: pushing, opening a PR, draft or not, who merges, how to report done. CODING.md and the other brain docs say that to every coding agent, and a brief that says it overrides them.";

// A name that matches no project says which ones there are, so the caller
// can pick one or ask the owner whether to make it.
function switchValue(v: string | undefined): SwitchValue {
  const known = Object.values(SwitchValue) as string[];
  const to = v?.trim().toLowerCase() ?? "";
  if (!known.includes(to)) {
    throw new MoveError(`say on, off or default, not ${v ?? "nothing"}`);
  }
  return to as SwitchValue;
}

function projectNamed(store: Store, name: string): ProjectRow {
  const project = findProject(store, name);
  if (project?.status === ProjectStatus.active) {
    return project;
  }
  const active = store
    .listProjects()
    .filter((p) => p.status === ProjectStatus.active)
    .map((p) => p.name);
  throw new MoveError(
    `no project ${name}${project ? " (it is archived)" : ""}. ${active.length ? `Projects: ${active.join(", ")}.` : "There are no projects."} Make one with project_new.`,
  );
}

// A step `new --step` can make: in the project's plan's Steps section, and
// no task's yet.
function stepToMake(
  store: Store,
  project: ProjectRow | null,
  words: string,
): void {
  if (!project) {
    throw new MoveError(
      "--step needs --project: the project whose plan has it",
    );
  }
  const plan = parsePlan(readPlan(store, project));
  const found = findStep(plan, words);
  if (!found.ok) {
    throw new MoveError(found.why);
  }
  const made = found.step.addresses
    .filter((a) => a.startsWith("task:"))
    .map((a) => store.getTask(Number(a.slice("task:".length))))
    .find((t): t is TaskRow => t !== null);
  if (made || found.step.task !== null) {
    throw new MoveError(
      `the step "${found.step.text}" is made already${made ? ` (${ref(made)})` : ""}: link another task to a step with step`,
    );
  }
}

function checkRepo(repo: string): string {
  try {
    return repos.checkRepo(repo);
  } catch (err) {
    throw new MoveError(err instanceof Error ? err.message : String(err));
  }
}

// A web address, or a file on disk that opens in $EDITOR (core/links.ts).
// Holding a PR takes a PR, and following takes something messages arrive
// on: a PR or issue, a Slack thread or DM.
const FOLLOWABLE: readonly string[] = [
  SubjectType.pr,
  SubjectType.issue,
  SubjectType.thread,
  SubjectType.dm,
];

function linkKind(as: string | undefined, url: string): LinkKind {
  const kind = (as?.trim() || EdgeKind.refs) as LinkKind;
  if (!LINK_KINDS.includes(kind)) {
    throw new MoveError(`--as ${as} is not one of ${LINK_KINDS.join(", ")}`);
  }
  const ref = parseSubject(url);
  if (HOLDING.includes(kind) && ref?.type !== SubjectType.pr) {
    throw new MoveError(`--as ${kind} takes a GitHub pull request URL`);
  }
  if (
    kind === EdgeKind.follows &&
    (!ref || ref.source === SubjectSource.url || !FOLLOWABLE.includes(ref.type))
  ) {
    throw new MoveError(
      "--as follows takes a PR, an issue or a Slack thread: messages arrive on those",
    );
  }
  return kind;
}

function checkUrl(url: string): string {
  const out = checkLink(url);
  if (out instanceof Error) {
    throw new MoveError(out.message);
  }
  return out;
}

// --path, --clone, --rename and --anyway answer "needs path". --path never
// moves a repo whose checkout is still good: a path an agent passes may be
// its own worktree, which goes.
async function answerPath(
  store: Store,
  desk: Desk,
  repo: string,
  args: Record<string, string>,
): Promise<void> {
  try {
    if (args.rename) {
      desk.renameRepo(repo, args.rename);
      return;
    }
    if (args.clone === "yes") {
      if (repos.checkMapped(store, desk.seams, desk.config(), repo)) {
        await desk.run(desk.cloneRepo(repo));
      }
      return;
    }
    if (
      args.path &&
      repos.checkMapped(store, desk.seams, desk.config(), repo)
    ) {
      desk.mapRepo(repo, args.path);
    }
    const path = repos.repoPath(desk.config(), repo);
    if (args.anyway === "yes" && path) {
      desk.allowMismatch(repo, path);
    }
  } catch (err) {
    throw new MoveError(err instanceof Error ? err.message : String(err));
  }
}

function pathWords(need: repos.PathNeed): string {
  const { repo, problem } = need;
  const found = need.candidates.map(
    (c) =>
      `${repos.tildePath(c.path)}${c.guess ? " (folder name only, no GitHub remote)" : ""}`,
  );
  const fix = repos.problemFix(problem);
  const options = [
    problem.kind === "mismatch" &&
      `--rename ${problem.remotes[0]} to call the repo that everywhere, or --anyway yes to use it as is`,
    fix && `--path ${repos.tildePath(fix)}`,
    `--path /path/to/checkout`,
    `--clone yes (to ${repos.tildePath(need.clone)})`,
    `--scratch yes`,
  ].filter(Boolean);
  return [
    `needs path: ${repos.describeProblem(repo, problem)}.`,
    found.length ? `Found on disk: ${found.join(", ")}.` : "",
    `Ask the owner, then pass --repo ${repo} with ${options.join("; ")}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

// A start that would open a dialog in the TUI answers in words: the caller
// asks the owner and calls again with what they said. The branch question
// is the TUI's; a move takes the suggested one.
async function start(
  store: Store,
  desk: Desk,
  task: TaskRow,
  args: Record<string, string>,
): Promise<string> {
  if (args.repo) {
    desk.setTaskRepo(task.id, checkRepo(args.repo));
  }
  const repo = store.getTask(task.id)?.repo ?? null;
  if (repo) {
    await answerPath(store, desk, repo, args);
  }
  const opts = {
    note: args.note || undefined,
    branch: args.branch?.trim() || undefined,
    noWorktree: args.scratch === "yes",
  };
  let result = await desk.run(desk.startAgent(task.id, opts));
  if (result.type === "needs" && result.need.what === "branch") {
    result = await desk.run(
      desk.startAgent(task.id, {
        ...opts,
        branch: result.need.suggested,
      }),
    );
  }
  switch (result.type) {
    case "started": {
      const said = result.project
        ? `started ${ref(task)}'s coding agent in project ${result.project.name}`
        : `started ${ref(task)}'s agent`;
      return result.warning ? `${said}; warning: ${result.warning}` : said;
    }
    case "queued":
      return `${ref(task)} is ${result.reason}: it starts by itself when one finishes`;
    case "starting":
      return `${ref(task)}'s agent is already starting`;
    case "needs":
      switch (result.need.what) {
        case "repo":
          throw new MoveError(
            `needs repo: which repo is ${ref(task)} in? ${result.need.choices.length ? `Known: ${result.need.choices.join(", ")}. ` : ""}Pass --repo owner/repo, or --scratch yes for a scratch folder.`,
          );
        case "path":
          throw new MoveError(pathWords(result.need));
        case "branch":
          throw new MoveError(`needs branch: pass --branch`);
      }
    // falls through: the switch above always throws
    case "failed":
      throw new MoveError(`could not start ${ref(task)}: ${result.error}`);
  }
}

// What is wrong when a move is called with more bare words than it takes
// (the task, and its one positional), or null. Those words would be dropped
// and the move made without them.
export function extraPositionals(
  spec: MoveSpec,
  given: readonly unknown[] | undefined,
): string | null {
  const takes = (spec.task ? 1 : 0) + (spec.positional ? 1 : 0);
  const extra = (given ?? []).slice(takes).map(String);
  if (!extra.length) {
    return null;
  }
  const flags = Object.keys(spec.args)
    .filter((name) => name !== spec.positional)
    .map((name) => `--${name}`);
  return `unexpected ${extra.join(" ")}: give it with a flag${flags.length ? ` (${flags.join(", ")})` : ""}`;
}

export const MOVES: Record<string, MoveSpec> = {
  done: {
    help: "Mark the task done. Its answer names what is not merged yet, if its PR or branch says so; reopen undoes it",
    example: "RIKER-0012",
    task: true,
    args: {},
    // The owner's d asks first when the work is not merged; the Assistant
    // moves on the owner's words, so it closes, and names what its PR or
    // branch says is not merged for the owner to hear.
    async run(desk, task) {
      const why = (await desk.run(desk.unmergedWork(task!.id)))?.why;
      const r = await desk.run(desk.close(task!.id));
      const warnings = [
        ...(why ? [`${why}; reopen undoes it`] : []),
        ...r.warnings,
      ];
      return warnings.length
        ? `${ref(task)} marked done; ${warnings.join("; ")}`
        : `${ref(task)} marked done`;
    },
  },
  remind: {
    help: "Put the task away until a day: days from now (1 = tomorrow)",
    example: "RIKER-0012 --days 3",
    task: true,
    args: { days: { help: "days from now", required: true } },
    run(desk, task, args) {
      const at = desk.remind(task!.id, remindDays(args.days));
      return `${ref(task)} back on ${at.slice(0, 10)}`;
    },
  },
  followup: {
    help: "Wake the task's agent at a time, once, with what to do then (check a PR again tomorrow and report)",
    example: 'RIKER-0012 --in 1d --note "check the PR\'s checks and report"',
    task: true,
    args: {
      in: { help: "how long from now: 30m, 3h, 1d, 2w" },
      at: { help: "or when: an ISO date and time (2026-11-24T09:00)" },
      note: { help: "what to do when it comes due", required: true },
    },
    run(desk, task, args) {
      if (!args.in?.trim() === !args.at?.trim()) {
        throw new MoveError("followup needs --in or --at, not both");
      }
      // Read once: dueIn rounds down, so a later read says 23h for --in 1d.
      const now = desk.now();
      const at = timerArg(() =>
        args.in?.trim() ? parseIn(args.in, now) : parseAt(args.at!, now),
      );
      const timer = desk.followup(task!.id, at, args.note);
      return `${timerRef(timer.id)}: ${ref(task)} ${timerLine(timer, now)}`;
    },
  },
  schedule: {
    help: 'Wake a task on a rule, every time it comes round: daily, weekdays or day names, and a time ("weekdays 09:00", "mon,thu 14:30"). --task puts it on a task; --brief makes a task for it',
    example:
      '"weekdays 09:00" --task RIKER-0012 --note "read the overnight alerts"',
    task: false,
    positional: "rule",
    args: {
      rule: {
        help: "days and a local time: daily 7am, weekdays 09:00, mon,thu 14:30",
        required: true,
      },
      task: { help: "the task it wakes (RIKER-0012)" },
      brief: { help: "or what to do each time: a new task is made for it" },
      title: { help: "with --brief: the new task's title" },
      project: { help: "with --brief: the project it belongs to" },
      note: { help: "what to do each time (default: the brief)" },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      if (!args.task?.trim() === !args.brief?.trim()) {
        throw new MoveError("schedule needs --task or --brief, not both");
      }
      const rule = timerArg(() => describeRule(args.rule));
      let task = args.task?.trim()
        ? store.getTask(taskArg(store, args.task))
        : null;
      if (task?.kind === Kind.home) {
        throw new MoveError(`${args.task} is Home, not a task`);
      }
      if (!task) {
        const brief = args.brief.trim();
        const project = args.project ? projectNamed(store, args.project) : null;
        task = store.batch(() => {
          const made = desk.newTask(
            args.title?.trim() || head(brief, 60),
            Kind.general,
            brief,
            {
              projectId: project?.id ?? null,
            },
          );
          store.addTurn({
            taskId: made.id,
            role: TurnRole.trigger,
            body: `Made by ${by} to run ${rule}`,
          });
          return made;
        });
      }
      const timer = timerArg(() =>
        desk.schedule(
          task.id,
          args.rule,
          args.note?.trim() || (args.brief?.trim() ?? ""),
        ),
      );
      return `${timerRef(timer.id)}: ${ref(task)} ${timerLine(timer, desk.now())}`;
    },
  },
  unschedule: {
    help: "Cancel the task's follow-ups and schedules, or one (--timer T3)",
    example: "RIKER-0012 --timer T3",
    task: true,
    args: { timer: { help: "the one to cancel (T3); default all of them" } },
    run(desk, task, args) {
      const id = args.timer?.trim() ? parseTimerRef(args.timer) : undefined;
      if (id === null) {
        throw new MoveError(`no timer ${args.timer}: timers are T3`);
      }
      const gone = desk.unschedule(task!.id, id);
      if (gone.length === 0) {
        throw new MoveError(
          `${ref(task)} has no ${id ? `timer ${timerRef(id)}` : "follow-ups or schedules"}`,
        );
      }
      return `cancelled ${gone.map((t) => timerRef(t.id)).join(", ")} on ${ref(task)}`;
    },
  },
  retime: {
    example: "RIKER-0012 --timer T3 --in 1d",
    help: "Move one of the task's timers (--timer T3): a follow-up or reminder to --in or --at, a schedule to a new --rule, or any of them --when in your words",
    task: true,
    args: {
      timer: { help: "the one to change (T3)", required: true },
      in: { help: "a follow-up or reminder: how long from now (30m, 3h, 1d)" },
      at: { help: "or when: an ISO date and time (2026-11-24T09:00)" },
      rule: { help: "a schedule: its new days and time (weekdays 09:00)" },
      when: {
        help: 'or in your words, read by the scheduler model: "tomorrow after lunch", "every weekday at 9"',
      },
    },
    async run(desk, task, args) {
      const timer = ownTimer(desk.store, task!, args.timer);
      if (args.when?.trim()) {
        const reading = await timerArgAsync(() =>
          desk.readTimerWords(timer.id, args.when),
        );
        const changed = timerArg(() => desk.retimeTo(timer.id, reading));
        return `${timerRef(changed.id)}: ${ref(task)} ${timerLine(changed, desk.now())}`;
      }
      if (args.in?.trim() && args.at?.trim()) {
        throw new MoveError("retime takes --in or --at, not both");
      }
      const when = args.in?.trim() || args.at?.trim();
      const changed = timerArg(() =>
        desk.retime(timer.id, {
          at: when ? parseWhen(when, desk.now()) : undefined,
          rule: args.rule?.trim() || undefined,
        }),
      );
      return `${timerRef(changed.id)}: ${ref(task)} ${timerLine(changed, desk.now())}`;
    },
  },
  snooze: {
    example: "RIKER-0012 --timer T3 --by 3h",
    help: "Push one of the task's timers back (--timer T3): a follow-up or reminder by --by (default 1d) from when it was due, a schedule past its next time",
    task: true,
    args: {
      timer: { help: "the one to push back (T3)", required: true },
      by: { help: "how long: 30m, 3h, 1d, 2w (default 1d)" },
    },
    run(desk, task, args) {
      const timer = ownTimer(desk.store, task!, args.timer);
      const by = args.by?.trim()
        ? timerArg(() => parseIn(args.by, new Date(0)).getTime())
        : DAY_MS;
      const changed = timerArg(() => desk.snooze(timer.id, by));
      return `${timerRef(changed.id)}: ${ref(task)} ${timerLine(changed, desk.now())}`;
    },
  },
  start: {
    help: "Start (or continue) the task's agent",
    example: "RIKER-0012 --repo acme/app --branch pr:42",
    task: true,
    args: {
      note: { help: "a note for the agent" },
      repo: { help: "coding: the owner/repo to work in" },
      path: { help: "coding: where that repo is checked out" },
      clone: {
        help: "coding: yes = gh repo clone it into the first repo root",
        values: YES_NO,
      },
      rename: {
        help: "coding: the repo's real owner/repo, when its checkout's remote names another",
      },
      anyway: {
        help: "coding: yes = use the checkout though its remote names another repo",
        values: YES_NO,
      },
      branch: { help: "coding: the branch (new, existing, or pr:N)" },
      scratch: {
        help: "coding: yes = a scratch folder, no worktree",
        values: YES_NO,
      },
    },
    run(desk, task, args) {
      const { store } = desk;
      return start(store, desk, task!, args);
    },
  },
  stop: {
    help: "Stop the task's agent and save",
    example: "RIKER-0012",
    task: true,
    args: {},
    async run(desk, task) {
      await desk.run(desk.stopAgent(task!.id));
      return `stopped ${ref(task)}'s agent`;
    },
  },
  redraft: {
    help: "Ask the task's agent for a different draft",
    example: 'RIKER-0012 --instruction "shorter, and no apology"',
    task: true,
    args: { instruction: { help: "what to change", required: true } },
    run(desk, task, args) {
      desk.redraft(task!.id, args.instruction);
      return `asked for a redraft on ${ref(task)}`;
    },
  },
  dismiss: {
    help: "Drop the task's waiting draft unsent",
    example: "RIKER-0012",
    task: true,
    args: {},
    run(desk, task) {
      if (!desk.dismissDraft(task!.id)) {
        throw new MoveError(`${ref(task)} has no draft waiting`);
      }
      return `dismissed the draft on ${ref(task)}`;
    },
  },
  ignore: {
    help: "Ignore: not work. Dropped (done if its agent worked on it); its messages filed as FYI. reopen undoes it",
    example: 'RIKER-0012 --why "a bot\'s weekly digest"',
    task: true,
    args: { why: { help: "why to ignore it, said on the task" } },
    async run(desk, task, args) {
      await desk.run(desk.ignore(task!.id, args.why ?? ""));
      return `${ref(task)}: ignored`;
    },
  },
  reopen: {
    help: "Open a done or dropped task again; its agent does not start",
    example: "RIKER-0012",
    task: true,
    args: {},
    run(desk, task) {
      return desk.reopen(task!.id);
    },
  },
  noise: {
    help: "Teach triage a noise pattern: matching messages are filed as FYI with no model call",
    example: '"dependency bumps" --author dependabot --channel github',
    task: false,
    positional: "reason",
    args: {
      reason: {
        help: "why it is noise, as the owner reads it",
        required: true,
      },
      author: { help: "regex on the sender" },
      title: { help: "regex on the thread title" },
      body: { help: "regex on the message" },
      channel: { help: "only messages from here", values: ["github", "slack"] },
      github_reason: { help: "GitHub notification reasons, comma separated" },
    },
    run(desk, _task, args) {
      const rule = noiseRule(args);
      desk.addNoise(rule);
      const what = [
        rule.channel,
        rule.author && `from /${rule.author}/`,
        rule.title && `titled /${rule.title}/`,
        rule.body && `saying /${rule.body}/`,
        rule.githubReason && `GitHub ${rule.githubReason.join("/")}`,
      ]
        .filter(Boolean)
        .join(" ");
      return `triage files ${what} as FYI: ${rule.reason}`;
    },
  },
  priority: {
    help: "Set the task's priority",
    example: "RIKER-0012 --level urgent",
    task: true,
    args: {
      level: {
        help: "how much it matters",
        values: PRIORITIES,
        required: true,
      },
    },
    run(desk, task, args) {
      const level = PRIORITIES.find((p) => p === args.level);
      if (!level) {
        throw new MoveError(
          `level must be ${PRIORITIES.join(" | ")}: got ${args.level}`,
        );
      }
      desk.setPriority(task!.id, level);
      return `${ref(task)} is ${level}`;
    },
  },
  runtime: {
    help: "Run the task's chat turns on another runtime (claude, codex), or back on its role's default",
    example: "RIKER-0012 --to codex",
    task: true,
    args: {
      to: {
        help: "a runtime this Riker has, or default",
        required: true,
      },
    },
    run(desk, task, args) {
      const to = args.to.trim();
      if (inTmux(desk.store, task!)) {
        throw new MoveError(
          `${ref(task)} runs as interactive claude in tmux, not in chat turns`,
        );
      }
      if (to === "default") {
        desk.setRuntime(task!.id, null);
        return `${ref(task)} runs on its role's default (${desk.config().runtime.general})`;
      }
      const known = runtimesOf(desk.seams.brain);
      if (!known.includes(to)) {
        throw new MoveError(
          `no ${to} runtime here: ${[...known, "default"].join(" | ")}`,
        );
      }
      desk.setRuntime(task!.id, to);
      return `${ref(task)} runs on ${to} from its next turn`;
    },
  },
  tell: {
    help: "Type a line into the task's chat for its agent",
    example: 'RIKER-0012 --text "rebase on main first"',
    task: true,
    args: { text: { help: "the line", required: true } },
    async run(desk, task, args) {
      return (await desk.run(desk.say(task!.id, args.text)))
        ? `told ${ref(task)}'s agent`
        : `${ref(task)}'s agent is not running: it hears this when it starts`;
    },
  },
  new: {
    help: "Make a task. Say what is to be done in brief; it is the new task's agent's starting point",
    example:
      '"Fix the flaky login test" --kind coding --repo acme/app --brief "login.test.ts fails one run in ten; find why and fix it"',
    task: false,
    positional: "title",
    args: {
      title: { help: "a short title", required: true },
      kind: {
        help: "what kind of work it is",
        values: KINDS,
        default: Kind.general,
      },
      brief: {
        help: "what is to be done, with what the agent needs to know; not how it is delivered (push, PR, done), which is CODING.md's",
      },
      file: {
        help: "or read the brief from a file (- for stdin): Markdown, or text a shell would mangle",
        fileInto: "brief",
      },
      project: { help: "the project it belongs to" },
      repo: { help: "coding: owner/repo (default: the project's first repo)" },
      from: {
        help: "the task this comes out of (RIKER-0012); it hears back. An agent's defaults to its own",
      },
      remind: { help: "put it away until then: days from now (1 = tomorrow)" },
      step: {
        help: "the plan step it carries out, by its text: the step's indented body (or --brief) becomes the task's brief, a file the step's title links",
      },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const remind = args.remind?.trim() ? remindDays(args.remind) : null;
      const kind = args.kind ? kindNamed(args.kind) : Kind.general;
      const project = args.project ? projectNamed(store, args.project) : null;
      const step = args.step?.trim() || null;
      if (step) {
        stepToMake(store, project, step);
      }
      const repo = args.repo
        ? checkRepo(args.repo)
        : kind === Kind.coding && project
          ? (projectRepos(project)[0] ?? null)
          : null;
      const brief = briefText(args, "brief");
      const fromId = args.from
        ? parseTaskRef(args.from)
        : (agentTask(by) ?? askingManager(store, by)?.id ?? null);
      const from = fromId ? store.getTask(fromId) : null;
      if (args.from && !from) {
        throw new MoveError(`no task ${args.from}`);
      }
      const task = store.batch(() => {
        const made = desk.newTask(
          args.title.trim(),
          kind,
          step ? "" : (brief?.trim() ?? ""),
          {
            projectId: project?.id ?? null,
            repo,
            fromTaskId: from?.id ?? null,
          },
        );
        if (remind !== null) {
          desk.remind(made.id, remind, by);
        }
        store.addTurn({
          taskId: made.id,
          role: TurnRole.trigger,
          body: from ? `Made from ${ref(from)} by ${by}` : `Made by ${by}`,
        });
        if (from) {
          store.addTurn({
            taskId: from.id,
            role: TurnRole.trigger,
            body: `${by} made ${ref(made)} (${kind}${project ? ` in ${project.name}` : ""}): ${made.title}`,
          });
        }
        return made;
      });
      const linked = step
        ? desk.linkStep(task.id, step, by, brief ?? undefined)
        : null;
      return [
        `${ref(task)} made (${kind}${project ? ` in project ${project.name}` : ""}${repo ? `, repo ${repo}` : ""})${remind !== null ? `, put away until ${store.getTask(task.id)?.remind_at?.slice(0, 10)}` : ""}`,
        linked?.ok
          ? `its brief is the step's file ${linked.file}, linked from the step (plan version ${linked.version.n})`
          : linked
            ? `but not linked into its step: ${linked.why}`
            : "",
        // A plan-driven project's work is placed by its plan's steps.
        !step && project && hasPlan(store, project)
          ? `Link it into its step of ${project.name}'s plan with: step ${ref(task)} --step "<the step's text>"`
          : "",
        kind === Kind.coding ? `Start its agent with: start ${ref(task)}` : "",
      ]
        .filter(Boolean)
        .join(". ");
    },
  },
  retitle: {
    help: "Give the task a new title",
    example: 'RIKER-0012 --title "Poll issues every minute"',
    task: true,
    args: { title: { help: "the new title", required: true } },
    run(desk, task, args) {
      desk.retitle(task!.id, args.title);
      return `${ref(task)} is now: ${args.title.trim()}`;
    },
  },
  action: {
    help: "Run a task action (a skill on the task: summarize, guide, ...); its answer lands on the task. Without --name, lists the ones that apply",
    example: "RIKER-0012 summarize",
    task: true,
    positional: "name",
    args: { name: { help: "the action's name" } },
    async run(desk, task, args) {
      const { store } = desk;
      const offered = actionsFor(store, desk.config(), task!);
      const name = args.name?.trim();
      if (!name) {
        return offered.length
          ? `actions on ${ref(task)}: ${offered.map((a) => `${a.name} (${a.title})`).join("; ")}`
          : `no action applies to ${ref(task)}`;
      }
      if (actionNamed(desk.config(), name)?.via === ActionVia.pane) {
        throw new MoveError(`${name} needs the TUI: press . on ${ref(task)}`);
      }
      const started = await desk.run(desk.launchAction(task!.id, name));
      if (started.type === "failed") {
        throw new MoveError(started.error);
      }
      if (started.type === "needs") {
        throw new MoveError(
          `needs a path: ${started.need.repo} has no checkout to make its worktree from (move repo ${started.need.repo} --path <dir>, or --clone yes)`,
        );
      }
      if (started.type === "cancelled") {
        return started.text;
      }
      // Not awaited: moves run one at a time, and an action takes minutes.
      desk.spawn("action from a move", () =>
        started.done.then(
          (r) =>
            log.info("action from a move", { task: task!.id, name, ok: r.ok }),
          (err) =>
            log.error("action from a move threw", {
              task: task!.id,
              name,
              err,
            }),
        ),
      );
      return `started ${name} on ${ref(task)}: its answer lands in the task's chat when done (. on the task, Read, shows it over a live agent)`;
    },
  },
  review: {
    help: "Make a Code Review task for a pull request, from the task it came up on (the owner's own PR too: its notes go to the task that works on it)",
    example: "https://github.com/acme/app/pull/42 --from RIKER-0012",
    task: false,
    positional: "url",
    args: {
      url: { help: "the pull request's URL", required: true },
      from: { help: "the task it comes out of (RIKER-0012)" },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const fromId = args.from ? parseTaskRef(args.from) : null;
      if (args.from && !(fromId && store.getTask(fromId))) {
        throw new MoveError(`no task ${args.from}`);
      }
      const r = desk.reviewFromPr(args.url.trim(), fromId, by);
      if ("error" in r) {
        throw new MoveError(r.error);
      }
      return r.made
        ? `${ref(r.task)} made to review it${r.own ? " (your own PR: notes go to the task that works on it)" : ""}. Start its agent with: start ${ref(r.task)}`
        : `${ref(r.task)} already reviews it`;
    },
  },
  review_closed: {
    help: "A review task's agent hands Riker what `plannotator review --json` printed when the owner closed it: a Post to GitHub as Approve or Comment closes the task, as Request Changes leaves it waiting on the PR's author, anything else leaves it open",
    example: "RIKER-0012 --file review.json",
    task: true,
    args: {
      output: { help: "the --json record plannotator printed", required: true },
      file: { help: "a file holding it", fileInto: "output" },
    },
    async run(desk, task, args) {
      const said = await desk.run(
        desk.agentReviewClosed(task!.id, args.output),
      );
      if (said.failed) {
        throw new MoveError(said.text);
      }
      return said.text;
    },
  },
  brief: {
    help: "Rewrite the task's brief, before its agent starts (after, tell it). A plan step's brief is its file, rewritten at any time: its running agent hears",
    example: "RIKER-0012 --file brief.md",
    task: true,
    args: {
      text: {
        help: "the whole new brief; not how the work is delivered (push, PR, done), which is CODING.md's",
      },
      file: {
        help: "or read the brief from a file (- for stdin): Markdown, or text a shell would mangle",
        fileInto: "text",
      },
    },
    run(desk, task, args, by) {
      // Its own agent rewrites it on the owner's word in its chat; a chat
      // turn reads the brief afresh each time. A planned task's brief is
      // its step's file: anyone may rewrite it, its running agent hears,
      // and its own coding agent may too (the manager hears).
      const own = agentTask(by) === task!.id;
      const step = desk.stepBrief(task!.id);
      if (!step && own && task!.kind === Kind.coding) {
        throw new MoveError(
          `${ref(task)} is no plan step: only a step's brief is its agent's to rewrite. Say what changed in your done report`,
        );
      }
      if (!step && !own && !desk.briefEditable(task!.id)) {
        throw new MoveError(
          `${ref(task)}'s agent already started from its brief: tell it what changed instead`,
        );
      }
      const brief = briefText(args, "text");
      if (brief === null) {
        throw new MoveError("brief needs --text or --file");
      }
      desk.editBrief(task!.id, brief, { force: own, by, own });
      return step
        ? `${ref(task)}'s step brief rewritten (${step.file})`
        : `${ref(task)}'s brief rewritten`;
    },
  },
  kind: {
    help: "Change what kind of work the task is",
    example: "RIKER-0012 --kind coding",
    task: true,
    args: {
      kind: {
        help: "what kind of work it is now",
        values: KINDS,
        required: true,
      },
    },
    run(desk, task, args) {
      const kind = kindNamed(args.kind);
      desk.setKind(task!.id, kind);
      return `${ref(task)} is ${kind} work`;
    },
  },
  project: {
    help: "Move the task into a project (a running agent's window moves too)",
    example: "RIKER-0012 --project web",
    task: true,
    args: { project: { help: "the project's name", required: true } },
    async run(desk, task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      await desk.run(desk.moveTask(task!.id, project.id));
      return `${ref(task)} is in project ${project.name}`;
    },
  },
  wait_on: {
    help: "Mark the task waiting on someone (empty: no longer waiting)",
    example: 'RIKER-0012 --who "Sam, for the API key"',
    task: true,
    args: { who: { help: "who it waits on" } },
    run(desk, task, args) {
      // A task ref here meant block_on: taken as a person it would clear
      // the waiting line and block nothing.
      if (args.who?.trim() && parseTaskRef(args.who.trim())) {
        throw new MoveError(
          `${args.who.trim()} is a task: to wait for it, move block_on ${ref(task)} --on ${args.who.trim()}`,
        );
      }
      desk.waitOn(task!.id, args.who ?? "");
      return args.who?.trim()
        ? `${ref(task)} waits on ${args.who.trim()}`
        : `${ref(task)} waits on nobody`;
    },
  },
  block_on: {
    help: "Mark the task blocked by another task; it hears when that one is done",
    example: "RIKER-0012 --on RIKER-0011",
    task: true,
    args: {
      on: { help: "the task it waits for (RIKER-0000)", required: true },
    },
    run(desk, task, args, by) {
      const { store } = desk;
      try {
        return desk.blockOn(task!.id, taskArg(store, args.on), by);
      } catch (err) {
        if (err instanceof MoveError) {
          throw err;
        }
        throw new MoveError(err instanceof Error ? err.message : String(err));
      }
    },
  },
  unblock: {
    help: "No longer blocked by a task (no --on: by any)",
    example: "RIKER-0012 --on RIKER-0011",
    task: true,
    args: { on: { help: "the task it waited for (RIKER-0000)" } },
    run(desk, task, args) {
      const { store } = desk;
      return desk.unblock(
        task!.id,
        args.on?.trim() ? taskArg(store, args.on) : undefined,
      );
    },
  },
  win: {
    help: "Pin the task as one of today's Wins (at most 5); --off yes unpins it",
    example: "RIKER-0012",
    task: true,
    args: { off: { help: "yes: unpin it instead", values: YES_NO } },
    run(desk, task, args) {
      const said = desk.setWin(task!.id, args.off?.trim() !== "yes");
      if (!said.ok) {
        throw new MoveError(said.text);
      }
      return said.text;
    },
  },
  story: {
    help: "Turn the task's story (its state of play, kept from each finished session) on, off, or back to its project's default",
    example: "RIKER-0012 on",
    task: true,
    positional: "to",
    args: {
      to: {
        help: "on, off, or back to the default",
        values: SWITCHES,
        required: true,
      },
    },
    run(desk, task, args) {
      return desk.setStory(task!.id, switchValue(args.to));
    },
  },
  pin: {
    help: "Pin a line (a goal, a next step) to the task's story: every later version keeps it; --off yes takes it off",
    example: 'RIKER-0012 "Goal: the poller ships this week"',
    task: true,
    positional: "line",
    args: {
      line: { help: "the line, as it should read", required: true },
      off: { help: "yes: take that line off", values: YES_NO },
    },
    run(desk, task, args) {
      return desk.pinStory(task!.id, args.line, args.off?.trim() === "yes");
    },
  },
  story_undo: {
    help: "Make the story's version before the current one current again (a bad write-up); pins stay",
    example: "RIKER-0012",
    task: true,
    args: {},
    run(desk, task) {
      return desk.undoStory(task!.id);
    },
  },
  link: {
    help: "Attach a URL to the task: a doc or ticket it refs, a thread it follows (its replies come here), a PR it works on or reviews",
    example: "RIKER-0012 https://github.com/acme/app/pull/42 --as works_on",
    task: true,
    positional: "url",
    args: {
      url: {
        help: "the http(s) URL, or a file's absolute or ~/ path",
        required: true,
      },
      title: { help: "what it is, in a few words" },
      as: {
        help: "how the task has it: refs a doc or ticket, follows a thread, works_on or reviews a PR",
        values: LINK_KINDS,
        default: EdgeKind.refs,
      },
    },
    run(desk, task, args, by) {
      const { store } = desk;
      const url = checkUrl(args.url);
      const as = linkKind(args.as, url);
      const title = args.title?.trim() || null;
      const held = desk.link(task!.id, url, title, by, as);
      if (held) {
        const holder = held.heldBy;
        throw new MoveError(
          `${url} is held by ${ref(holder)} (${holder.title}): a pull request belongs to one open task. Unlink it from ${ref(holder)} or close that task first, or link it --as refs.`,
        );
      }
      const key = subjectKey(url);
      const holder =
        as === EdgeKind.refs && key ? store.holderOf(key, task!.id) : null;
      return [
        `linked ${title ? `${title} (${url})` : url} to ${ref(task)}`,
        as === EdgeKind.refs ? "" : ` as ${as}`,
        holder ? `; held by ${ref(holder)}` : "",
      ].join("");
    },
  },
  unlink: {
    help: "Take a URL off the task: a link, a thread it follows, a PR it works on or reviews",
    example: "RIKER-0012 https://github.com/acme/app/pull/42",
    task: true,
    positional: "url",
    args: { url: { help: "the URL, as it was attached", required: true } },
    run(desk, task, args) {
      const { store } = desk;
      const url = storedLink(args.url);
      if (!desk.unlink(task!.id, url)) {
        const links = [
          ...store.linksForTask(task!.id).map((l) => l.url),
          ...store.linkedThreads(task!.id),
        ];
        throw new MoveError(
          `${ref(task)} has no link ${url}${links.length ? `. Links: ${links.join(", ")}` : ""}`,
        );
      }
      return `unlinked ${url} from ${ref(task)}`;
    },
  },
  note: {
    help: "Leave a note on another task for its agent: what you learned that it needs. It never wakes or types into that agent; it reads the note when it starts, or in riker-tools feedback",
    example:
      'RIKER-0013 "the config loader caches now: call reload() after a write"',
    task: true,
    positional: "text",
    args: {
      text: { help: "the note", required: true },
      file: {
        help: "or read the note from a file (- for stdin)",
        fileInto: "text",
      },
    },
    run(desk, task, args, by) {
      if (task!.kind === Kind.system) {
        throw new MoveError(`${ref(task)} is Riker's own, not work`);
      }
      if (isClosed(task!)) {
        throw new MoveError(
          `${ref(task)} is ${task!.status}: no agent will read it`,
        );
      }
      const own = agentTask(by);
      if (own === task!.id) {
        throw new MoveError(
          `${ref(task)} is your own task: say it in your done report, or the handoff board (riker-tools note)`,
        );
      }
      const note = desk.leaveNote(task!.id, args.text.trim(), by, own);
      return `${noteRef(note.id)} left on ${ref(task)}: its agent reads it when it starts, or in riker-tools feedback`;
    },
  },
  unnote: {
    help: "Take a note off a task (an agent, only one it left)",
    example: "RIKER-0013 N12",
    task: true,
    positional: "note",
    args: { note: { help: "the note (N12)", required: true } },
    run(desk, task, args, by) {
      const { store } = desk;
      const id = parseNoteRef(args.note);
      const note = id ? store.getNote(id) : null;
      if (!note || note.for_task_id !== task!.id || note.removed_at) {
        const left = store.notesLeftFor(task!.id).map((n) => noteRef(n.id));
        throw new MoveError(
          `${ref(task)} has no note ${args.note}${left.length ? `. Notes: ${left.join(", ")}` : ""}`,
        );
      }
      if (agentTask(by) !== null && note.author !== by) {
        throw new MoveError(
          `${noteRef(note.id)} is ${note.author}'s: an agent takes off only the notes it left`,
        );
      }
      desk.takeNoteOff(task!.id, note.id);
      return `${noteRef(note.id)} taken off ${ref(task)}`;
    },
  },
  project_new: {
    help: "Make a project: a tmux session its coding tasks run in",
    example: "web --repo acme/app",
    task: false,
    positional: "name",
    args: {
      name: { help: "the project's name", required: true },
      repo: { help: "owner/repo its coding tasks work in" },
    },
    async run(desk, _task, args) {
      const { store } = desk;
      const taken = findProject(store, args.name);
      if (taken?.status === ProjectStatus.active) {
        throw new MoveError(`there is already a project ${taken.name}`);
      }
      const repo = args.repo ? checkRepo(args.repo) : null;
      const project = await desk.run(
        desk.createProject(args.name.trim(), repo),
      );
      return `made ${projectLine(store, project)}`;
    },
  },
  adopt: {
    help: "Make a claude started outside Riker (another tmux session, a terminal) a coding task in a project. Without --claude, lists them",
    example: "%12 --project web",
    task: false,
    positional: "claude",
    args: {
      claude: {
        help: "the stray: its id, tmux pane (%12), tmux session name or pid",
      },
      project: { help: "the project it joins", required: true },
    },
    async run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const strays = await desk.run(desk.strays());
      if (!args.claude?.trim()) {
        return strays.length
          ? `strays: ${strays.map((s) => `${strayRef(s)} (${strayLabel(s)})`).join("; ")}. Pass --claude <id>.`
          : "no stray claudes running";
      }
      let stray: Stray;
      try {
        stray = matchStray(strays, args.claude);
      } catch (err) {
        throw new MoveError(err instanceof Error ? err.message : String(err));
      }
      const task = await desk.run(desk.adoptStray(stray, project.id));
      return stray.pane
        ? `adopted ${strayLabel(stray)} as ${ref(task)} in ${project.name}; its window moved into the project's session`
        : `adopted ${strayLabel(stray)} as ${ref(task)} in ${project.name}; quit that claude, then start ${ref(task)} to continue it in tmux`;
    },
  },
  project_repo: {
    help: "Add a repo to a project (its coding tasks default to the first), or take one out",
    example: "web --repo acme/api",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      repo: { help: "owner/repo", required: true },
      remove: { help: "yes = take it out of the project", values: YES_NO },
    },
    async run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const repo = checkRepo(args.repo);
      if (args.remove === "yes") {
        desk.removeProjectRepo(project.id, repo);
      } else {
        store.addProjectRepo(project.id, repo);
      }
      const line = projectLine(store, store.getProject(project.id) ?? project);
      if (
        args.remove === "yes" ||
        !repos.checkMapped(store, desk.seams, desk.config(), repo)
      ) {
        return line;
      }
      const found = await repos.candidates(desk.seams, desk.config(), repo);
      return `${line}. ${repo} has no good checkout${found.length ? `; found at ${found.map((c) => repos.tildePath(c.path)).join(", ")} (map one with: repo ${repo} --path <it>)` : ` (map it with: repo ${repo} --path <checkout>, or --clone yes)`}`;
    },
  },
  repo: {
    help: "Where a repo is checked out: map a path, clone it, rename it, or forget it",
    example: "acme/app --path ~/src/app",
    task: false,
    positional: "repo",
    args: {
      repo: { help: "owner/repo", required: true },
      path: { help: "its checkout" },
      clone: {
        help: "yes = gh repo clone it (to --path, or the first repo root)",
        values: YES_NO,
      },
      rename: {
        help: "its new owner/repo, in config, projects and open tasks",
      },
      anyway: {
        help: "yes = use its checkout though the remote names another repo",
        values: YES_NO,
      },
      remove: {
        help: "yes = forget its path (the checkout stays on disk)",
        values: YES_NO,
      },
    },
    async run(desk, _task, args) {
      let repo = checkRepo(args.repo);
      try {
        if (args.remove === "yes") {
          desk.unmapRepo(repo);
          return `${repo}: path forgotten`;
        }
        if (args.rename) {
          repo = desk.renameRepo(repo, args.rename);
        }
        if (args.clone === "yes") {
          await desk.run(desk.cloneRepo(repo, args.path));
        } else if (args.path) {
          desk.mapRepo(repo, args.path);
        }
        const path = repos.repoPath(desk.config(), repo);
        if (args.anyway === "yes" && path) {
          desk.allowMismatch(repo, path);
        }
      } catch (err) {
        throw new MoveError(err instanceof Error ? err.message : String(err));
      }
      const state = (await desk.run(desk.repoReport())).repos.find(
        (r) => r.repo === repo,
      );
      return state ? repos.repoStateLine(state) : `${repo}: no path`;
    },
  },
  project_rename: {
    help: "Rename a project: its tmux session and journal folder follow; its agents keep running",
    example: "web --name website",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      name: { help: "its new name", required: true },
    },
    async run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      let renamed;
      try {
        renamed = await desk.run(desk.renameProject(project.id, args.name));
      } catch (err) {
        throw new MoveError(err instanceof Error ? err.message : String(err));
      }
      const { project: now, dir } = renamed;
      const said = [
        `${project.name} is now ${now.name} (tmux session ${now.tmux_session})`,
      ];
      if (dir?.move === "moved") {
        said.push(`journal folder moved to ${dir.to}, linked from ${dir.from}`);
      } else if (dir?.move === "taken") {
        said.push(`journal folder stays at ${dir.from}: ${dir.to} is taken`);
      }
      return said.join("; ");
    },
  },
  project_archive: {
    help: "Archive a project: its tmux session and every agent in it end",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      force: {
        help: "yes = even with open tasks (ask the owner first)",
        values: YES_NO,
      },
    },
    async run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const open = store
        .tasksForProject(project.id)
        .filter(
          (t) => t.status === TaskStatus.open || t.status === TaskStatus.later,
        );
      if (open.length && args.force !== "yes") {
        throw new MoveError(
          `${project.name} has ${open.length} open task${open.length === 1 ? "" : "s"} (${open.map((t) => ref(t)).join(", ")}); archiving ends their agents. Ask the owner, then pass --force yes.`,
        );
      }
      await desk.run(desk.archiveProject(project.id));
      return `archived ${project.name}`;
    },
  },
  project_standing: {
    help: "Write where a project stands: a few lines on where it is, what is next, what blocks it. Its journal, its row and every look at the project show it",
    example: 'web --text "The poller ships Friday; the API key is the blocker"',
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      text: { help: "the whole new standing", required: true },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      desk.setStanding(project.id, args.text, by);
      return `${project.name}'s standing written`;
    },
  },
  plan: {
    help: `Write a project's plan's Steps section: the checklist between ${STEPS_OPEN} and ${STEPS_CLOSE}, laid into the plan as it is now (the rest is prose an edit since never crosses). A made step's title links its brief ([Poll issues](steps/412.md)), other links are work outside Riker; a step not made yet has its description as an indented body. --whole writes the whole file instead. --base is the version you drafted from; a rewrite crossing an edit since goes to the owner to reconcile`,
    example: "web --file plan.md --base 3",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      file: {
        help: "read the plan from a file (- for stdin)",
        fileInto: "text",
      },
      text: {
        help: "or the whole plan inline (no Markdown headings: use --file)",
      },
      base: {
        help: "the plan version you drafted from (0 when it had none)",
        required: true,
      },
      whole: {
        help: "the text is the whole file, not the Steps section",
        flag: true,
      },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const base = Number(args.base);
      if (!Number.isInteger(base) || base < 0) {
        throw new MoveError(`--base is a version number: got ${args.base}`);
      }
      const plan = briefText(args, "text");
      if (plan === null) {
        throw new MoveError("plan needs --file or --text");
      }
      const wrote = desk.writePlan(project.id, plan, by, base, {
        steps: args.whole !== "true",
      });
      if (!wrote) {
        throw new MoveError(`${project.name} is gone`);
      }
      if (!wrote.ok && "why" in wrote) {
        throw new MoveError(wrote.why);
      }
      if (!wrote.ok) {
        return `the plan is at version ${wrote.version} now, not ${base}: your rewrite went to the owner on ${ref(wrote.task)} to reconcile. Read the plan again before another`;
      }
      return `${project.name}'s plan written (version ${wrote.version.n})`;
    },
  },
  step: {
    help: "Link a task into a step of its project's plan: the step's title links the task's brief file (steps/N.md), written once from the step's body, else from the task's summary. A step linking it as [work](task:N) is linked the same way",
    example: 'RIKER-0012 --step "Poll issues every minute"',
    task: true,
    args: {
      step: { help: "the step's text", required: true },
    },
    run(desk, task, args, by) {
      const linked = desk.linkStep(task!.id, args.step, by);
      if (!linked.ok) {
        throw new MoveError(linked.why);
      }
      const from = {
        brief: "the brief given",
        body: "the step's body",
        summary: "its summary",
        title: "its title",
        kept: "the file it had",
      }[linked.from];
      return `${ref(task)} linked into its step; its brief is ${linked.file}, from ${from} (plan version ${linked.version.n})`;
    },
  },
  plan_revert: {
    help: "Put an earlier version of a project's plan back, as a new version (the journal lists each version). Undo it by putting back the one before",
    example: "web --to 2",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      to: { help: "the version to put back", required: true },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const n = Number(args.to);
      if (!Number.isInteger(n) || n < 1) {
        throw new MoveError(`--to is a version number: got ${args.to}`);
      }
      const put = desk.revertPlan(project.id, n, by);
      if (!put) {
        throw new MoveError(`${project.name} is gone`);
      }
      if (!put.ok) {
        throw new MoveError(put.why);
      }
      return `${project.name}'s plan is version ${n}'s text again (version ${put.version.n})`;
    },
  },
  request_plan_changes: {
    help: "Ask your project's manager to change its plan: a step is wrong, missing, or should be split. It wakes the manager with your task's ref and your words; the manager may accept, adjust or decline it, and tells your task what it decided. It never changes the plan itself. Fails when the task's project has no plan or no manager",
    example:
      'RIKER-0012 "split Poll issues: the webhook half needs its own PR" --step "Poll issues"',
    task: true,
    positional: "change",
    args: {
      change: {
        help: "the change you ask for, and why",
        required: true,
      },
      file: {
        help: "or read the change from a file (- for stdin)",
        fileInto: "change",
      },
      step: {
        help: "the plan step it is about (its text, or how it begins); leave it out for a step the plan lacks",
      },
    },
    run(desk, task, args, by) {
      const asked = desk.requestPlanChange(
        task!.id,
        args.change,
        by,
        args.step,
      );
      if (!asked.ok) {
        throw new MoveError(asked.why);
      }
      return `asked ${asked.project.name}'s manager (${ref(asked.manager)}); the plan is unchanged until it decides. Its answer comes to ${ref(task)}'s chat`;
    },
  },
  manager: {
    help: "Make a task its project's manager: an overview or overseer task becomes the agent the owner talks to on the project's row, its chat kept. Not while its agent runs",
    example: "RIKER-0012",
    task: true,
    args: {},
    run(desk, task, _args, by) {
      const made = desk.promoteManager(task!.id, by);
      if (!made.ok) {
        throw new MoveError(made.why);
      }
      return `${ref(task)} is ${made.project.name}'s manager now: talk to it on the project's row`;
    },
  },
  journal: {
    help: "Turn a project's journal (a file of its finished sessions and task events) on, off, or back to config's default; --stories sets its tasks' story default instead",
    example: "web --to on",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      to: {
        help: "on, off, or back to the default",
        values: SWITCHES,
        required: true,
      },
      stories: {
        help: "yes: set the default for its tasks' stories, not its journal",
        values: YES_NO,
      },
    },
    run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const which = args.stories?.trim() === "yes" ? "story" : "journal";
      return desk.setProjectSwitch(project.id, which, switchValue(args.to));
    },
  },
  forward_reviews: {
    help: "Turn on or off, for a project, handing new reviews and comments on its tasks' PRs to their agents by itself (a stopped agent is resumed, which costs money), or go back to config's default. The owner's switch: only on their word",
    example: "web --to on",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      to: {
        help: "on, off, or back to the default",
        values: SWITCHES,
        required: true,
      },
    },
    run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      return desk.setProjectSwitch(
        project.id,
        "forward_reviews",
        switchValue(args.to),
      );
    },
  },
  auto: {
    help: "Turn a project's auto-start on or off: on, its plan starts its next ready step by itself once the one before it is done, stopping at steps marked hold. The owner's switch: only on their word",
    example: "web --to on",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      to: { help: "on or off", values: ["on", "off"], required: true },
    },
    run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const to = args.to.trim().toLowerCase();
      if (to !== "on" && to !== "off") {
        throw new MoveError(`auto takes on or off, not ${args.to}`);
      }
      return desk.setAutoStart(project.id, to === "on");
    },
  },
  sync_setup: {
    help: "Start the interview that sets up (or edits) how a project syncs to a tracker outside Riker; the binding it drafts waits for the owner's approval. The owner's move",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
    },
    run(desk, _task, args) {
      return desk.setupSync(projectNamed(desk.store, args.project).id);
    },
  },
  sync_describe: {
    help: "List the sync targets, or one target's places, fields and states (what a binding may name)",
    example: `--target github --where '{"repo":"acme/web"}'`,
    task: false,
    args: {
      target: { help: "the target's name; leave it out to list them" },
      where: { help: "JSON narrowing what is read (the repo, the board)" },
    },
    async run(desk, _task, args) {
      let where: Record<string, unknown> = {};
      if (args.where?.trim()) {
        try {
          where = JSON.parse(args.where) as Record<string, unknown>;
        } catch {
          throw new MoveError("--where must be a JSON object");
        }
      }
      return desk.run(desk.describeSync(args.target?.trim() || null, where));
    },
  },
  sync_propose: {
    help: "Hand in a drafted sync binding for a project (JSON: target, taskStates, projectStates, targetSettings). It waits on a System task until the owner approves it",
    example: "web --file sync.json",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      file: {
        help: "read the binding's JSON from a file (- for stdin)",
        fileInto: "text",
      },
      text: { help: "the binding's JSON inline" },
      item: { help: "an item the project already has in the target, to adopt" },
    },
    async run(desk, _task, args, by) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const own = agentTask(by);
      if (own !== null) {
        const mine = store.getTask(own);
        if (!mine || setupProject(store, mine) !== project.id) {
          throw new MoveError(
            `only ${project.name}'s sync setup may propose its binding`,
          );
        }
      }
      if (!args.text?.trim()) {
        throw new MoveError("sync_propose needs --file or --text");
      }
      return desk.run(
        desk.proposeSync(
          project.id,
          args.text,
          args.item ? checkUrl(args.item) : null,
          by,
        ),
      );
    },
  },
  sync_unbind: {
    help: "Stop a project's sync: nothing more is written, nothing in the target is deleted. The owner's move",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
    },
    run(desk, _task, args) {
      return desk.unbindSync(projectNamed(desk.store, args.project).id);
    },
  },
  sync_now: {
    help: "Sync now: one project, or every bound project",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name; leave it out for all" },
    },
    run(desk, _task, args) {
      return desk.syncNow(
        args.project?.trim()
          ? projectNamed(desk.store, args.project).id
          : undefined,
      );
    },
  },
  project_done: {
    help: "Mark a project done: only on the owner's word, never because its plan's steps are done",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
    },
    run(desk, _task, args) {
      return desk.setProjectDone(
        projectNamed(desk.store, args.project).id,
        true,
      );
    },
  },
  project_reopen: {
    help: "Open a project marked done again. The owner's move",
    example: "web",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
    },
    run(desk, _task, args) {
      return desk.setProjectDone(
        projectNamed(desk.store, args.project).id,
        false,
      );
    },
  },
  project_link: {
    help: "Attach a doc to a project (a Notion page, a spec); its tasks see it",
    example:
      'web --url https://www.notion.so/acme/Web-spec-123 --title "the spec"',
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      url: {
        help: "the http(s) URL, or a file's absolute or ~/ path",
        required: true,
      },
      title: { help: "what it is, in a few words" },
    },
    run(desk, _task, args, by) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const link = store.addProjectEdge(
        project.id,
        checkUrl(args.url),
        by,
        args.title?.trim() || null,
      );
      if (!link) {
        throw new MoveError(`${args.url} is not a link Riker can keep`);
      }
      return `linked ${link.title ? `${link.title} (${link.url})` : link.url} to ${project.name}`;
    },
  },
  project_unlink: {
    help: "Take a doc off a project",
    example: "web --url https://www.notion.so/acme/Web-spec-123",
    task: false,
    positional: "project",
    args: {
      project: { help: "the project's name", required: true },
      url: { help: "the URL, as it was attached", required: true },
    },
    run(desk, _task, args) {
      const { store } = desk;
      const project = projectNamed(store, args.project);
      const url = storedLink(args.url);
      if (!store.removeProjectEdge(project.id, url)) {
        const links = store.linksForProject(project.id).map((l) => l.url);
        throw new MoveError(
          `${project.name} has no link ${url}${links.length ? `. Links: ${links.join(", ")}` : ""}`,
        );
      }
      return `unlinked ${url} from ${project.name}`;
    },
  },
  onboard: {
    help: "Start the onboarding interview: a claude session on a System task asks about the owner and drafts PERSONA, JOB and STYLE there",
    example: "",
    task: false,
    args: {},
    run(desk) {
      return desk.onboard();
    },
  },
  propose_doc: {
    help: "Propose a whole new text for one of the owner's docs (PERSONA, JOB, STYLE). It waits on a System task until the owner accepts",
    example:
      '--doc STYLE --file style.md --reason "the owner asked for shorter answers"',
    task: false,
    args: {
      doc: {
        help: "which doc",
        values: ["PERSONA", "JOB", "STYLE"],
        required: true,
      },
      file: {
        help: "read the whole doc from a file (- for stdin)",
        fileInto: "text",
      },
      text: { help: "the whole doc inline (no Markdown headings: use --file)" },
      reason: { help: "one line: why" },
    },
    run(desk, _task, args) {
      const { store } = desk;
      const doc = docNamed(args.doc);
      if (
        doc !== DocName.persona &&
        doc !== DocName.job &&
        doc !== DocName.style
      ) {
        throw new MoveError(
          `doc must be PERSONA | JOB | STYLE: got ${args.doc}`,
        );
      }
      const text = args.text;
      if (!text?.trim()) {
        throw new MoveError("propose_doc needs --file or --text");
      }
      const p = propose(store, {
        doc,
        source: ProposalSource.onboard,
        proposed: text.trimEnd() + "\n",
        reason: args.reason ?? "",
      });
      return `${doc} proposed on ${taskRef(p.task_id)}: the owner reviews it there`;
    },
  },
  remember: {
    help: "Write a line the owner said into LEARNED.md",
    example: '--line "Never push to main"',
    task: false,
    args: { line: { help: "the line", required: true } },
    run(desk, _task, args) {
      desk.remember(args.line);
      return "written to LEARNED.md";
    },
  },
};

// What a task's own agent may ask for: new tasks and projects, small edits
// (and links, follow-ups) to its own task and to tasks it made (new --from
// its task), docs on a project, notes on any task for its agent, and a
// change to its project's plan, asked of the manager, who decides.
// Starting, stopping and closing work, schedules, archiving a project and
// writing its plan stay the owner's, the Assistant's and its manager's.
export const AGENT_MOVES: ReadonlySet<string> = new Set([
  "new",
  "project_new",
  "retitle",
  "project",
  "wait_on",
  "block_on",
  "unblock",
  "priority",
  "remind",
  "followup",
  "retime",
  "snooze",
  "unschedule",
  "link",
  "unlink",
  "project_link",
  "note",
  "unnote",
  "review_closed",
  "request_plan_changes",
]);

// Moves an agent may make only on its own task: a chat agent rewriting its
// brief when the owner asks in that task's chat, a coding agent its plan
// step's brief. Marking work done is always the
// owner's: there may be more to do when the agent thinks it is finished.
export const OWN_TASK_MOVES: ReadonlySet<string> = new Set(["brief"]);

// Moves an agent may make on any task, not only its own and the ones it
// made: they leave something for that task's agent and change nothing else.
const ANY_TASK_MOVES: ReadonlySet<string> = new Set(["note", "unnote"]);

// A project's manager asks as `manager RIKER-0301` (RIKER_ASKED_BY): its
// project's tasks are its to run, Riker's own settings and other projects
// stay the owner's and the Assistant's. A turn nothing the owner said
// started (a wake) asks as `manager RIKER-0301 woken`, which may not start
// an agent: only the owner's yes does.
const WOKEN = " woken";

export const agentAsker = (taskId: number): string =>
  `agent ${taskRef(taskId)}`;

export const managerAsker = (manager: TaskRow, woken = false): string =>
  `manager ${taskRef(manager.id)}${woken ? WOKEN : ""}`;

export const managerWoken = (by: string): boolean =>
  by.startsWith("manager ") && by.endsWith(WOKEN);

export function askingManager(store: Store, by: string): TaskRow | null {
  if (!by.startsWith("manager ")) {
    return null;
  }
  const [named = ""] = by.slice("manager ".length).split(" ");
  const id = parseTaskRef(named);
  const task = id ? store.getTask(id) : null;
  return task?.kind === Kind.manager && task.project_id !== null ? task : null;
}

// Moves that run an agent the owner did not ask for.
const STARTS: ReadonlySet<string> = new Set(["start"]);

export const MANAGER_DENIED: ReadonlySet<string> = new Set([
  "noise",
  "repo",
  "onboard",
  "propose_doc",
  "remember",
  "project_new",
  "adopt",
  "project_archive",
  "manager",
  // A manager must not turn on its own autonomy.
  "auto",
  // Sync sends outside Riker: set up, stopped and marked by the owner.
  "sync_setup",
  "sync_propose",
  "sync_unbind",
  "sync_now",
  "project_done",
  "project_reopen",
  "forward_reviews",
  // A task's request to the manager; the manager writes the plan itself.
  "request_plan_changes",
]);

// Why a manager may not make this move, or null. A move that names a
// project gets the manager's own when it names none.
function managerRefuses(
  store: Store,
  manager: TaskRow,
  woken: boolean,
  verb: string,
  spec: MoveSpec,
  task: TaskRow | null,
  args: Record<string, string>,
): string | null {
  const project = store.getProject(manager.project_id ?? 0);
  if (!project) {
    return "this manager's project is gone";
  }
  if (verb === "request_plan_changes") {
    return "you write the plan yourself: move plan";
  }
  if (MANAGER_DENIED.has(verb)) {
    return `${verb} is the owner's move: ask them to make it in Home`;
  }
  if (woken && STARTS.has(verb)) {
    return "ask the owner first: name the step that is ready and wait for their yes";
  }
  const outside = (t: TaskRow) =>
    t.project_id !== project.id && t.from_task_id !== manager.id;
  if (task?.id === manager.id) {
    return "that is you, the manager, not a task";
  }
  if (task && outside(task)) {
    return `${ref(task)} is not in ${project.name}: a manager changes only its project's tasks`;
  }
  // schedule names its task with --task.
  if (!spec.task && args.task?.trim()) {
    const id = parseTaskRef(args.task);
    const named = id ? store.getTask(id) : null;
    if (named && outside(named)) {
      return `${ref(named)} is not in ${project.name}: a manager changes only its project's tasks`;
    }
  }
  // Moving a task out of the project is its to do; any other project named
  // must be its own.
  if ("project" in spec.args && verb !== "project") {
    if (!args.project?.trim()) {
      args.project = project.name;
    } else if (findProject(store, args.project)?.id !== project.id) {
      return `a manager works only in ${project.name}`;
    }
  }
  return null;
}

// What the onboarding interview's agent (on a System task) may ask for.
const INTERVIEW_MOVES: ReadonlySet<string> = new Set([
  "propose_doc",
  "sync_describe",
  "sync_propose",
]);

function agentTask(by: string): number | null {
  return by.startsWith("agent ") ? parseTaskRef(by.slice(6)) : null;
}

export interface MoveOutcome {
  ok: boolean;
  result: string;
}

export async function runMove(
  store: Store,
  desk: Desk,
  verb: string,
  args: Record<string, string>,
  by = "you",
): Promise<MoveOutcome> {
  const spec = MOVES[verb];
  if (!spec) {
    return {
      ok: false,
      result: `no move ${verb}: moves are ${Object.keys(MOVES).join(", ")}`,
    };
  }
  const bad = badValue(spec, args);
  if (bad) {
    return { ok: false, result: bad };
  }
  let task: TaskRow | null = null;
  if (spec.task) {
    const id = args.task ? parseTaskRef(args.task) : null;
    task = id ? store.getTask(id) : null;
    if (!task) {
      return {
        ok: false,
        result: args.task
          ? `no task ${args.task}`
          : `${verb} needs --task RIKER-0000`,
      };
    }
    if (task.kind === Kind.home) {
      return { ok: false, result: `${args.task} is Home, not a task` };
    }
    // A manager is talked to, or stopped mid-turn; it is not work to move.
    if (task.kind === Kind.manager && verb !== "tell" && verb !== "stop") {
      return {
        ok: false,
        result: `${args.task} is ${store.getProject(task.project_id ?? 0)?.name ?? "a project"}'s manager, not a task: tell it, or stop it`,
      };
    }
  }
  const manager = askingManager(store, by);
  if (manager) {
    const refused = managerRefuses(
      store,
      manager,
      managerWoken(by),
      verb,
      spec,
      task,
      args,
    );
    if (refused) {
      return { ok: false, result: refused };
    }
  }
  const own = agentTask(by);
  if (own !== null) {
    const mine = store.getTask(own);
    const allowed = mine?.kind === Kind.system ? INTERVIEW_MOVES : AGENT_MOVES;
    // A coding agent's own brief is its plan step's file (the brief move
    // refuses it on a task that is no step).
    const ownOnly = OWN_TASK_MOVES.has(verb) && mine?.kind !== Kind.system;
    if (ownOnly && task && task.id !== own) {
      return {
        ok: false,
        result: `${verb} is the owner's move on any task but your own (${taskRef(own)})`,
      };
    }
    if (!ownOnly && !allowed.has(verb)) {
      return {
        ok: false,
        result: `${verb} is the owner's move: say what you need under Next steps`,
      };
    }
    if (
      task &&
      task.id !== own &&
      task.from_task_id !== own &&
      !ANY_TASK_MOVES.has(verb)
    ) {
      return {
        ok: false,
        result: `an agent changes only its own task (${taskRef(own)}), or one it made`,
      };
    }
  }
  // The caller reads --file (readMoveFiles); a path that reaches the engine
  // is refused, so no move can make Riker open a file on disk.
  const path = Object.entries(spec.args).find(
    ([name, arg]) => arg.fileInto && args[name]?.trim(),
  );
  if (path) {
    return {
      ok: false,
      result: `${verb} takes the text in --${path[1].fileInto}, not a path: riker-tools reads --${path[0]} for you`,
    };
  }
  const missing = Object.entries(spec.args)
    .filter(([name, arg]) => arg.required && !args[name]?.trim())
    .map(([name]) => `--${name}`);
  if (missing.length) {
    return { ok: false, result: `${verb} needs ${missing.join(", ")}` };
  }
  // A plugin may hold it for the owner's own yes (from Slack, work is
  // started or ended only on a yes there).
  const held = desk.guardMove(verb, args, by);
  if (held !== null) {
    return { ok: true, result: held };
  }
  try {
    // Every move is kept for ctrl+z: one the desk did not record (a tell, a
    // plan, a repo) is kept as one it cannot undo.
    const { value, recorded } = await desk.undos.asMove(by, async () =>
      spec.run(desk, task, args, by),
    );
    if (!recorded) {
      desk.undos.cannot(
        `${verb}${task ? ` ${ref(task)}` : ""}`,
        "it is not a move ctrl+z takes back",
        by,
      );
    }
    return { ok: true, result: value };
  } catch (err) {
    if (err instanceof MoveError) {
      return { ok: false, result: err.message };
    }
    log.error("move failed", { verb, err });
    return {
      ok: false,
      result: `${verb} failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// A move older than this was asked of a Riker that wasn't running: it fails
// rather than surprising the owner when Riker next starts.
export const MOVE_STALE_MS = 60_000;

export async function drainMoves(
  store: Store,
  desk: Desk,
  at = Date.now(),
): Promise<number> {
  let ran = 0;
  for (const move of store.pendingMoves()) {
    if (at - Date.parse(move.created_at) > MOVE_STALE_MS) {
      store.abandonMove(move.id, "expired: riker was not running to make it");
      continue;
    }
    if (!store.claimMove(move.id)) {
      continue;
    }
    await runClaimed(store, desk, move);
    ran++;
  }
  return ran;
}

async function runClaimed(
  store: Store,
  desk: Desk,
  move: MoveRow,
): Promise<MoveOutcome> {
  const args = JSON.parse(move.args) as Record<string, string>;
  const outcome = await runMove(store, desk, move.verb, args, move.asked_by);
  log.info("move", {
    id: move.id,
    verb: move.verb,
    by: move.asked_by,
    ok: outcome.ok,
  });
  store.finishMove(move.id, outcome.ok, outcome.result);
  return outcome;
}

// A move asked for in the engine's own process (an agent's tool call): made
// now, and kept in the moves table like one riker-tools asks for. Claimed in
// the write that adds it, so the drain never takes it too.
export function makeMove(
  store: Store,
  desk: Desk,
  verb: string,
  args: Record<string, string>,
  by: string,
): Promise<MoveOutcome> {
  const move = store.batch(() => {
    const row = store.enqueueMove(verb, args, by);
    store.claimMove(row.id);
    return row;
  });
  return runClaimed(store, desk, move);
}

export interface WaitOptions {
  // How long a pending move may sit before giving up on Riker.
  pickupMs?: number;
  // How long a claimed move may run (a coding start makes a worktree).
  runMs?: number;
  pollMs?: number;
  timers?: Timers;
}

export async function waitForMove(
  store: Store,
  id: number,
  opts: WaitOptions = {},
): Promise<MoveRow> {
  const pickupMs = opts.pickupMs ?? 15_000;
  const runMs = opts.runMs ?? 180_000;
  const pollMs = opts.pollMs ?? 100;
  const timers = opts.timers ?? plainRunner();
  const start = timers.now();
  for (;;) {
    const move = store.getMove(id);
    if (!move) {
      throw new Error(`move ${id} is gone`);
    }
    if (move.status === MoveStatus.done || move.status === MoveStatus.failed) {
      return move;
    }
    const waited = timers.now() - start;
    // Losing the race to abandon means the engine claimed it just now: keep
    // waiting, and sleep like any other poll rather than spin.
    if (move.status === MoveStatus.pending && waited > pickupMs) {
      if (
        store.abandonMove(id, "riker did not pick it up: is riker running?")
      ) {
        return store.getMove(id)!;
      }
    }
    if (waited > pickupMs + runMs) {
      return {
        ...move,
        status: MoveStatus.failed,
        result: "still running: check riker",
      };
    }
    await sleep(timers, pollMs);
  }
}
