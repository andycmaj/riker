#!/usr/bin/env bun
// What a coding agent (and the Claude Code hooks it fires) calls back into Riker
// with. Plain TypeScript: runs under bare `bun`, no Solid preload, so a hook
// costs a process start and one SQLite write.

import { readFileSync } from "node:fs";
import { defineCommand, runMain, type ArgsDef } from "citty";
import { envVar } from "@riker/core/brand";
import { adoptHook, paneEnv } from "@riker/core/adopt";
import {
  formatFeedback,
  formatReviews,
  linkPr,
  markFeedbackRead,
  markReviewsRead,
  unreadFeedback,
  unreadReviews,
} from "@riker/core/feedback";
import {
  filedThisSession,
  redact,
  repeated,
  toLines,
} from "@riker/core/digests";
import {
  entryText,
  liveVectors,
  relatedKnowledge,
  SAME_MIN,
  SEARCH_NEW_VECTORS,
  searchKnowledge,
  similarKnowledge,
} from "@riker/core/knowledge-search";
import {
  handleDone,
  handleHook,
  type HookEnv,
  type HookPayload,
} from "@riker/core/hooks";
import { loadConfig } from "@riker/core/config";
import { Drafts } from "@riker/core/outbound";
import { rikerPlugins } from "@riker/tui/plugins";
import { configureLog, errorMessage, logger } from "@riker/core/log";
import { GithubClient, whyNotGettable } from "@riker/github/client";
import {
  findProject,
  findTasks,
  projectDetail,
  projectLine,
  relatedText,
  statusLine,
  subjectsBlock,
  taskDetail,
  taskLine,
} from "@riker/core/lookup";
import { extraPositionals, MOVES, waitForMove } from "@riker/core/moves";
import { peopleText, personText } from "@riker/core/people";
import {
  formatNotes,
  markNotesSeen,
  unreadNotes,
} from "@riker/core/task-notes";
import { socketFromEnv, timedMux, TmuxMux } from "@riker/core/mux";
import { liveSeams, type Seams } from "@riker/core/seams";
import { runInPane } from "@riker/core/pane";
import {
  flushPerf,
  perfReport,
  perfText,
  startPerf,
  timing,
} from "@riker/core/perf";
import * as projects from "@riker/core/projects";
import { repoReport, reportText } from "@riker/core/repos";
import { reportLines, spendReport } from "@riker/core/spend";
import { openDb } from "@riker/core/db";
import { makeStore, taskRef, parseTaskRef } from "@riker/core/store";
import { lastingEntry, setToolsCliPath, toolsCommand } from "@riker/core/self";
import { MoveStatus, NoteLabel, type KnowledgeRow } from "@riker/core/types";
import { defaultHome, homeUnmoved, legacyHome } from "@riker/core/paths";
import { fileURLToPath } from "node:url";

// Run on its own (hooks, agents), riker-tools is its own entry.
const TOOLS = lastingEntry(fileURLToPath(import.meta.url));
setToolsCliPath(TOOLS);

// Before riker first starts after the rename, ~/.aug is still aug's: writing
// would make an empty ~/.riker that the move then refuses to overwrite.
if (homeUnmoved()) {
  console.error(
    `riker-tools: ${legacyHome()} has not moved to ${defaultHome()} yet; start riker once to move it`,
  );
  process.exit(1);
}

// One store for the process, over riker.db under the home checked above.
const store = makeStore(openDb());

// A hook is one short process: config.json is read when a line is logged,
// not on every start.
configureLog(() => loadConfig().log);

// A hook's whole life, process start included, is what it costs the agent
// that waits on it: riker-tools.<command> (and the verb, for a move).
startPerf({ proc: "riker-tools" });
process.on("exit", () => {
  const [cmd, sub] = process.argv.slice(2);
  if (!cmd || cmd.startsWith("-")) {
    return;
  }
  const op =
    cmd === "move" && sub && !sub.startsWith("-") ? `${cmd}.${sub}` : cmd;
  timing(`riker-tools.${op}`, performance.now());
  flushPerf();
});

