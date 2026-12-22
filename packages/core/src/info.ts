// What I shows: the fields Riker keeps on a rail item, as labeled rows
// under headings. Empty facts are left out, so a fresh to-do reads short.
// Links and the story are V's (the story reader), not fields.

import { existsSync } from "node:fs";
import { parseFiles } from "./files";
import { LANE_META, type Lane } from "./lanes";
import { paths } from "./paths";
import { prLine } from "./pr";
import { ageLabel, type RailItem } from "./rail";
import type { RikerConfig } from "./config";
import {
  journalSwitch,
  projectStoryDefault,
  storySwitch,
  switchWords,
} from "./digests";
import { journalExists, journalFile } from "./journal";
import { planCounts } from "./plan";
import { type Store, taskRef } from "./store";
import { timerLine, timerRef } from "./timers";
import { TimerKind, type ProjectRow, type TaskRow } from "./types";

export interface InfoRow {
  label: string;
  value: string;
  // What enter opens: the thread a task came from, a journal's file.
  open?: string;
}

export interface InfoSection {
  title: string;
  rows: InfoRow[];
}

function when(iso: string | null, now: Date): string | null {
  if (!iso) {
    return null;
  }
  const d = new Date(iso);
  const stamp = d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const age = ageLabel(iso, now);
  return `${stamp} (${age.startsWith("in ") ? age : `${age} ago`})`;
}

function section(
  title: string,
  pairs: [string, string | number | null | undefined][],
): InfoSection {
  return {
    title,
    rows: pairs
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([label, v]) =>
        label === "url"
          ? { label, value: String(v), open: String(v) }
          : { label, value: String(v) },
      ),
  };
}

// The task's story switch, as the Task section's field.
function storyWords(store: Store, config: RikerConfig, task: TaskRow): string {
  const s = storySwitch(store, config, task);
  return `${s.on ? "on" : "off"} (${s.from}); move story flips it, o,s reads it`;
}

// The project's journal switch (move journal flips it), its file and its tasks'
// story default.
function journalSection(
  store: Store,
  config: RikerConfig,
  project: ProjectRow,
): InfoSection {
  const file = journalFile(store, project);
  const s = section("Journal", [
    [
      "switch",
      `${switchWords("journal", journalSwitch(config, project))}; move journal flips it, o,j reads it`,
    ],
    ["stories", switchWords("stories", projectStoryDefault(config, project))],
  ]);
  if (journalExists(store, project)) {
    s.rows.push({ label: "file", value: file, open: `file://${file}` });
  }
  return s;
}

function taskSections(
  store: Store,
  task: TaskRow,
  lane: Lane,
  now: Date,
  config?: RikerConfig,
): InfoSection[] {
  const messages = store.messagesForTask(task.id);
  const turns = store.turnsForTask(task.id);
  const sessions = store.sessionsForTask(task.id);
  const files = new Set(
    turns.flatMap((t) => parseFiles(t.files).map((f) => f.path)),
  );
  const work = paths.work(task.id);
  const last = messages.at(-1);
  const latest = sessions[0];

  return [
    section("Task", [
      ["ref", taskRef(task.id)],
      ["title", task.title],
      ["kind", task.kind],
      ["status", task.status],
      ["lane", LANE_META[lane].word],
      [
        "project",
        task.project_id ? store.getProject(task.project_id)?.name : null,
      ],
      [
        "priority",
        task.priority_pinned ? `${task.priority} (set by you)` : task.priority,
      ],
      ["waiting on", task.waiting_on],
      ["story", config ? storyWords(store, config, task) : null],
      ["remind", when(task.remind_at, now)],
      ...store
        .timersForTask(task.id)
        .filter((t) => t.kind !== TimerKind.remind)
        .map((t): [string, string] => [timerRef(t.id), timerLine(t, now)]),
      ["created", when(task.created_at, now)],
      ["updated", when(task.updated_at, now)],
      [
        "closed",
        task.closed_at
          ? `${when(task.closed_at, now)} by ${task.closed_by ?? "?"}`
          : null,
      ],
    ]),
    section("Source", [
      ["channel", task.channel],
      ["repo", task.repo],
      ["url", task.url],
      ["thread", task.thread_key],
      ["triage", task.triage_reason],
      ["messages", messages.length || null],
      [
        "last heard",
        last ? `${last.author_name}, ${when(last.received_at, now)}` : null,
      ],
    ]),
    section("Agent", [
      ["state", task.agent_state === "none" ? null : task.agent_state],
      ["says", task.agent_says],
      ["queued", task.queue_reason],
      ["turns", turns.length || null],
      ["sessions", sessions.length || null],
      ["session", latest?.id],
      ["session kind", latest?.kind],
      ["cwd", latest?.cwd],
      ["last tool", latest?.last_tool],
      ["started", when(latest?.started_at ?? null, now)],
      ["ended", when(latest?.ended_at ?? null, now)],
      ["work dir", existsSync(work) ? work : null],
      ["files made", files.size || null],
    ]),
  ].filter((s) => s.rows.length > 0);
}

export function itemInfo(
  store: Store,
  item: RailItem,
  now = new Date(),
  config?: RikerConfig,
): InfoSection[] {
  switch (item.type) {
    case "task": {
      const fresh = store.getTask(item.task.id) ?? item.task;
      return taskSections(store, fresh, item.lane, now, config);
    }
    case "project": {
      const fresh = store.getProject(item.project.id) ?? item.project;
      return [
        section("Project", [
          ["name", item.project.name],
          ["id", String(item.project.id)],
          ["tmux session", item.project.tmux_session],
          ["repos", item.repos.join(", ") || null],
          ["open tasks", String(item.open)],
          ["working", item.working ? String(item.working) : null],
          [
            "solo",
            item.project.solo ? "yes: archived when its task is done" : null,
          ],
          ["plan", planCounts(store, fresh) ?? "none: a bucket of tasks"],
          ["created", when(item.project.created_at, now)],
        ]),
        section("Brief", [
          [
            "from before plans",
            fresh.brief ? `${fresh.brief}\n(p,e drops it)` : null,
          ],
        ]),
        ...(config ? [journalSection(store, config, fresh)] : []),
      ].filter((s) => s.rows.length > 0);
    }
    case "pr": {
      const pr = item.mine;
      return [
        section("Pull request", [
          ["PR", `${pr.repo}#${pr.number}`],
          ["title", pr.title],
          ["url", pr.url],
          ["branch", pr.branch],
          ["opened", when(pr.createdAt, now)],
          ["status", pr.status ? prLine(pr.status) : "not read yet"],
          ["task", "none has it: enter makes one"],
        ]),
      ];
    }
  }
}

export function infoTitle(item: RailItem): string {
  if (item.type === "task") {
    return `${taskRef(item.task.id)} · ${item.task.title}`;
  }
  if (item.type === "pr") {
    return `${item.mine.repo}#${item.mine.number} · ${item.mine.title}`;
  }
  return `Project ${item.project.name}`;
}
