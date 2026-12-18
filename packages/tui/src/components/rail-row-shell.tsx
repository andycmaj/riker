// What every rail row shares: the two-line layout (bar, mark, title, ref;
// bar, chip, sub line; the detail between them when there is one), or one line
// for a row nested under a task's (bar, mark, title, its chip in parens),
// and what a task's row says of where it stands. Each kind of row (rail.tsx's RailRow, ReviewRailRow, WinRailRow) works out its
// own RowView and draws it here.

import { createMemo, For, Show, type Accessor } from "solid-js";
import {
  contrastingForeground,
  truncate,
  type Theme,
  type ThemeColor,
} from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { Lane, LANE_META } from "@riker/core/lanes";
import { ageLabel, TAG_MARK, type RailItem } from "@riker/core/rail";
import { prQueueWord } from "@riker/core/pr";
import { actionRailWord, taskRef } from "@riker/core/rows";
import { AgentState, TaskStatus, type Priority } from "@riker/core/types";
import { onPress, priorityColor, toneColor, useLaneMeta } from "./ui";

export const RAIL_WIDTH = 46;
// A task under its project's row sits this much further in.
export const NEST = 2;

export type TaskItem = Extract<RailItem, { type: "task" }>;

// How a row reads. A PR's row shows its chip in the chip's color, then sub.
export interface RowView {
  bar: ThemeColor;
  bar2: ThemeColor;
  mark: string;
  markColor: ThemeColor;
  title: string;
  titleColor: ThemeColor;
  // Tag marks beside the title (★ Win), where the row's place
  // does not already say it.
  tags?: string;
  // Theirs when not the tag color (a project's manager mark).
  tagColor?: ThemeColor;
  // A mark beside the title for priority, so it never rests on color alone.
  prio?: { mark: string; color: ThemeColor };
  sub: string;
  // The task's ref, at the title line's end. The owner names tasks by it,
  // so the title is cut to make room and the ref never is.
  ref?: string;
  chip?: { text: string; color: ThemeColor } | null;
  // Several words on the sub line, each in its own color (a PR lens row's
  // CI and review), ahead of sub; in place of chip.
  words?: { text: string; color: ThemeColor }[];
  // One line: the title then the chip, `(chip)`, and no sub line.
  oneLine?: boolean;
  // A line between the title and the sub line: what the row's lane mark
  // cannot say (who blocks it, why its agent stopped, the guide's stage).
  detail?: { text: string; color: ThemeColor };
}

// Two cells for urgent: ‼ is drawn as a wide emoji by some terminals.
export const PRIORITY_MARK: Record<Priority, string> = {
  urgent: "!!",
  important: "!",
  regular: "",
};

export interface RowProps {
  item: RailItem;
  onPress: () => void;
  nested: boolean;
  cursor: boolean;
  onTable: boolean;
  twin: boolean;
  focused: boolean;
  // A blank line under it: none between a task's row and the rows nested
  // under it, so they read as one block.
  gapAfter: boolean;
  theme: Theme;
}

// A row with nothing to say: what a row component shows for an item that
// is not its kind, in the moment before the rail swaps it for the right one.
export function blankView(theme: Theme): RowView {
  const muted = theme.borderSubtle ?? theme.textMuted;
  return {
    bar: muted,
    bar2: muted,
    mark: " ",
    markColor: muted,
    title: "",
    titleColor: muted,
    sub: "",
  };
}

// What a task's row says of where it stands, whichever row draws it: its
// bars, mark, priority and tags, its age, and the word for its lane (or
// the action or start running on it). `busy` is when that word is an
// action or start. `detail` is the line under the task row's title: its next
// step where one is known, else the word when it says more than the lane's
// mark does; null leaves it two lines.
export interface TaskStanding {
  view: Omit<RowView, "title" | "sub">;
  age: string;
  word: string;
  busy: boolean;
  detail: string | null;
}