// The real seams, made on first use: most commands never touch tmux.
// Inside a pane, tmux is the server the pane lives on; without $TMUX, the
// one config names.
let made: Seams | null = null;
function seams(): Seams {
  made ??= liveSeams({
    mux: timedMux(new TmuxMux(socketFromEnv() ?? loadConfig().tmuxSocket)),
  });
  return made;
}

// A riker-launched agent has its ids in env; a claude you started by hand in
// a project window is found through the window's tag.
async function env(): Promise<HookEnv> {
  const taskId = Number(envVar("TASK_ID"));
  const sessionId = envVar("SESSION_ID") ?? "";
  if (taskId && sessionId) {
    return { taskId, sessionId };
  }
  const pane = process.env.TMUX_PANE;
  if (pane) {
    const found = await paneEnv(store, seams(), pane);
    if (found) {
      return found;
    }
  }
  console.error(
    "riker-tools: run this from a riker agent session (RIKER_TASK_ID is not set)",
  );
  process.exit(2);
}

// A hook must never break the agent's session: when tmux cannot say, the
// end stands.
async function endedElsewhere(sessionId: string): Promise<boolean> {
  const pane = process.env.TMUX_PANE;
  if (!pane) {
    return false;
  }
  try {
    return await projects.endedElsewhere(store, seams(), sessionId, pane);
  } catch {
    return false;
  }
}

async function readPayload(): Promise<HookPayload> {
  try {
    const text = await Bun.stdin.text();
    return text.trim() ? (JSON.parse(text) as HookPayload) : {};
  } catch {
    return {};
  }
}

function author(): string {
  const asked = envVar("ASKED_BY");
  if (asked) {
    return asked;
  }
  const id = Number(envVar("TASK_ID"));
  return id ? `agent ${taskRef(id)}` : "you";
}

const hook = defineCommand({
  meta: { name: "hook", description: "Claude Code hook entry (internal)" },
  args: { event: { type: "positional", required: true } },
  async run({ args }) {
    const payload = await readPayload();
    const taskId = Number(envVar("TASK_ID"));
    const sessionId = envVar("SESSION_ID");
    // A hook must never break the agent's session: no task, nothing to do.
    if (!taskId || !sessionId) {
      return;
    }
    logger("hook").trace(String(args.event), {
      task: taskId,
      session: sessionId,
    });
    if (args.event === "end" && (await endedElsewhere(sessionId))) {
      logger("hook").debug("end from a window the session left", {
        task: taskId,
        session: sessionId,
      });
      return;
    }
    handleHook(store, String(args.event), payload, { taskId, sessionId });
  },
});

const adopt = defineCommand({
  meta: {
    name: "adopt-hook",
    description: "Claude Code hook for a claude started by hand (internal)",
  },
  args: { event: { type: "positional", required: true } },
  async run({ args }) {
    const payload = await readPayload();
    const pane = process.env.TMUX_PANE;
    if (!pane || envVar("TASK_ID")) {
      return;
    }
    try {
      await adoptHook(store, seams(), String(args.event), payload, pane);
    } catch (err) {
      // A hook must never break the session it rides on.
      logger("hook").warn("adopt failed", { event: String(args.event), err });
    }
  },
});

