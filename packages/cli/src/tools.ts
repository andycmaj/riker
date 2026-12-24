// riker-tools' commands: what a coding agent (and the Claude Code hooks it
// fires) calls back into Riker with. Importing this file runs nothing;
// riker-tools.ts is the entry. Every leaf command is made with tool(), which
// asks for an example, and every arg carries its description: help.ts reads
// them, and test/help.test.ts fails on one without.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { defineCommand, type ArgsDef, type CommandDef } from "citty";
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
  knowledgeLine,
  liveVectors,
  relatedKnowledge,
  relatedLines,
  SAME_MIN,
  SEARCH_NEW_VECTORS,
  searchKnowledge,
  searchLines,
  similarKnowledge,
} from "@riker/core/knowledge-search";
import {
  handleDone,
  handleHook,
  paneSession,
  type HookEnv,
  type HookPayload,
} from "@riker/core/hooks";
import { fixedConfig, loadConfig } from "@riker/core/config";
import { Drafts } from "@riker/core/outbound";
import { pluginsNow } from "@riker/core/plugins";
import { rikerBrain, rikerPlugins } from "@riker/tui/plugins";
import { errorMessage, logger } from "@riker/core/log";
import { GithubClient, whyNotGettable } from "@riker/github/client";
import {
  findProject,
  projectDetail,
  projectsText,
  relatedText,
  statusLine,
  subjectsBlock,
  taskDetail,
  taskLine,
  tasksText,
} from "@riker/core/lookup";
import { fileLink } from "@riker/core/links";
import { extraPositionals, MOVES, waitForMove } from "@riker/core/moves";
import {
  dropDrafts,
  readMoveFiles,
  type MoveFiles,
} from "@riker/core/move-files";
import { peopleText, personText } from "@riker/core/people";
import {
  formatNotes,
  markNotesSeen,
  notesBoard,
  unreadNotes,
} from "@riker/core/task-notes";
import { socketFromEnv, timedMux, TmuxMux } from "@riker/core/mux";
import { liveSeams, type Seams } from "@riker/core/seams";
import { runInPane } from "@riker/core/pane";
import { perfReport, perfText } from "@riker/core/perf";
import * as projects from "@riker/core/projects";
import { repoReport, reportText } from "@riker/core/repos";
import { reportLines, spendReport } from "@riker/core/spend";
import { parseTaskRef, taskRef, type Store } from "@riker/core/store";
import { toolsCommand } from "@riker/core/self";
import { now } from "@riker/core/db";
import { bindings } from "@riker/core/sync";
import { syncLines, syncView } from "@riker/core/sync-setup";
import { DigestOutcome, MoveStatus, NoteLabel } from "@riker/core/types";
import { movePage, movesPage, type HelpArg, type HelpPage } from "./help";

// What a leaf command adds to citty's: the example its help shows, the words
// it passes on after -- (pane), or a whole page of its own (a move's).
export interface ToolExtra {
  example?: string;
  rest?: { name: string; help: string };
  page?: HelpPage;
}

function tool<T extends ArgsDef>(
  def: CommandDef<T> & ToolExtra & { example: string },
): CommandDef<T> & ToolExtra {
  return def;
}

const CLOSES = ["issue", "merge", "approve"] as const;

const HOOK_EVENT =
  "the Claude Code hook that fired: prompt, tool, made, notification, stop, start or end (its JSON payload comes on stdin)";

// The process's one store over riker.db, which the entry opens once the home
// checks pass (riker-tools.ts); help never reads it.
let store: Store;
export function useStore(opened: Store): void {
  store = opened;
}

// The real seams, made on first use: most commands never touch tmux.
// Inside a pane, tmux is the server the pane lives on; without $TMUX, the
// one config names.
let made: Seams | null = null;
function seams(): Seams {
  made ??= liveSeams({
    mux: timedMux(new TmuxMux(socketFromEnv() ?? loadConfig().tmuxSocket)),
    brain: rikerBrain(),
  });
  return made;
}