interface TaskWord {
  word: string;
  busy: boolean;
  detail: string | null;
  acting: ReturnType<typeof actionRailWord>;
  starting: boolean;
}

// Where the work rests until someone takes its next step. Not where an agent
// moves it on, nor where the lane's own word is the step (send it, close it).
const NEXT_LANES: ReadonlySet<Lane> = new Set([
  Lane.ready,
  Lane.review,
  Lane.idle,
  Lane.stopped,
  Lane.asked,
  Lane.yours,
  Lane.theirs,
]);

// The word a task's row says, without drawing it: the rail reads `detail`
// to know which rows take three lines.
export function useTaskWord(): (item: TaskItem) => TaskWord {
  const riker = useRiker();
  // The one fact its lane is about that outranks its next step: which tasks
  // block it, that its agent failed, that its idle agent committed with no
  // done, that it landed while its agent works.
  const laneFact = (item: TaskItem): string | null => {
    if (item.lane === Lane.blocked) {
      const by = riker.blockers(item.task.id);
      if (by.length) {
        return `blocked by ${by.map(taskRef).join(", ")}`;
      }
    }
    if (item.lane === Lane.stopped) {
      const why = riker.latestSession(item.task.id)?.end_reason;
      if (why?.startsWith("failed")) {
        return `stopped: ${why}`;
      }
    }
    // Its turn ended on commits nothing wrote up: likely finished, but with
    // no done its plan's manager hears no write-up until the session ends.
    if (
      item.lane === Lane.idle &&
      (riker.latestSession(item.task.id)?.unwritten_commits ?? 0) > 0
    ) {
      return "finished? no done yet";
    }
    // Working outranks merged (an agent that landed its branch is often
    // still writing its note), so the word carries the merge.
    if (item.lane === Lane.working && item.task.merged_at) {
      return "merged, agent working";
    }
    // What a reviewer said: changes asked, a comment, an approval with
    // notes left open.
    if (item.lane === Lane.feedback && item.feedback) {
      return item.feedback;
    }
    // Past review: its PR waits in GitHub's merge queue, or was put out.
    if (item.lane === Lane.review) {
      const queued = prQueueWord(item.prStatus ?? null);
      if (queued) {
        return queued;
      }
    }
    return null;
  };
  // What the task wants next: its agent's question while it waits on you,
  // else the step its write-up, notes or last turn name (core/next-step.ts).
  const nextStep = (item: TaskItem): string | null => {
    if (item.lane === Lane.waiting) {
      return item.task.agent_says?.replace(/\s+/g, " ").trim() || null;
    }
    return NEXT_LANES.has(item.lane)
      ? (riker.nextSteps().get(item.task.id) ?? null)
      : null;
  };
  const laneWord = (item: TaskItem) => {
    if (item.lane === Lane.stopped) {
      const why = riker.latestSession(item.task.id)?.end_reason;
      if (why) {
        return `stopped: ${why}`;
      }
    }
    // What review means here: read what it closed, or close it yourself.
    if (item.lane === Lane.ready) {
      return item.task.status === TaskStatus.done
        ? "ready: its agent closed it"
        : "ready: yours to close";
    }
    return LANE_META[item.lane].word;
  };
  return (item) => {
    // A task action running on it (the guide) says where it is, in
    // place of its lane's word; then, for a while, that it ended.
    const acting = actionRailWord(riker.actionTurn(item.task.id), riker.now());
    // A start in flight says so until the agent is up: nothing else on
    // the row moves yet, and a second s would be refused.
    const starting = riker.isStarting(item.task.id);
    const fact = starting
      ? "starting agent…"
      : acting
        ? acting.text
        : item.slipped
          ? "slipped"
          : laneFact(item);
    const word = fact ?? laneWord(item);
    const next = fact === null ? nextStep(item) : null;
    return {
      word,
      busy: Boolean(acting || starting),
      detail: next ?? (word === LANE_META[item.lane].word ? null : word),
      acting,
      starting,
    };
  };
}