const done = defineCommand({
  meta: {
    name: "done",
    description: "Tell riker this task's work is finished",
  },
  args: {
    summary: {
      type: "string",
      required: true,
      description: "one line: what you did",
    },
    reply: {
      type: "string",
      description: "words to the person who asked (the owner sends it)",
    },
    close: {
      type: "string",
      description:
        "issue | merge | approve: the close-out riding with the reply",
    },
    // The session's digest (the project journal, the task's story). Each
    // may be given more than once, one item each.
    goal: {
      type: "string",
      description: "a goal of the task, as it stands now",
    },
    did: {
      type: "string",
      description: "what changed, result first (default: --summary)",
    },
    decision: { type: "string", description: "a choice made, and why" },
    learned: {
      type: "string",
      description:
        "a surprise, gotcha, TIL or thing to do differently; 'knowledge:<topic>: ...' files it in Knowledge (one this session already added is not filed again)",
    },
    next: { type: "string", description: "a next step" },
    blocked: { type: "string", description: "what waits on whom" },
    question: { type: "string", description: "an open question for the owner" },
    outcome: {
      type: "string",
      description: "ready | blocked | waiting | stopped (default ready)",
    },
  },
  async run({ args, rawArgs }) {
    const close =
      args.close === "issue" ||
      args.close === "merge" ||
      args.close === "approve"
        ? args.close
        : undefined;
    const many = (name: string) => repeated(rawArgs, name);
    const hookEnv = await env();
    const task = store.getTask(hookEnv.taskId);
    // Worked out before done's write, which cannot wait on the model.
    const filed = task
      ? await filedThisSession(
          store,
          seams(),
          task,
          store.getSession(hookEnv.sessionId),
          toLines(many("learned")).map(redact),
        ).catch(() => ({}))
      : {};
    console.log(
      handleDone(
        store,
        hookEnv,
        {
          summary: args.summary,
          reply: args.reply,
          close,
          digest: {
            goal: many("goal"),
            did: many("did"),
            decision: many("decision"),
            learned: many("learned"),
            next: many("next"),
            blocked: many("blocked"),
            question: many("question"),
            outcome:
              typeof args.outcome === "string" ? args.outcome : undefined,
            filed,
          },
        },
        Drafts.of(rikerPlugins()),
        loadConfig(),
      ),
    );
  },
});

const pr = defineCommand({
  meta: {
    name: "pr",
    description: "Link a pull request to this task, so its reviews land here",
  },
  args: { url: { type: "positional", required: true } },
  async run({ args }) {
    const { taskId } = await env();
    const linked = linkPr(store, taskId, String(args.url));
    if (!linked) {
      console.error(`not a GitHub pull request URL: ${args.url}`);
      process.exit(2);
    }
    if ("heldBy" in linked) {
      const holder = linked.heldBy;
      console.error(
        `${args.url} is held by ${taskRef(holder.id)} (${holder.title}); a PR belongs to one open task. Ask the owner to move it, or close ${taskRef(holder.id)} first.`,
      );
      process.exit(3);
    }
    console.log(`linked ${linked.key} to ${taskRef(taskId)}`);
  },
});

// Notes other agents left on this task since its agent last looked.
function printNotesLeft(taskId: number): void {
  const notes = unreadNotes(store, taskId);
  if (notes.length) {
    console.log(`\n${formatNotes(notes)}`);
    markNotesSeen(store, taskId, notes);
  }
}

const feedback = defineCommand({
  meta: {
    name: "feedback",
    description:
      "Reviews, comments and CI on this task's threads since you last looked",
  },
  async run() {
    const { taskId } = await env();
    const messages = unreadFeedback(store, taskId);
    const reviews = unreadReviews(store, taskId);
    console.log(
      reviews.length > 0 && messages.length === 0
        ? formatReviews(reviews)
        : [
            reviews.length ? formatReviews(reviews) : "",
            formatFeedback(messages),
          ]
            .filter(Boolean)
            .join("\n\n"),
    );
    markFeedbackRead(store, taskId, messages);
    markReviewsRead(store, taskId, reviews);
    printNotesLeft(taskId);
  },
});

const labels = Object.values(NoteLabel) as string[];

// A file's text, or stdin's for -.
async function readText(file: string, command: string): Promise<string> {
  try {
    return file === "-" ? await Bun.stdin.text() : readFileSync(file, "utf8");
  } catch (err) {
    console.error(
      `riker-tools ${command}: cannot read ${file}: ${errorMessage(err)}`,
    );
    process.exit(1);
  }
}

const note = defineCommand({
  meta: {
    name: "note",
    description: "Leave a live handoff note for other agents",
  },
  args: {
    body: {
      type: "positional",
      required: false,
      description: "the note (or --file)",
    },
    label: { type: "string", default: "note", description: labels.join(" | ") },
    file: {
      type: "string",
      description:
        "read the note from a file (- for stdin): long text, or quotes and $ a shell would mangle",
    },
  },
  async run({ args }) {
    const label = (
      labels.includes(args.label) ? args.label : "note"
    ) as NoteLabel;
    const body = args.file
      ? await readText(args.file, "note")
      : String(args.body ?? "");
    if (!body.trim()) {
      console.error("riker-tools note: say what, or --file <path>");
      process.exit(1);
    }
    const taskId = Number(envVar("TASK_ID")) || null;
    store.addNote(author(), label, body.trim(), taskId);
    console.log("posted");
  },
});

