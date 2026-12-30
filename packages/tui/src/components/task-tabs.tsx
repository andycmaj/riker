// A work task's Canvas when no terminal is over it, or when the owner went
// to a tab over its live agent: its brief, its notes and its updates as
// three tabs (g,b g,n g,u), drawn like the Board's. The status
// lines stay above them in the task's header. Home, a project's manager and
// a System task are conversations and keep their plain chat (canvas.tsx).
//
// The tab picked is kept per task for the session; a task not yet picked
// opens on Updates once anything has happened on it, else on its Brief.

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  Show,
} from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import { contrastingForeground, useTheme } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { noteRef } from "@riker/core/task-notes";
import { isClosed, taskRef } from "@riker/core/rows";
import { Kind, TurnRole, type TaskRow, type TurnRow } from "@riker/core/types";
import { UpdatesTimeline } from "./updates-timeline";
import { Commands } from "../commands";
import { dayClock, keepUnchanged, KeyHints, onPress, useKeyFor } from "./ui";

export const TaskTab = {
  brief: "brief",
  notes: "notes",
  updates: "updates",
} as const;
export type TaskTab = (typeof TaskTab)[keyof typeof TaskTab];

// In key order: g,b g,n g,u.
export const TASK_TABS: readonly {
  tab: TaskTab;
  label: string;
  cmd: string;
}[] = [
  { tab: TaskTab.brief, label: "Brief", cmd: Commands.CANVAS_TAB_1 },
  { tab: TaskTab.notes, label: "Notes", cmd: Commands.CANVAS_TAB_2 },
  { tab: TaskTab.updates, label: "Updates", cmd: Commands.CANVAS_TAB_3 },
];

// Work, not a conversation: the tasks whose Canvas is tabbed.
export function hasTabs(task: Pick<TaskRow, "kind">): boolean {
  return (
    task.kind !== Kind.home &&
    task.kind !== Kind.manager &&
    task.kind !== Kind.system
  );
}

// Riker's own lines ("Made by assistant") are not news on their own.
export function defaultTab(started: boolean, turns: TurnRow[]): TaskTab {
  return started || turns.some((t) => t.role !== TurnRole.trigger)
    ? TaskTab.updates
    : TaskTab.brief;
}

const [picked, setPicked] = createSignal<ReadonlyMap<number, TaskTab>>(
  new Map(),
);

export function pickTab(taskId: number, tab: TaskTab): void {
  setPicked((m) => new Map(m).set(taskId, tab));
}

// Tasks whose tabs cover their live agent's terminal: the owner went to a
// tab while it ran. Going to the Canvas (g,a) brings the agent back.
const [overAgent, setOverAgent] = createSignal<ReadonlySet<number>>(new Set());

// A tab the owner went to: shown even over a live agent.
export function goToTab(taskId: number, tab: TaskTab): void {
  pickTab(taskId, tab);
  setOverAgent((s) => new Set(s).add(taskId));
}

export function showAgent(taskId: number): void {
  setOverAgent((s) => {
    const out = new Set(s);
    out.delete(taskId);
    return out;
  });
}

// Back to no tab picked and no tab over an agent. Tests share one process,
// so one that leaves a tab picked would change what the next one sees.
export function resetTaskTabs(): void {
  setPicked(new Map<number, TaskTab>());
  setOverAgent(new Set<number>());
}

export function tabsOverAgent(taskId: number): boolean {
  return overAgent().has(taskId);
}

export function pickedTab(taskId: number): TaskTab | undefined {
  return picked().get(taskId);
}

// The tab a task's Canvas shows now.
export function tabFor(
  riker: ReturnType<typeof useRiker>,
  taskId: number,
): TaskTab {
  return (
    pickedTab(taskId) ??
    defaultTab(!riker.briefEditable(taskId), riker.turns(taskId))
  );
}

export function useTaskTab(task: () => TaskRow): () => TaskTab {
  const riker = useRiker();
  return () => tabFor(riker, task().id);
}