// A riker-launched agent has its ids in env; a claude you started by hand in
// a project window is found through the window's tag.
async function env(): Promise<HookEnv> {
  const taskId = Number(envVar("TASK_ID"));
  const sessionId = envVar("SESSION_ID") ?? "";
  if (taskId && sessionId) {
    return { taskId, sessionId: paneSession(store, taskId, sessionId) };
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

const hook = tool({
  meta: { name: "hook", description: "Claude Code hook entry (internal)" },
  example: "riker-tools hook stop",
  args: {
    event: { type: "positional", required: true, description: HOOK_EVENT },
  },
  async run({ args }) {
    const payload = await readPayload();
    const taskId = Number(envVar("TASK_ID"));
    const launchId = envVar("SESSION_ID");
    // A hook must never break the agent's session: no task, nothing to do.
    if (!taskId || !launchId) {
      return;
    }
    const sessionId = paneSession(store, taskId, launchId, payload.session_id);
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

const adopt = tool({
  meta: {
    name: "adopt-hook",
    description: "Claude Code hook for a claude started by hand (internal)",
  },
  example: "riker-tools adopt-hook prompt",
  args: {
    event: { type: "positional", required: true, description: HOOK_EVENT },
  },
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

const done = tool({
  meta: {
    name: "done",
    description: "Tell riker this task's work is finished",
  },
  example:
    'riker-tools done --summary "Added help to every command" --did "each command prints its args" --learned "knowledge:citty: an enum arg refuses other values" --outcome ready',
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
      type: "enum",
      options: [...CLOSES],
      description: "the close-out riding with the reply",
    },
    // The session's digest (the project journal, the task's story). Each
    // may be given more than once, one item each.
    goal: {
      type: "string",
      description:
        "a goal of the task, as it stands now (one per flag; give it again for more)",
    },
    did: {
      type: "string",
      description:
        "what changed, result first (default: --summary; one per flag)",
    },
    decision: {
      type: "string",
      description: "a choice made, and why (one per flag)",
    },
    learned: {
      type: "string",
      description:
        "a surprise, gotcha, TIL or thing to do differently; 'knowledge:<topic>: ...' files it in Knowledge (one this session already added is not filed again; one per flag)",
    },
    next: { type: "string", description: "a next step (one per flag)" },
    blocked: {
      type: "string",
      description: "what waits on whom (one per flag)",
    },
    question: {
      type: "string",
      description: "an open question for the owner (one per flag)",
    },
    outcome: {
      type: "enum",
      options: Object.values(DigestOutcome),
      default: DigestOutcome.ready,
      description: "where the work stands",
    },
  },
  async run({ args, rawArgs }) {
    const close = CLOSES.find((c) => c === args.close);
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
    // A reply's draft is built by its plugin, whose layer needs core's
    // services; nothing in it runs past this call.
    const config = loadConfig();
    const plugins = pluginsNow(rikerPlugins(), {
      config: fixedConfig(config),
      store,
      seams: seams(),
      log: logger,
    });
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
            outcome: args.outcome,
            filed,
          },
        },
        Drafts.of(plugins.parts),
        config,
      ),
    );
    plugins.close();
  },
});

const pr = tool({
  meta: {
    name: "pr",
    description: "Link a pull request to this task, so its reviews land here",
  },
  example: "riker-tools pr https://github.com/acme/app/pull/42",
  args: {
    url: {
      type: "positional",
      required: true,
      description:
        "the pull request's URL: https://github.com/owner/repo/pull/N",
    },
  },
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

// The link move on the agent's own task, with the path read from where the
// agent stands: the engine that checks it runs elsewhere.
const proof = tool({
  meta: {
    name: "proof",
    description:
      "Attach a file (proof log, repro, screenshot, plan) to this task, so the owner can open it there",
  },
  example:
    "riker-tools proof ~/.riker/work/42/proof.txt --title 'tests before and after'",
  args: {
    file: {
      type: "positional",
      required: true,
      description:
        "the file: a path from here, ~/path, an absolute path or a file: URL",
    },
    title: {
      type: "string",
      description: "what it is, in a few words (default: proof: <its name>)",
    },
  },
  async run({ args }) {
    const { taskId } = await env();
    const path = fileLink(String(args.file), process.cwd());
    if (path instanceof Error) {
      console.error(path.message);
      process.exit(2);
    }
    const title = args.title?.trim() || `proof: ${basename(path)}`;
    const move = store.enqueueMove(
      "link",
      { task: taskRef(taskId), url: path, title },
      author(),
    );
    const row = await waitForMove(store, move.id);
    if (row.status !== MoveStatus.done) {
      console.error(row.result);
      process.exit(1);
    }
    console.log(row.result);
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

const feedback = tool({
  meta: {
    name: "feedback",
    description:
      "Reviews, comments and CI on this task's threads since you last looked",
  },
  example: "riker-tools feedback",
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

// Briefs once named this label; an agent started on one may still use it.
const OLD_LABELS: Record<string, NoteLabel> = {
  "ready to push": NoteLabel.ready,
};

function noteLabel(given: string): NoteLabel | null {
  const label = given.trim().toLowerCase();
  if (labels.includes(label)) {
    return label as NoteLabel;
  }
  return OLD_LABELS[label] ?? null;
}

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

const note = tool({
  meta: {
    name: "note",
    description: "Leave a live handoff note for other agents",
  },
  example:
    'riker-tools note --label "working on" "RIKER-0012: the poller, in core/poll.ts"',
  args: {
    body: {
      type: "positional",
      required: false,
      description: "the note (or --file)",
    },
    label: {
      type: "string",
      default: NoteLabel.note,
      description: `what kind of note it is: ${labels.join(" | ")}`,
    },
    file: {
      type: "string",
      description:
        "read the note from a file (- for stdin): long text, or quotes and $ a shell would mangle",
    },
  },
  async run({ args }) {
    const label = noteLabel(String(args.label ?? NoteLabel.note));
    if (!label) {
      console.error(
        `riker-tools note: --label is one of ${labels.join(" | ")}, not ${args.label}`,
      );
      process.exit(1);
    }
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

const notes = tool({
  meta: { name: "notes", description: "Read the live handoff board" },
  example: "riker-tools notes",
  run() {
    const taskId = Number(envVar("TASK_ID")) || null;
    const text = notesBoard(store, author(), taskId);
    if (text) {
      console.log(text);
    }
  },
});

const knowledgeAdd = tool({
  meta: { name: "add", description: "Add a durable discovery to Knowledge" },
  example:
    'riker-tools knowledge add --topic tmux --title "tmux refuses a command past 16KB" "Paste long text with load-buffer instead of send-keys."',
  args: {
    body: {
      type: "positional",
      required: true,
      description: "the fact, in a few lines: what holds and why",
    },
    topic: {
      type: "string",
      required: true,
      description: "the area it is about, in a word or two (tmux, github)",
    },
    title: {
      type: "string",
      required: true,
      description: "one line that names the fact",
    },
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

const knowledgeSearch = tool({
  meta: {
    name: "search",
    description: "Search Knowledge, by words and by meaning",
  },
  example: 'riker-tools knowledge search "tmux paste limit"',
  args: {
    query: {
      type: "positional",
      required: true,
      description: "words, or a question",
    },
  },
  async run({ args }) {
    const found = await searchKnowledge(store, seams(), String(args.query), {
      maxNew: SEARCH_NEW_VECTORS,
    });
    console.log(searchLines(found).join("\n"));
    if (!found.semantic) {
      console.log(
        `(keywords only: the local model is not fetched yet; ${toolsCommand("knowledge", "index")} gets it)`,
      );
    }
  },
});

const knowledgeRelated = tool({
  meta: {
    name: "related",
    description: "Entries about what one entry is about",
  },
  example: "riker-tools knowledge related 12",
  args: {
    id: {
      type: "positional",
      required: true,
      description: "the entry's id: 12 or #12",
    },
  },
  async run({ args }) {
    const id = Number(String(args.id).replace(/^#/, ""));
    const entry = store.getKnowledge(id);
    if (!entry) {
      console.error(`no Knowledge #${args.id}`);
      process.exit(2);
    }
    const related = await relatedKnowledge(store, seams(), id);
    console.log([knowledgeLine(entry), ...relatedLines(related)].join("\n"));
  },
});

const knowledgeIndex = tool({
  meta: {
    name: "index",
    description:
      "Fetch the local model if missing and make every entry's vector",
  },
  example: "riker-tools knowledge index",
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

const knowledgeList = tool({
  meta: { name: "list", description: "List Knowledge topics and entries" },
  example: "riker-tools knowledge list",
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

const tasks = tool({
  meta: { name: "tasks", description: "List open tasks (and For later)" },
  example: "riker-tools tasks poller --project web",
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
    console.log(
      tasksText(store, {
        all: args.all,
        project: args.project,
        query: args.query ? String(args.query) : undefined,
      }),
    );
  },
});

const task = tool({
  meta: { name: "task", description: "Show one task and its recent chat" },
  example: "riker-tools task RIKER-0012",
  args: {
    ref: {
      type: "positional",
      required: true,
      description: "the task, as RIKER-0012",
    },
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

const subjects = tool({
  meta: {
    name: "subjects",
    description:
      "A task's Subjects (PRs, threads, docs) with how it has each and its state",
  },
  example: "riker-tools subjects RIKER-0012",
  args: {
    ref: {
      type: "positional",
      required: false,
      description: "the task, as RIKER-0012 (default: this agent's task)",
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

const peopleList = tool({
  meta: {
    name: "people",
    description: "The people Riker knows and their accounts (read only)",
  },
  example: "riker-tools people",
  run() {
    console.log(peopleText(store));
  },
});

const person = tool({
  meta: {
    name: "person",
    description:
      "One person: their accounts, teams, and what they opened, review or reviewed",
  },
  example: "riker-tools person github:@octocat",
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

const related = tool({
  meta: {
    name: "related",
    description: "The tasks and Subjects within two edges of a URL or key",
  },
  example: "riker-tools related https://github.com/acme/app/pull/42",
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

const projectsList = tool({
  meta: { name: "projects", description: "List projects and their repos" },
  example: "riker-tools projects --all",
  args: { all: { type: "boolean", description: "include archived" } },
  run({ args }) {
    console.log(projectsText(store, args.all));
  },
});

const reposList = tool({
  meta: {
    name: "repos",
    description:
      "Repos Riker knows, where each is checked out and whether that checkout is good, and checkouts on disk it has no path for",
  },
  example: "riker-tools repos --scan",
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
const statusline = tool({
  meta: {
    name: "statusline",
    description:
      "Print this session's task (ref, title, priority) for a status line",
  },
  example: "riker-tools statusline",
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

const projectShow = tool({
  meta: {
    name: "project",
    description:
      "Show one project: what it is for, its plan, standing, docs, open work",
  },
  example: "riker-tools project web",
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

const syncShow = tool({
  meta: {
    name: "sync",
    description:
      "Where bound projects sync to: each item, its URL, the state a model picked and why, and what fails",
  },
  example: "riker-tools sync web",
  args: {
    name: {
      type: "positional",
      required: false,
      description: "the project's name; leave it out for every bound one",
    },
  },
  run({ args }) {
    const named = args.name ? findProject(store, String(args.name)) : null;
    if (args.name && !named) {
      console.error(`no project ${args.name}`);
      process.exit(1);
    }
    const ids = named ? [named.id] : bindings(store).map((b) => b.projectId);
    const out: string[] = [];
    for (const id of ids) {
      const view = syncView(store, id, null, new Date(now()));
      const name = store.getProject(id)?.name ?? String(id);
      out.push(
        view
          ? [name, ...syncLines(view, true)].join("\n")
          : `${name}: not synced`,
      );
    }
    console.log(out.length ? out.join("\n\n") : "No project is synced.");
  },
});

// A diff viewer (revdiff) an agent opens goes here, so it shows in the task's
// own window instead of a window of its own.
const pane = tool({
  meta: {
    name: "pane",
    description:
      "Run a command in a split of this tmux window, so it shows in the task's own window",
  },
  rest: {
    name: "command",
    help: "the command and its args, after -- so riker-tools reads none of them",
  },
  example: "riker-tools pane --zoom --wait -- revdiff",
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
  return tool({
    meta: { name: verb, description: spec.help },
    example: movePage(verb, spec).example ?? "",
    page: movePage(verb, spec),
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
      // The file is read here, as the caller, so the engine never opens a
      // path a move names.
      let files: MoveFiles;
      try {
        files = await readMoveFiles(spec, values, {
          cwd: process.cwd(),
          stdin: () => Bun.stdin.text(),
        });
      } catch (err) {
        console.error(`riker-tools move ${verb}: ${errorMessage(err)}`);
        process.exit(1);
      }
      const move = store.enqueueMove(verb, files.values, author());
      const row = await waitForMove(store, move.id);
      if (row.status === MoveStatus.done) {
        dropDrafts(files);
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
      "Ask the running Riker to make a move (done, remind, start...)",
  },
  subCommands: Object.fromEntries(
    Object.keys(MOVES).map((verb) => [verb, moveCommand(verb)]),
  ),
});

const perf = tool({
  meta: {
    name: "perf",
    description:
      "Timings from real use: p50/p95/max per op and the slowest examples",
  },
  example: "riker-tools perf --hours 6 --op mux.",
  args: {
    hours: {
      type: "string",
      default: "24",
      valueHint: "n",
      description: "the window, in hours back from now",
    },
    op: {
      type: "string",
      valueHint: "prefix",
      description: "only ops starting with this (mux., read., engine.)",
    },
    slowest: {
      type: "string",
      default: "15",
      valueHint: "n",
      description: "how many slow examples to list",
    },
  },
  run({ args }) {
    const hours = Number(args.hours) || 24;
    const until = new Date();
    const since = new Date(until.getTime() - hours * 3600_000);
    console.log(
      perfText(
        perfReport({
          since,
          until,
          op: args.op,
          slowest: Number(args.slowest) || 15,
        }),
      ),
    );
  },
});

const spend = tool({
  meta: {
    name: "spend",
    description:
      "What Riker's model calls cost: today by role and task, the last week, the daily cap",
  },
  example: "riker-tools spend",
  run() {
    console.log(
      reportLines(store, spendReport(store, loadConfig())).join("\n"),
    );
  },
});

// gh api is never an agent's rule: a prefix rule cannot keep -X POST or
// -f off it. This is the read it was there for, through the one door.
const ghGet = tool({
  meta: {
    name: "gh-get",
    description:
      "GET one GitHub REST path (repos/owner/repo/pulls/N/comments); never writes",
  },
  example:
    "riker-tools gh-get repos/acme/app/pulls/42/comments --jq '.[].body'",
  args: {
    path: {
      type: "positional",
      required: true,
      description:
        "a REST path with no leading slash: repos/owner/repo/pulls/N/comments",
    },
    jq: {
      type: "string",
      valueHint: "expr",
      description: "filter the answer with this jq expression",
    },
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

export const main = defineCommand({
  meta: {
    name: "riker-tools",
    description: "Riker's callback tools for agents",
  },
  subCommands: {
    hook,
    "adopt-hook": adopt,
    done,
    pr,
    proof,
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
    sync: syncShow,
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

// ── help: one page per command, from what it declares ──────────────────────

// What help reads of a command; a command of any args fits it.
type Command = Pick<CommandDef, "meta" | "args" | "subCommands"> & ToolExtra;
type ArgDef = ArgsDef[string];

// citty lets each part be a value, a promise or a function; this tree only
// ever holds values.
function plain<T>(
  v: T | Promise<T> | (() => T) | (() => Promise<T>) | undefined,
): T | undefined {
  return typeof v === "function" || v instanceof Promise ? undefined : v;
}

function subcommandsOf(cmd: Command): Record<string, Command> | null {
  const subs = plain(cmd.subCommands);
  if (!subs) {
    return null;
  }
  const out: Record<string, Command> = {};
  for (const [name, sub] of Object.entries(subs)) {
    const resolved = plain(sub);
    if (resolved) {
      out[name] = resolved;
    }
  }
  return out;
}

// Every command under riker-tools, groups and leaves, depth first. An alias
// (hub, knowledge's old name) is the same command object, listed once.
export function allCommands(): { path: string; cmd: Command }[] {
  const out: { path: string; cmd: Command }[] = [];
  const seen = new Set<Command>();
  const walk = (cmd: Command, path: string[]) => {
    seen.add(cmd);
    out.push({ path: path.join(" "), cmd });
    for (const [name, sub] of Object.entries(subcommandsOf(cmd) ?? {})) {
      if (!seen.has(sub)) {
        walk(sub, [...path, name]);
      }
    }
  };
  walk(main, []);
  return out;
}

function helpArg(name: string, def: ArgDef): HelpArg {
  const positional = def.type === "positional";
  return {
    name,
    positional,
    takesValue: def.type !== "boolean",
    help: def.description ?? "",
    required: positional
      ? def.required !== false && def.default === undefined
      : def.required === true,
    values: def.type === "enum" ? def.options : undefined,
    default:
      def.default === undefined || typeof def.default === "boolean"
        ? undefined
        : String(def.default),
    placeholder: def.valueHint,
  };
}

export function pageOf(path: string, cmd: Command): HelpPage {
  if (cmd.page) {
    return cmd.page;
  }
  if (cmd === move) {
    return movesPage(MOVES);
  }
  const summary = plain(cmd.meta)?.description ?? "";
  const subs = subcommandsOf(cmd);
  if (subs) {
    const listed = new Set<Command>();
    const commands: { name: string; summary: string }[] = [];
    for (const [name, sub] of Object.entries(subs)) {
      if (!listed.has(sub)) {
        listed.add(sub);
        commands.push({ name, summary: plain(sub.meta)?.description ?? "" });
      }
    }
    return { path, summary, args: [], commands };
  }
  return {
    path,
    summary,
    args: Object.entries(plain(cmd.args) ?? {}).map(([name, def]) =>
      helpArg(name, def),
    ),
    rest: cmd.rest,
    example: cmd.example,
  };
}

// The path a command sits at, for citty's own usage call on an error.
export function pathOf(cmd: Command): string {
  return allCommands().find((c) => c.cmd === cmd)?.path ?? "";
}

// What an argv asks for: the command its words name, whether it asks for
// help (before --: pane's command may take a --help of its own), and whether
// it stops at a group with no command named (riker-tools move).
export function resolveArgv(argv: readonly string[]): {
  path: string;
  cmd: Command;
  help: boolean;
  bare: boolean;
} {
  const end = argv.indexOf("--");
  const words = end < 0 ? argv : argv.slice(0, end);
  let cmd: Command = main;
  const path: string[] = [];
  let named = false;
  for (const word of words) {
    if (word.startsWith("-")) {
      continue;
    }
    const sub = subcommandsOf(cmd)?.[word];
    if (!sub) {
      named = true;
      break;
    }
    cmd = sub;
    path.push(word);
  }
  return {
    path: path.join(" "),
    cmd,
    help: words.some((w) => w === "--help" || w === "-h"),
    bare: subcommandsOf(cmd) !== null && !named,
  };
}
