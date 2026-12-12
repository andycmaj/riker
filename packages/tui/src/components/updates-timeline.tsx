// A work task's Updates tab: its turns as a timeline, newest first, under a
// heading per day. Each entry is a marker on a rail, who or what made it,
// its kind, and how long ago (core/timeline.ts), the turn's own words
// beneath. The marker's shape is the kind, its color the kind while the
// entry is recent; older entries dim so today's stand out. The times read
// the Riker context's clock, so they move on as it ticks.
//
// Only the newest answer shows whole; earlier ones fold to their first
// line. Space shows them all whole for that task, and a click on one's
// header opens just that one, both kept for the session.

import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { useTheme, type ThemeColor } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { isClosed } from "@riker/core/rows";
import {
  headingAt,
  isRecent,
  newestFirst,
  relativeTime,
} from "@riker/core/timeline";
import { TurnRole, type TaskRow, type TurnRow } from "@riker/core/types";
import { ActionTurn, AgentTurn, RunMeta } from "./chat-turn";
import { Commands } from "../commands";
import { CHANNEL_WORD, KeyHints, onPress, useKeyFor } from "./ui";

const BOLD = 1;

// Each kind's mark on the rail.
const MARK: Record<TurnRole, string> = {
  [TurnRole.incoming]: "◆",
  [TurnRole.you]: "●",
  [TurnRole.trigger]: "·",
  [TurnRole.agent]: "●",
  [TurnRole.action]: "◇",
};

const FAILED_MARK = "✕";

const [earlierWhole, setEarlierWhole] = createSignal<ReadonlySet<number>>(
  new Set(),
);
const [opened, setOpened] = createSignal<ReadonlySet<number>>(new Set());

function toggled<T>(s: ReadonlySet<T>, v: T): ReadonlySet<T> {
  const out = new Set(s);
  if (!out.delete(v)) {
    out.add(v);
  }
  return out;
}

// Every earlier answer on a task's Updates whole, or folded again.
export function toggleEarlier(taskId: number): void {
  setEarlierWhole((s) => toggled(s, taskId));
}

function toggleOpened(turnId: number): void {
  setOpened((s) => toggled(s, turnId));
}

export function UpdatesTimeline(props: {
  task: TaskRow;
  turns: TurnRow[];
  width: number;
}) {
  const theme = useTheme();
  const riker = useRiker();
  const ordered = createMemo(() => newestFirst(props.turns));
  const latestAgentId = createMemo(
    () => ordered().find((t) => t.role === TurnRole.agent)?.id ?? null,
  );
  const whole = () => earlierWhole().has(props.task.id);
  const earlier = createMemo(
    () =>
      ordered().filter(
        (t) => t.role === TurnRole.agent && t.id !== latestAgentId(),
      ).length,
  );
  const key = useKeyFor();
  return (
    <box flexDirection="column">
      <Show when={earlier() > 0 && key(Commands.CANVAS_UNFOLD)}>
        <box marginBottom={1}>
          <KeyHints
            hints={[
              [
                key(Commands.CANVAS_UNFOLD),
                whole()
                  ? "fold earlier answers"
                  : `show ${earlier()} earlier answer${earlier() === 1 ? "" : "s"} whole`,
              ],
            ]}
          />
        </box>
      </Show>
      <Show when={isClosed(props.task)}>
        <ClosedEntry task={props.task} />
      </Show>
      <For each={ordered()}>
        {(turn, i) => {
          const heading = () => headingAt(ordered(), i(), riker.now());
          return (
            <>
              <Show when={heading()}>
                <text
                  fg={theme.textMuted}
                  attributes={BOLD}
                  marginTop={i() === 0 ? 0 : 1}
                >
                  {heading() ?? ""}
                </text>
              </Show>
              <Entry
                turn={turn}
                recent={isRecent(ordered(), i(), riker.now())}
                latestAgent={turn.id === latestAgentId()}
                whole={whole() || opened().has(turn.id)}
                width={props.width}
              />
            </>
          );
        }}
      </For>
    </box>
  );
}