const notes = defineCommand({
  meta: { name: "notes", description: "Read the live handoff board" },
  run() {
    const reader = author();
    for (const n of store.listNotes(30).reverse()) {
      console.log(
        `${n.created_at.slice(0, 16)} ${n.author} [${n.label}] ${n.body}`,
      );
    }
    store.markNotesRead(reader);
    const taskId = Number(envVar("TASK_ID")) || null;
    if (taskId) {
      printNotesLeft(taskId);
    }
  },
});

function knowledgeLine(e: KnowledgeRow, similarity?: number | null): string {
  const close =
    similarity === undefined || similarity === null
      ? ""
      : ` (${similarity.toFixed(2)})`;
  return `#${e.id} [${e.topic}] ${e.title}${close}`;
}

const knowledgeAdd = defineCommand({
  meta: { name: "add", description: "Add a durable discovery to Knowledge" },
  args: {
    body: { type: "positional", required: true },
    topic: { type: "string", required: true },
    title: { type: "string", required: true },
    supersedes: {
      type: "string",
      description:
        "the entry this one corrects or replaces (the owner retires it)",
    },
    new: {
      type: "boolean",
      description: "add it even though a close entry is there",
    },
  },
  async run({ args }) {
    const body = String(args.body);
    const replaces = args.supersedes
      ? Number(String(args.supersedes).replace(/^#/, ""))
      : null;
    if (replaces !== null && !store.getKnowledge(replaces)) {
      console.error(`no Knowledge #${args.supersedes}`);
      process.exit(2);
    }
    const close = await similarKnowledge(
      store,
      seams(),
      entryText({ topic: args.topic, title: args.title, body }),
      { exclude: replaces === null ? [] : [replaces] },
    ).catch(() => []);
    const same = close.filter((m) => m.similarity >= SAME_MIN);
    if (same.length && replaces === null && !args.new) {
      console.log("Knowledge already says this; nothing added:");
      for (const m of same) {
        console.log(`  ${knowledgeLine(m.entry, m.similarity)}`);
      }
      console.log(
        "If yours corrects or replaces one, add it again with --supersedes <id>; if it is a different fact, with --new.",
      );
      return;
    }
    const row = store.addKnowledge(
      args.topic,
      args.title,
      body,
      author(),
      replaces,
    );
    console.log(
      `knowledge #${row.id} under ${row.topic}${replaces === null ? "" : ` (replaces #${replaces}; the owner retires it)`}`,
    );
    if (close.length) {
      console.log("Close to:");
      for (const m of close) {
        console.log(`  ${knowledgeLine(m.entry, m.similarity)}`);
      }
    }
  },
});

const knowledgeSearch = defineCommand({
  meta: {
    name: "search",
    description: "Search Knowledge, by words and by meaning",
  },
  args: { query: { type: "positional", required: true } },
  async run({ args }) {
    const { hits, semantic } = await searchKnowledge(
      store,
      seams(),
      String(args.query),
      {
        maxNew: SEARCH_NEW_VECTORS,
      },
    );
    for (const h of hits) {
      console.log(
        `${knowledgeLine(h.entry, h.similarity)}\n  ${h.entry.body.replace(/\n/g, "\n  ")}`,
      );
    }
    if (hits.length === 0) {
      console.log("nothing in Knowledge matches");
    }
    if (!semantic) {
      console.log(
        `(keywords only: the local model is not fetched yet; ${toolsCommand("knowledge", "index")} gets it)`,
      );
    }
  },
});

const knowledgeRelated = defineCommand({
  meta: {
    name: "related",
    description: "Entries about what one entry is about",
  },
  args: { id: { type: "positional", required: true } },
  async run({ args }) {
    const id = Number(String(args.id).replace(/^#/, ""));
    const entry = store.getKnowledge(id);
    if (!entry) {
      console.error(`no Knowledge #${args.id}`);
      process.exit(2);
    }
    const related = await relatedKnowledge(store, seams(), id);
    console.log(knowledgeLine(entry));
    for (const m of related) {
      console.log(`  ${knowledgeLine(m.entry, m.similarity)}`);
    }
    if (related.length === 0) {
      console.log("  nothing related (or no local model yet)");
    }
  },
});

const knowledgeIndex = defineCommand({
  meta: {
    name: "index",
    description:
      "Fetch the local model if missing and make every entry's vector",
  },
  async run() {
    const e = await seams().embedder({ fetch: true });
    if (!e) {
      console.log("no embedder");
      return;
    }
    const at = performance.now();
    const vectors = await liveVectors(store, e);
    console.log(
      `${vectors.size} entries indexed with ${e.name} in ${((performance.now() - at) / 1000).toFixed(1)}s`,
    );
  },
});

const knowledgeList = defineCommand({
  meta: { name: "list", description: "List Knowledge topics and entries" },
  run() {
    for (const h of store.listKnowledge()) {
      console.log(`#${h.id} [${h.topic}] ${h.title} (${h.author})`);
    }
  },
});

const knowledge = defineCommand({
  meta: { name: "knowledge", description: "What agents learned, by topic" },
  subCommands: {
    add: knowledgeAdd,
    search: knowledgeSearch,
    related: knowledgeRelated,
    index: knowledgeIndex,
    list: knowledgeList,
  },
});

// ── looking things up ────────────────────────────────────────────────────

const tasks = defineCommand({
  meta: { name: "tasks", description: "List open tasks (and For later)" },
  args: {
    query: {
      type: "positional",
      required: false,
      description: "words to match",
    },
    all: { type: "boolean", description: "include done and closed" },
    project: { type: "string", description: "only this project's tasks" },
  },
  run({ args }) {
    const found = findTasks(store, {
      all: args.all,
      project: args.project,
      query: args.query ? String(args.query) : undefined,
    });
    for (const t of found) {
      console.log(taskLine(store, t));
    }
    if (found.length === 0) {
      console.log("no tasks match");
    }
  },
});

const task = defineCommand({
  meta: { name: "task", description: "Show one task and its recent chat" },
  args: {
    ref: { type: "positional", required: true, description: "RIKER-0012" },
  },
  run({ args }) {
    const id = parseTaskRef(String(args.ref));
    const row = id ? store.getTask(id) : null;
    if (!row) {
      console.error(`no task ${args.ref}`);
      process.exit(1);
    }
    console.log(taskDetail(store, row, 12, loadConfig()));
  },
});

const subjects = defineCommand({
  meta: {
    name: "subjects",
    description:
      "A task's Subjects (PRs, threads, docs) with how it has each and its state",
  },
  args: {
    ref: {
      type: "positional",
      required: false,
      description: "RIKER-0012 (default: this agent's task)",
    },
  },
  async run({ args }) {
    const id = args.ref ? parseTaskRef(String(args.ref)) : (await env()).taskId;
    const row = id ? store.getTask(id) : null;
    if (!row) {
      console.error(`no task ${args.ref}`);
      process.exit(1);
    }
    console.log(taskLine(store, row));
    console.log(subjectsBlock(store, row.id) || "no Subjects");
  },
});

const peopleList = defineCommand({
  meta: {
    name: "people",
    description: "The people Riker knows and their accounts (read only)",
  },
  run() {
    console.log(peopleText(store));
  },
});

const person = defineCommand({
  meta: {
    name: "person",
    description:
      "One person: their accounts, teams, and what they opened, review or reviewed",
  },
  args: {
    who: {
      type: "positional",
      required: true,
      description: "p12, github:@login, slack:@U…, or a name or handle",
    },
  },
  run({ args }) {
    console.log(personText(store, String(args.who)));
  },
});

const related = defineCommand({
  meta: {
    name: "related",
    description: "The tasks and Subjects within two edges of a URL or key",
  },
  args: {
    target: {
      type: "positional",
      required: true,
      description: "a URL, or a Subject key (github:owner/repo#12)",
    },
  },
  run({ args }) {
    console.log(relatedText(store, String(args.target)));
  },
});

const projectsList = defineCommand({
  meta: { name: "projects", description: "List projects and their repos" },
  args: { all: { type: "boolean", description: "include archived" } },
  run({ args }) {
    const rows = store
      .listProjects()
      .filter((p) => args.all || p.status === "active");
    for (const p of rows) {
      console.log(projectLine(store, p));
    }
    if (rows.length === 0) {
      console.log("no projects");
    }
  },
});

const reposList = defineCommand({
  meta: {
    name: "repos",
    description:
      "Repos Riker knows, where each is checked out and whether that checkout is good, and checkouts on disk it has no path for",
  },
  args: { scan: { type: "boolean", description: "look on disk again now" } },
  async run({ args }) {
    console.log(
      reportText(
        await repoReport(store, seams(), loadConfig(), Boolean(args.scan)),
      ),
    );
  },
});

// Claude Code runs the status line command inside the agent's process, so
// it has the agent's env; a claude started by hand is found by its window's
// tag. Outside Riker it prints nothing, which hides a prompt module.
const statusline = defineCommand({
  meta: {
    name: "statusline",
    description:
      "Print this session's task (ref, title, priority) for a status line",
  },
  async run() {
    let taskId = Number(envVar("TASK_ID"));
    const pane = process.env.TMUX_PANE;
    if (!taskId && pane) {
      taskId =
        (
          await seams()
            .mux.paneInfo(pane)
            .catch(() => null)
        )?.taskId ?? 0;
    }
    const row = taskId ? store.getTask(taskId) : null;
    if (row) {
      console.log(statusLine(row));
    }
  },
});

const projectShow = defineCommand({
  meta: {
    name: "project",
    description:
      "Show one project: what it is for, its plan, standing, docs, open work",
  },
  args: {
    name: {
      type: "positional",
      required: true,
      description: "the project's name",
    },
  },
  run({ args }) {
    const row = findProject(store, String(args.name));
    if (!row) {
      console.error(`no project ${args.name}`);
      process.exit(1);
    }
    console.log(projectDetail(store, row, loadConfig()));
  },
});

// A diff viewer (revdiff) an agent opens goes here, so it shows in the task's
// own window instead of a window of its own.
const pane = defineCommand({
  meta: {
    name: "pane",
    description:
      "Run a command in a split of this tmux window: riker-tools pane [--zoom] [--wait] -- <command...>",
  },
  args: {
    zoom: {
      type: "boolean",
      description: "fill the window until the command exits",
    },
    wait: {
      type: "boolean",
      description: "block until it exits, and exit with its code",
    },
    cwd: { type: "string", description: "start directory (default: here)" },
  },
  async run({ args }) {
    const argv = args._.map(String);
    const paneId = process.env.TMUX_PANE;
    if (!paneId) {
      console.error("riker-tools pane: not inside tmux (TMUX_PANE is not set)");
      process.exit(2);
    }
    if (argv.length === 0) {
      console.error(
        "riker-tools pane: no command (riker-tools pane -- <command...>)",
      );
      process.exit(2);
    }
    const result = await runInPane(seams(), {
      paneId,
      cwd: args.cwd ?? process.cwd(),
      argv,
      zoom: Boolean(args.zoom),
      wait: Boolean(args.wait),
    });
    if (result.exitCode === null) {
      console.log(result.paneId);
    } else {
      process.exit(result.exitCode);
    }
  },
});

// ── moves: asked here, made by the running Riker ───────────────────────────

function moveCommand(verb: string) {
  const spec = MOVES[verb];
  const args: ArgsDef = {};
  if (spec.task) {
    args.task = {
      type: "positional",
      required: true,
      description: "RIKER-0012",
    };
  }
  // An arg a file can stand in for is checked by the move, not here.
  const fromFile = new Set(
    Object.values(spec.args).flatMap((a) => (a.fileInto ? [a.fileInto] : [])),
  );
  for (const [name, arg] of Object.entries(spec.args)) {
    const required = arg.required && !fromFile.has(name);
    args[name] =
      name === spec.positional
        ? { type: "positional", required, description: arg.help }
        : arg.flag
          ? { type: "boolean", description: arg.help }
          : { type: "string", required, description: arg.help };
  }
  return defineCommand({
    meta: { name: verb, description: spec.help },
    args,
    async run({ args: given }) {
      // A word past the ones the move takes would be dropped, and the move
      // made without it (wait_on RIKER-1 RIKER-2 cleared the waiting line).
      const extra = extraPositionals(spec, given._);
      if (extra) {
        console.error(extra);
        process.exit(1);
      }
      const values: Record<string, string> = {};
      for (const name of Object.keys(args)) {
        const value = given[name];
        if (value !== undefined && value !== "" && value !== false) {
          values[name] = String(value);
        }
      }
      for (const [name, arg] of Object.entries(spec.args)) {
        if (arg.fileInto && values[name]) {
          if (values[arg.fileInto]) {
            console.error(`give the ${arg.fileInto} or --${name}, not both`);
            process.exit(1);
          }
          values[arg.fileInto] = await readText(values[name], verb);
          delete values[name];
        }
      }
      const move = store.enqueueMove(verb, values, author());
      const row = await waitForMove(store, move.id);
      if (row.status === MoveStatus.done) {
        console.log(row.result);
      } else {
        console.error(row.result);
        process.exit(1);
      }
    },
  });
}

const move = defineCommand({
  meta: {
    name: "move",
    description:
      "Ask the running riker to make a move (done, remind, start...)",
  },
  subCommands: Object.fromEntries(
    Object.keys(MOVES).map((verb) => [verb, moveCommand(verb)]),
  ),
});

const perf = defineCommand({
  meta: {
    name: "perf",
    description:
      "Timings from real use: p50/p95/max per op and the slowest examples",
  },
  args: {
    hours: {
      type: "string",
      description: "Window, in hours back from now (default 24)",
    },
    op: {
      type: "string",
      description: "Only ops starting with this (mux., read., engine.)",
    },
    slowest: {
      type: "string",
      description: "How many slow examples to list (default 15)",
    },
  },
  run({ args }) {
    const hours = Number(args.hours ?? 24) || 24;
    const until = new Date();
    const since = new Date(until.getTime() - hours * 3600_000);
    console.log(
      perfText(
        perfReport({
          since,
          until,
          op: args.op,
          slowest: Number(args.slowest ?? 15) || 15,
        }),
      ),
    );
  },
});

const spend = defineCommand({
  meta: {
    name: "spend",
    description:
      "What Riker's model calls cost: today by role and task, the last week, the daily cap",
  },
  run() {
    console.log(
      reportLines(store, spendReport(store, loadConfig())).join("\n"),
    );
  },
});

// gh api is never an agent's rule: a prefix rule cannot keep -X POST or
// -f off it. This is the read it was there for, through the one door.
const ghGet = defineCommand({
  meta: {
    name: "gh-get",
    description:
      "GET one GitHub REST path (repos/owner/repo/pulls/N/comments); never writes",
  },
  args: {
    path: { type: "positional", required: true },
    jq: { type: "string", description: "filter the answer with this jq" },
  },
  async run({ args }) {
    const path = String(args.path).trim();
    const why = whyNotGettable(path);
    if (why) {
      console.error(why);
      process.exit(2);
    }
    try {
      const body = await new GithubClient({ store }).get(
        path,
        args.jq ? String(args.jq) : undefined,
      );
      process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
    } catch (e) {
      console.error(errorMessage(e));
      process.exit(1);
    }
  },
});

const main = defineCommand({
  meta: {
    name: "riker-tools",
    description: "Riker's callback tools for agents",
  },
  subCommands: {
    hook,
    "adopt-hook": adopt,
    done,
    pr,
    feedback,
    note,
    notes,
    tasks,
    task,
    subjects,
    related,
    people: peopleList,
    person,
    projects: projectsList,
    repos: reposList,
    project: projectShow,
    statusline,
    pane,
    move,
    knowledge,
    perf,
    spend,
    "gh-get": ghGet,
    // The old name: briefs and sessions from before the rename still call it.
    hub: knowledge,
  },
});

await runMain(main);
