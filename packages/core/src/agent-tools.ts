// Riker's own tools, as an agent on a runtime that cannot run riker-tools
// calls them: one registry of a name, an input schema and a handler that
// takes the calling task. The engine holds it (Engine.tools), a plugin adds
// its own (PluginContributions.tools, @riker/github's gh_get), and serveTools binds
// it to one task for a Thought, whose runtime carries the calls. Who asks is
// the task the tools were bound to, never what a call or an env var says.
//
// Every tool's schema rides every request, so there are few, each one
// coarse. A move goes through the moves table and runMove, as one asked
// with riker-tools does.

import type { ServedTool, ToolAnswer } from "./brain";
import {
  knowledgeLine,
  relatedKnowledge,
  relatedLines,
  searchKnowledge,
  searchLines,
} from "./knowledge-search";
import type { ConfigSource } from "./config";
import { errorMessage, logger } from "./log";
import {
  findProject,
  projectDetail,
  projectsText,
  relatedText,
  subjectsBlock,
  taskDetail,
  taskLine,
  tasksText,
} from "./lookup";
import {
  AGENT_MOVES,
  agentAsker,
  argText,
  MOVES,
  OWN_TASK_MOVES,
  type MoveOutcome,
  type MoveSpec,
} from "./moves";
import type { Seams } from "./seams";
import { parseTaskRef, type Store } from "./store";
import { notesBoard } from "./task-notes";
import type { TaskRow } from "./types";

const log = logger("tools");

export const LOOKUP_TOOL = "riker_lookup";
export const MOVE_TOOL = "riker_move";
// @riker/github's; named here for the instructions that point at it.
export const GH_GET_TOOL = "gh_get";

export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  // `caller` is the task whose agent called. A throw is an answer too: its
  // message, as a failure.
  run(
    caller: TaskRow,
    args: Readonly<Record<string, unknown>>,
  ): ToolAnswer | Promise<ToolAnswer>;
}

// The longest answer a call gets back: a model reads it whole, and a GitHub
// listing can run to megabytes.
export const MAX_ANSWER_CHARS = 40_000;

function capped(text: string): string {
  return text.length > MAX_ANSWER_CHARS
    ? `${text.slice(0, MAX_ANSWER_CHARS)}\n(cut at ${MAX_ANSWER_CHARS} of ${text.length} characters: ask for less)`
    : text;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// An argument as text, "" when it is missing or no scalar: a model may give
// a number or a boolean where a string is asked for.
export function textArg(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";
}

export function serveTools(
  tools: readonly AgentTool[],
  caller: TaskRow,
): ServedTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    call: async (args) => {
      if (!isRecord(args)) {
        return { ok: false, text: `${tool.name} takes a JSON object` };
      }
      const done = log.time("tool", { tool: tool.name, task: caller.id });
      try {
        const answer = await tool.run(caller, args);
        done({ ok: answer.ok });
        return { ok: answer.ok, text: capped(answer.text) };
      } catch (err) {
        done({ ok: false, err });
        return { ok: false, text: errorMessage(err) };
      }
    },
  }));
}

const yes = (text: string): ToolAnswer => ({ ok: true, text });
const no = (text: string): ToolAnswer => ({ ok: false, text });

// ── looking things up ────────────────────────────────────────────────────

const LOOKUPS = {
  tasks: "open tasks, one line each; query: words to match",
  task: "one task in full with its recent chat; query: its ref (RIKER-0012), default this task",
  subjects:
    "a task's PRs, threads and docs and their state; query: its ref, default this task",
  related:
    "the tasks and Subjects within two edges of a PR, thread or doc; query: its URL or key",
  projects: "projects and their repos",
  project:
    "one project in full: what it is for, its plan, docs, open work; query: its name",
  notes: "the agents' handoff board, and the notes left for this task",
  knowledge: "what agents learned; query: words, or a question",
  knowledge_related: "entries about what one entry is about; query: its id",
} as const;

type Lookup = keyof typeof LOOKUPS;

const isLookup = (v: unknown): v is Lookup =>
  typeof v === "string" && Object.hasOwn(LOOKUPS, v);

export interface ToolDeps {
  store: Store;
  seams: Pick<Seams, "embedder">;
  config: ConfigSource;
  // Makes the move as `by` and says how it went (moves.ts makeMove).
  move: (
    verb: string,
    args: Record<string, string>,
    by: string,
  ) => Promise<MoveOutcome>;
}