function Entry(props: {
  turn: TurnRow;
  recent: boolean;
  latestAgent: boolean;
  // An earlier answer the owner unfolded.
  whole: boolean;
  width: number;
}) {
  const theme = useTheme();
  const riker = useRiker();
  const t = () => props.turn;
  const failed = () => t().status === "failed";
  const running = () => t().status === "running";

  const kindColor = (): ThemeColor => {
    switch (t().role) {
      case TurnRole.incoming:
        return theme.secondary;
      case TurnRole.you:
        return theme.primary;
      case TurnRole.trigger:
        return theme.textMuted;
      case TurnRole.agent:
      case TurnRole.action:
        return theme.accent;
    }
  };
  const mark = () => {
    if (failed()) {
      return FAILED_MARK;
    }
    if (running()) {
      return riker.spinner();
    }
    return MARK[t().role];
  };
  const markColor = (): ThemeColor => {
    if (failed()) {
      return theme.error;
    }
    if (running()) {
      return theme.info;
    }
    return props.recent ? kindColor() : theme.textMuted;
  };
  const words = (): ThemeColor => (props.recent ? theme.text : theme.textMuted);

  const message = createMemo(() =>
    t().message_id ? riker.message(t().message_id!) : null,
  );
  // Who or what made it, and the kind of entry after it.
  const who = (): { name: string; kind: string } => {
    switch (t().role) {
      case TurnRole.incoming: {
        const m = message();
        return m
          ? {
              name: m.author_name,
              kind: `${CHANNEL_WORD[m.channel]} · ${m.title}`,
            }
          : { name: t().author || "message", kind: "message" };
      }
      case TurnRole.you:
        return { name: "You", kind: "" };
      case TurnRole.trigger:
        return { name: t().body, kind: "" };
      case TurnRole.agent:
        return { name: t().author || "agent", kind: "" };
      case TurnRole.action:
        return { name: t().about || t().author, kind: "action" };
    }
  };
  // Riker's own one-liners read as a note on the rail, never a name.
  const trigger = () => t().role === TurnRole.trigger;
  // An earlier answer: it folds, and its header opens or folds it.
  const foldable = () => t().role === TurnRole.agent && !props.latestAgent;

  return (
    <box flexDirection="column">
      <box
        flexDirection="row"
        justifyContent="space-between"
        onMouseDown={
          foldable() ? onPress(() => toggleOpened(t().id)) : undefined
        }
      >
        <text flexGrow={1} flexShrink={1} wrapMode="word">
          <span style={{ fg: markColor() }}>{mark()}</span>
          <span
            style={{
              fg: trigger() ? theme.textMuted : words(),
              attributes: props.recent && !trigger() ? BOLD : 0,
            }}
          >{` ${who().name}`}</span>
          <Show when={who().kind}>
            <span style={{ fg: theme.textMuted }}>{` · ${who().kind}`}</span>
          </Show>
          <Show
            when={t().role === TurnRole.agent || t().role === TurnRole.action}
          >
            <span style={{ fg: theme.textMuted }}>{" · "}</span>
            <RunMeta
              turn={t()}
              verb={t().role === TurnRole.agent ? "working" : "running"}
              steps={t().role === TurnRole.agent}
            />
          </Show>
          <Show when={foldable()}>
            <span style={{ fg: theme.textMuted }}>
              {props.whole ? " ▾" : " ▸"}
            </span>
          </Show>
        </text>
        <text fg={props.recent ? theme.text : theme.textMuted} flexShrink={0}>
          {` ${relativeTime(t().started_at, riker.now())}`}
        </text>
      </box>
      <box
        flexDirection="column"
        border={["left"]}
        borderStyle="single"
        borderColor={theme.borderSubtle}
        paddingLeft={2}
        paddingBottom={1}
      >
        <Switch>
          <Match
            when={t().role === TurnRole.you || t().role === TurnRole.incoming}
          >
            <text fg={words()} wrapMode="word">
              {t().body}
            </text>
          </Match>
          <Match when={t().role === TurnRole.agent}>
            <AgentTurn
              turn={t()}
              latest={props.latestAgent || props.whole}
              width={props.width - 3}
              bare
            />
          </Match>
          <Match when={t().role === TurnRole.action}>
            <ActionTurn turn={t()} width={props.width - 3} bare />
          </Match>
        </Switch>
      </box>
    </box>
  );
}

// What closed it, who and when, on top as the newest thing that happened:
// a dropped task is off the rail, so this is where the owner learns how it
// got there.
function ClosedEntry(props: { task: TaskRow }) {
  const theme = useTheme();
  const riker = useRiker();
  const by = () => (props.task.closed_by ? ` by ${props.task.closed_by}` : "");
  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.textMuted} flexGrow={1} flexShrink={1}>
          {`■ ${props.task.status}${by()}`}
        </text>
        <Show when={props.task.closed_at}>
          <text fg={theme.text} flexShrink={0}>
            {` ${relativeTime(props.task.closed_at ?? "", riker.now())}`}
          </text>
        </Show>
      </box>
      <box
        border={["left"]}
        borderStyle="single"
        borderColor={theme.borderSubtle}
        paddingBottom={1}
      />
    </box>
  );
}