export function useTaskStanding(): (
  item: TaskItem,
  theme: Theme,
) => TaskStanding {
  const riker = useRiker();
  const metaOf = useLaneMeta();
  const wordOf = useTaskWord();
  return (item, theme) => {
    const now = riker.now();
    const meta = metaOf(item.lane);
    const working =
      item.task.agent_state === AgentState.working &&
      item.lane === Lane.working;
    const { word, busy, detail, acting, starting } = wordOf(item);
    const age =
      item.lane === Lane.later && item.task.remind_at
        ? ageLabel(item.task.remind_at, now)
        : ageLabel(item.at, now);
    const markColor = acting?.failed
      ? theme.error
      : toneColor(theme, meta.tone);
    return {
      view: {
        bar: item.slipped ? theme.error : toneColor(theme, meta.tone),
        bar2:
          priorityColor(theme, item.priority) ??
          theme.borderSubtle ??
          theme.textMuted,
        mark:
          working || starting || acting?.running ? riker.spinner() : meta.mark,
        markColor,
        titleColor: item.priority === "urgent" ? theme.error : theme.text,
        prio: PRIORITY_MARK[item.priority]
          ? {
              mark: PRIORITY_MARK[item.priority],
              color: priorityColor(theme, item.priority),
            }
          : undefined,
        tags: item.tags.map((t) => TAG_MARK[t]).join(""),
        detail: detail
          ? { text: detail, color: item.slipped ? theme.error : markColor }
          : undefined,
      },
      age,
      word,
      busy,
      detail,
    };
  };
}

// A task row's sub line: its ref first, which the owner names tasks by, so
// a cut line keeps it, then its age and where it came from.
export function taskSub(id: number, rest: string[]): string {
  return [taskRef(id), ...rest].filter(Boolean).join(" ");
}