export function TaskTabs(props: {
  task: TaskRow;
  width: number;
  scrollRef: (r: ScrollBoxRenderable) => void;
  // The task's agent runs under the tabs: the bar offers it back.
  agent?: boolean;
}) {
  const riker = useRiker();
  const theme = useTheme();
  const tab = useTaskTab(() => props.task);
  let scroll: ScrollBoxRenderable | undefined;

  const turns = createMemo((prev?: TurnRow[]) =>
    keepUnchanged(prev, riker.turns(props.task.id)),
  );
  const editable = createMemo(() => riker.briefEditable(props.task.id));
  // A plan step's brief is its file: read again when the task's turns move
  // (each rewrite leaves one).
  const step = createMemo(() => {
    turns();
    return riker.desk.stepBrief(props.task.id);
  });
  const notes = createMemo(() => noteLines(riker, props.task.id));
  const counts = (t: TaskTab): number | null =>
    t === TaskTab.notes
      ? notes().length || null
      : t === TaskTab.updates
        ? turns().length || null
        : null;

  // The Brief and Notes read from the top. The Updates read as the chat
  // does: they open at the newest, at the bottom, and stay there as turns
  // come in unless the owner scrolled up.
  const updates = () => tab() === TaskTab.updates;
  createEffect(
    on([() => props.task.id, tab], () =>
      queueMicrotask(() =>
        scroll?.scrollTo(updates() ? scroll.scrollHeight : 0),
      ),
    ),
  );

  const key = useKeyFor();
  const hint = createMemo((): [string, string][] => {
    const t = props.task;
    const coding = t.kind === Kind.coding;
    if (isClosed(t)) {
      return coding
        ? [[key(Commands.REOPEN), "reopen"]]
        : [
            [key(Commands.REOPEN), "reopen"],
            [key(Commands.TYPE), "type: reopens it too"],
          ];
    }
    const edit: [string, string][] =
      editable() || step()
        ? [[key(Commands.EDIT_BRIEF), "edit the brief"]]
        : [];
    if (coding) {
      return [
        [key(Commands.START), "start the coding agent"],
        ...edit,
        [key(Commands.DONE), "mark done"],
      ];
    }
    if (t.kind === Kind.task) {
      return [
        [key(Commands.START), "hand it to an agent"],
        ...edit,
        [key(Commands.DONE), "mark done"],
        [key(Commands.REMIND), "later"],
      ];
    }
    return [
      [key(Commands.TYPE), "type to the agent"],
      [key(Commands.START), "run it again"],
      [key(Commands.DONE), "mark done"],
    ];
  });

  return (
    <>
      <box
        flexDirection="row"
        paddingLeft={2}
        paddingTop={1}
        gap={2}
        flexShrink={0}
      >
        <For each={TASK_TABS}>
          {(t) => {
            const on = () => tab() === t.tab;
            const count = () => counts(t.tab);
            return (
              <text
                fg={
                  on() ? contrastingForeground(theme.primary) : theme.textMuted
                }
                bg={on() ? theme.primary : undefined}
                onMouseDown={onPress(() => pickTab(props.task.id, t.tab))}
              >
                <span
                  style={{
                    fg: on()
                      ? contrastingForeground(theme.primary)
                      : theme.primary,
                  }}
                >{` ${key(t.cmd)} `}</span>
                {`${t.label}${count() ? ` ${count()}` : ""} `}
              </text>
            );
          }}
        </For>
        <Show when={props.agent}>
          <text
            fg={theme.textMuted}
            onMouseDown={onPress(() => showAgent(props.task.id))}
          >{` ${key(Commands.GOTO_CANVAS)} Agent `}</text>
        </Show>
      </box>
      <scrollbox
        ref={(r: ScrollBoxRenderable) => {
          scroll = r;
          props.scrollRef(r);
        }}
        flexGrow={1}
        flexBasis={0}
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
        stickyScroll={updates()}
        stickyStart={updates() ? "bottom" : undefined}
      >
        <Show when={tab() === TaskTab.brief && step()}>
          {(from: () => { file: string; text: string }) => (
            <>
              <text fg={theme.textMuted}>From the plan · {from().file}</text>
              <text wrapMode="word">{from().text}</text>
              <Show when={props.task.summary?.trim()}>
                <text fg={theme.textMuted} marginTop={1}>
                  Came from
                </text>
                <text wrapMode="word">{props.task.summary}</text>
              </Show>
            </>
          )}
        </Show>
        <Show when={tab() === TaskTab.brief && !step()}>
          <Show
            when={props.task.summary?.trim()}
            fallback={
              <text fg={theme.textMuted} wrapMode="word">
                {editable()
                  ? "No brief yet: e writes one."
                  : "No brief: the agent started from the chat."}
              </text>
            }
          >
            <text wrapMode="word">{props.task.summary ?? ""}</text>
          </Show>
          <Show when={!editable() && props.task.summary?.trim()}>
            <text fg={theme.textMuted} marginTop={1}>
              · the agent started from this brief
            </text>
          </Show>
        </Show>
        <Show when={tab() === TaskTab.notes}>
          <Show
            when={notes().length > 0}
            fallback={
              <text fg={theme.textMuted} wrapMode="word">
                No notes: what its agent posts on the handoff board, and what
                other agents leave for it, show here.
              </text>
            }
          >
            <For each={notes()}>
              {(n) => (
                <box flexDirection="column" marginBottom={1}>
                  <text fg={theme.secondary}>{n.head}</text>
                  <text wrapMode="word">{n.body}</text>
                </box>
              )}
            </For>
          </Show>
        </Show>
        <Show when={tab() === TaskTab.updates}>
          <Show
            when={turns().length > 0 || isClosed(props.task)}
            fallback={
              <text fg={theme.textMuted}>Nothing has happened here yet.</text>
            }
          >
            <UpdatesTimeline
              task={props.task}
              turns={turns()}
              width={props.width}
            />
          </Show>
        </Show>
        <box paddingLeft={1} marginTop={1}>
          <KeyHints hints={hint()} />
        </box>
      </scrollbox>
    </>
  );
}

// What closed it, who and when: a dropped task is off the rail, so this is
// where the owner learns how it got there and how to bring it back.
export function closedLine(task: TaskRow): string {
  const by = task.closed_by ? ` by ${task.closed_by}` : "";
  const at = task.closed_at ? ` ${dayClock(task.closed_at)}` : "";
  return `· ${task.status}${by}${at}`;
}

// The task's notes, oldest first: what other agents left for its agent
// (the palette takes one off), and what its own agent posted on the
// handoff board.
function noteLines(
  riker: ReturnType<typeof useRiker>,
  taskId: number,
): { at: string; head: string; body: string }[] {
  const now = riker.now();
  const left = riker.notesLeft(taskId).map((n) => ({
    at: n.created_at,
    head: `${noteRef(n.id)} for its agent · ${n.author} · ${dayClock(n.created_at, now)}`,
    body: n.body,
  }));
  const posted = riker
    .taskNotes(taskId)
    .filter((n) => n.removed_at === null)
    .map((n) => ({
      at: n.created_at,
      head: `${n.label} · ${n.author} · ${dayClock(n.created_at, now)}${n.for_task_id ? ` · left on ${taskRef(n.for_task_id)}` : ""}`,
      body: n.body,
    }));
  return [...left, ...posted].sort((a, b) => a.at.localeCompare(b.at));
}