function lookupTool({ store, seams, config }: ToolDeps): AgentTool {
  const taskNamed = (query: string, caller: TaskRow): TaskRow | null => {
    const id = query ? parseTaskRef(query) : caller.id;
    return id ? store.getTask(id) : null;
  };
  return {
    name: LOOKUP_TOOL,
    description: [
      "Look something up in Riker, the owner's work manager. what is one of:",
      ...Object.entries(LOOKUPS).map(([what, help]) => `- ${what}: ${help}`),
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        what: { type: "string", enum: Object.keys(LOOKUPS) },
        query: { type: "string", description: "what `what` says it takes" },
        project: { type: "string", description: "tasks: only this project's" },
        all: {
          type: "boolean",
          description: "tasks: closed ones too; projects: archived ones too",
        },
      },
      required: ["what"],
      additionalProperties: false,
    },
    async run(caller, args) {
      const { what } = args;
      const query = textArg(args.query);
      const all = args.all === true;
      if (!isLookup(what)) {
        return no(`what is one of ${Object.keys(LOOKUPS).join(", ")}`);
      }
      switch (what) {
        case "tasks": {
          const project = textArg(args.project) || undefined;
          return yes(tasksText(store, { all, project, query }));
        }
        case "task": {
          const task = taskNamed(query, caller);
          return task
            ? yes(taskDetail(store, task, 12, config.get()))
            : no(`no task ${query}`);
        }
        case "subjects": {
          const task = taskNamed(query, caller);
          return task
            ? yes(
                `${taskLine(store, task)}\n${subjectsBlock(store, task.id) || "no Subjects"}`,
              )
            : no(`no task ${query}`);
        }
        case "related":
          return query
            ? yes(relatedText(store, query))
            : no("related needs query: a URL or a Subject key");
        case "projects":
          return yes(projectsText(store, all));
        case "project": {
          const project = findProject(store, query);
          return project
            ? yes(projectDetail(store, project, config.get()))
            : no(`no project ${query}`);
        }
        case "notes":
          return yes(
            notesBoard(store, agentAsker(caller.id), caller.id) || "no notes",
          );
        case "knowledge": {
          if (!query) {
            return no("knowledge needs query: words, or a question");
          }
          // maxNew 0: the engine's process never stops to embed entries.
          const found = await searchKnowledge(store, seams, query, {
            maxNew: 0,
          });
          return yes(searchLines(found).join("\n"));
        }
        case "knowledge_related": {
          const id = Number(query.replace(/^#/, ""));
          const entry = store.getKnowledge(id);
          if (!entry) {
            return no(`no Knowledge ${query}`);
          }
          const close = await relatedKnowledge(store, seams, id, { maxNew: 0 });
          return yes([knowledgeLine(entry), ...relatedLines(close)].join("\n"));
        }
      }
    },
  };
}

// ── moves ────────────────────────────────────────────────────────────────

// The moves an agent may name; runMove decides which it may make on what.
// Read when used: moves.ts is in an import cycle with this file.
function agentVerbs(): string[] {
  return Object.keys(MOVES).filter(
    (verb) => AGENT_MOVES.has(verb) || OWN_TASK_MOVES.has(verb),
  );
}

// A move's args as this tool takes them. No file: the text goes in the arg
// itself, since the engine never opens a path a move names.
function argsOf(spec: MoveSpec): { name: string; text: string }[] {
  return [
    ...(spec.task ? [{ name: "task", text: "task: RIKER-0000" }] : []),
    ...Object.entries(spec.args)
      .filter(([, arg]) => !arg.fileInto)
      .map(([name, arg]) => ({
        name,
        text: `${name}${arg.required ? "" : "?"}: <${argText(arg)}>`,
      })),
  ];
}

// Every move with its args, for the instructions of an agent that has the
// tool (as movesHelp is for one on riker-tools).
export function servedMovesHelp(): string {
  return agentVerbs()
    .map((verb) => {
      const spec = MOVES[verb]!;
      const args = argsOf(spec).map((a) => a.text);
      return `- ${verb} {${args.join(", ")}}: ${spec.help}`;
    })
    .join("\n");
}

function moveTool({ move }: ToolDeps): AgentTool {
  const verbs = agentVerbs();
  return {
    name: MOVE_TOOL,
    description:
      "Ask Riker to make a move: change this task or one you made, make a task, leave a note on another. Your instructions list each verb with its args. Answers one line: what was done, or why not.",
    inputSchema: {
      type: "object",
      properties: {
        verb: { type: "string", enum: verbs },
        args: {
          type: "object",
          description:
            'the verb\'s args by name, each a string: {"task": "RIKER-0012", "title": "..."}',
          additionalProperties: { type: "string" },
        },
      },
      required: ["verb", "args"],
      additionalProperties: false,
    },
    async run(caller, given) {
      const verb = textArg(given.verb);
      const spec = verbs.includes(verb) ? MOVES[verb] : undefined;
      if (!spec) {
        return no(`no move ${verb} for an agent: ${verbs.join(", ")}`);
      }
      const args = given.args ?? {};
      if (!isRecord(args)) {
        return no("args is an object of the verb's args by name");
      }
      const takes = argsOf(spec);
      const values: Record<string, string> = {};
      for (const [name, value] of Object.entries(args)) {
        // A name the move does not take would be dropped, and the move made
        // without it.
        if (!takes.some((a) => a.name === name)) {
          return no(
            `${verb} has no arg ${name}: it takes ${takes.map((a) => a.text).join(", ")}`,
          );
        }
        if (typeof value === "object" && value !== null) {
          return no(`${name} is a string`);
        }
        // As riker-tools has it: a flag not given, an empty arg.
        if (value !== false && textArg(value)) {
          values[name] = textArg(value);
        }
      }
      const { ok, result } = await move(verb, values, agentAsker(caller.id));
      return { ok, text: result };
    },
  };
}

export function rikerTools(deps: ToolDeps): AgentTool[] {
  return [lookupTool(deps), moveTool(deps)];
}