// The highlight is the cursor while the rail has focus, and the selected row
// while it does not (tilt-tui's focused/unfocused selection). The selected
// row carries a ▸ in the gutter, beside its mark rather than in
// place of it: the task you are on is the one whose lane you want to see
// move. The selected task's other row (a Win or a Due task is listed
// twice) carries a dim ▹: the same task.
export function RailRowShell(
  props: RowProps & { view: RowView; indent: number },
) {
  const theme = () => props.theme;
  const view = () => props.view;
  // A memo: props.cursor reads the rail's cursor, so as a plain accessor
  // every row's texts would be written again on each j/k.
  const lit = createMemo(() => (props.focused ? props.cursor : props.onTable));
  const selFg = () =>
    contrastingForeground(props.focused ? theme().primary : theme().secondary);
  const bg = () =>
    lit() ? (props.focused ? theme().primary : theme().secondary) : undefined;
  const subWidth = () => RAIL_WIDTH - 7 - props.indent;
  const titleRoom = () =>
    RAIL_WIDTH -
    9 -
    props.indent -
    (view().tags ? (view().tags ?? "").length + 1 : 0) -
    (view().prio ? (view().prio?.mark.length ?? 0) + 1 : 0) -
    // The ref, the gap before it and its margin off the scrollbar.
    (view().ref ? (view().ref ?? "").length + 2 : 0);
  // On one line the chip follows the title, which is cut first.
  const chipText = () => {
    const chip = view().oneLine ? view().chip : null;
    return chip ? ` (${chip.text})` : "";
  };

  return (
    <box
      flexDirection="row"
      marginLeft={props.indent}
      marginBottom={props.gapAfter ? 1 : 0}
      onMouseDown={onPress(() => props.onPress())}
    >
      <text fg={props.onTable ? theme().accent : theme().textMuted}>
        {props.onTable ? "▸" : props.twin ? "▹" : " "}
      </text>
      <box flexDirection="column" flexGrow={1} backgroundColor={bg()}>
        <box flexDirection="row" gap={1}>
          <text bg={view().bar}> </text>
          <text fg={lit() ? selFg() : view().markColor}>{view().mark}</text>
          <Show when={view().prio}>
            {(prio: Accessor<{ mark: string; color: ThemeColor }>) => (
              <text fg={lit() ? selFg() : prio().color}>{prio().mark}</text>
            )}
          </Show>
          <Show when={view().tags}>
            <text fg={lit() ? selFg() : (view().tagColor ?? theme().warning)}>
              {view().tags}
            </text>
          </Show>
          <text
            fg={lit() ? selFg() : view().titleColor}
            attributes={lit() ? 1 : 0}
          >
            <span>
              {truncate(
                view().title,
                Math.max(1, titleRoom() - chipText().length),
              )}
            </span>
            <span
              style={{
                fg: lit() ? selFg() : (view().chip?.color ?? theme().textMuted),
              }}
            >
              {chipText()}
            </span>
          </text>
          <Show when={view().ref}>
            <box flexGrow={1} />
            <text fg={lit() ? selFg() : theme().textMuted} marginRight={1}>
              {view().ref}
            </text>
          </Show>
        </box>
        {/* Under the title, in the lane's color, its bar the title's. */}
        <Show when={!view().oneLine && view().detail}>
          {(detail: Accessor<{ text: string; color: ThemeColor }>) => (
            <box flexDirection="row" gap={1}>
              <text bg={view().bar}> </text>
              <text fg={lit() ? selFg() : detail().color}>
                {truncate(detail().text, subWidth())}
              </text>
            </box>
          )}
        </Show>
        <Show when={!view().oneLine}>
          <box flexDirection="row" gap={1}>
            <text bg={view().bar2}> </text>
            <Show
              when={!view().words}
              fallback={
                <SubWords
                  view={view()}
                  lit={lit()}
                  selFg={selFg()}
                  theme={theme()}
                  width={subWidth()}
                />
              }
            >
              <Show
                when={view().chip}
                fallback={
                  <text fg={lit() ? selFg() : theme().textMuted}>
                    {truncate(view().sub, subWidth())}
                  </text>
                }
              >
                {(chip: Accessor<{ text: string; color: ThemeColor }>) => (
                  <text fg={lit() ? selFg() : theme().textMuted}>
                    <span style={{ fg: lit() ? selFg() : chip().color }}>
                      {chip().text}
                    </span>
                    <span>
                      {(() => {
                        const room = Math.max(
                          0,
                          subWidth() - chip().text.length,
                        );
                        return truncate(
                          view().sub ? ` · ${view().sub}` : "",
                          room,
                        );
                      })()}
                    </span>
                  </text>
                )}
              </Show>
            </Show>
          </box>
        </Show>
      </box>
    </box>
  );
}

// The sub line as colored words, then sub, cut at the rail's width.
function SubWords(props: {
  view: RowView;
  lit: boolean;
  selFg: ThemeColor;
  theme: Theme;
  width: number;
}) {
  const parts = () => {
    let room = props.width;
    const out: { text: string; color: ThemeColor }[] = [];
    const all = [
      ...(props.view.words ?? []),
      ...(props.view.sub
        ? [{ text: props.view.sub, color: props.theme.textMuted }]
        : []),
    ];
    all.forEach((w, i) => {
      if (room <= 0) {
        return;
      }
      const text = truncate(i === 0 ? w.text : ` · ${w.text}`, room);
      room -= text.length;
      if (text) {
        out.push({ text, color: w.color });
      }
    });
    return out;
  };
  return (
    <text fg={props.lit ? props.selFg : props.theme.textMuted}>
      <For each={parts()}>
        {(p) => (
          <span style={{ fg: props.lit ? props.selFg : p.color }}>
            {p.text}
          </span>
        )}
      </For>
    </text>
  );
}
