// A conversation's log as Q/A cards (core/qa-cards.ts): Home's and a project
// manager's. A card is ghdash's feed card: a heavy left rule in the pane's
// color, the accent's on the cursor's card. Open, it reads like a text
// thread: the question in a bubble on the left, each answer in one on the
// right, Riker's notes centered. Folded, it is the question's first line and
// the answer's, on the same sides. The cursor and the owner's folds live
// here, per task, for the session.

import {
  createMemo,
  createSignal,
  For,
  Show,
  type Accessor,
  type JSX,
} from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import { truncate, useTheme } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import {
  answerLine,
  cardOpen,
  cursorIndex,
  firstLine,
  moveCursor,
  qaCards,
  type QaCard,
} from "@riker/core/qa-cards";
import {
  Kind,
  TurnRole,
  TurnStatus,
  type TaskRow,
  type TurnRow,
} from "@riker/core/types";
import { ChatTurn } from "./chat-turn";
import { CHANNEL_WORD, clock, dayClock } from "./ui";

// The tasks whose chat is a conversation, read as cards.
export function talksInCards(task: Pick<TaskRow, "kind">): boolean {
  return task.kind === Kind.home || task.kind === Kind.manager;
}

interface LogState {
  cursor: number | null;
  folds: ReadonlyMap<number, boolean>;
}

const FRESH: LogState = { cursor: null, folds: new Map() };

export type QaLog = ReturnType<typeof createQaLog>;

// One per Canvas. `scroll` is the scrollbox the cards sit in.
export function createQaLog(scroll: () => ScrollBoxRenderable | undefined) {
  const riker = useRiker();
  const [logs, setLogs] = createSignal<ReadonlyMap<number, LogState>>(
    new Map(),
  );
  const state = (taskId: number) => logs().get(taskId) ?? FRESH;
  const put = (taskId: number, next: LogState) =>
    setLogs((all) => new Map(all).set(taskId, next));
  const cards = (taskId: number) => qaCards(riker.turns(taskId));

  // After the frame that lays the card out, so an opened card's height is
  // known.
  const reveal = (taskId: number) => {
    const list = cards(taskId);
    const card = list[cursorIndex(list, state(taskId).cursor)];
    if (card) {
      setTimeout(() => scroll()?.scrollChildIntoView(cardId(card)), 0);
    }
  };

  return {
    cursor: (taskId: number) => state(taskId).cursor,
    folds: (taskId: number) => state(taskId).folds,
    move: (taskId: number, step: number) => {
      const s = state(taskId);
      put(taskId, { ...s, cursor: moveCursor(cards(taskId), s.cursor, step) });
      reveal(taskId);
    },
    first: (taskId: number) => {
      const list = cards(taskId);
      const s = state(taskId);
      put(taskId, {
        ...s,
        cursor: list.length > 1 ? list[0].key : null,
      });
      reveal(taskId);
    },
    last: (taskId: number) => {
      put(taskId, { ...state(taskId), cursor: null });
      reveal(taskId);
    },
    toggle: (taskId: number) => {
      const list = cards(taskId);
      const s = state(taskId);
      const at = cursorIndex(list, s.cursor);
      const card = list[at];
      if (!card) {
        return false;
      }
      const folds = new Map(s.folds);
      folds.set(card.key, !cardOpen(list, at, s.folds));
      put(taskId, { ...s, folds });
      reveal(taskId);
    },
  };
}

function cardId(card: QaCard): string {
  return `qa-${card.key}`;
}

export function QaCards(props: {
  task: TaskRow;
  turns: TurnRow[];
  log: QaLog;
  width: number;
}) {
  const cards = createMemo(() => qaCards(props.turns));
  const latestAgentId = createMemo(
    () =>
      [...props.turns].reverse().find((t) => t.role === TurnRole.agent)?.id ??
      null,
  );
  const at = () => cursorIndex(cards(), props.log.cursor(props.task.id));
  return (
    <For each={cards()}>
      {(card, i) => (
        <QaCardView
          card={card}
          open={cardOpen(cards(), i(), props.log.folds(props.task.id))}
          selected={i() === at()}
          latestAgentId={latestAgentId()}
          width={props.width}
        />
      )}
    </For>
  );
}

function QaCardView(props: {
  card: QaCard;
  open: boolean;
  selected: boolean;
  latestAgentId: number | null;
  width: number;
}) {
  const theme = useTheme();
  const riker = useRiker();
  // The card's border and padding take 4 columns.
  const inner = () => Math.max(20, props.width - 4);
  const bubble = () => Math.max(20, Math.floor(inner() * BUBBLE_SHARE));
  const ask = () => props.card.ask;
  const who = (t: TurnRow) => {
    if (t.role === TurnRole.you) {
      return "You";
    }
    const m = t.message_id ? riker.message(t.message_id) : null;
    return m ? `${CHANNEL_WORD[m.channel]} · ${m.author_name}` : t.author;
  };
  const askColor = (t: TurnRow) =>
    t.role === TurnRole.you ? theme.primary : theme.secondary;
  return (
    <box
      id={cardId(props.card)}
      flexDirection="column"
      marginBottom={1}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={props.open ? 1 : 0}
      border={["left"]}
      borderStyle="heavy"
      borderColor={props.selected ? theme.primary : theme.contentPane}
      backgroundColor={theme.contentPane}
    >
      <Show
        when={props.open}
        fallback={
          <>
            <Show when={ask()}>
              {(a: Accessor<TurnRow>) => (
                <text>
                  <span style={{ fg: theme.textMuted }}>▸ </span>
                  <span style={{ fg: theme.text }}>
                    {truncate(firstLine(a().body), bubble())}
                  </span>
                </text>
              )}
            </Show>
            <box flexDirection="row" justifyContent="flex-end">
              <text fg={theme.textMuted}>
                {truncate(answerLine(props.card), bubble())}
              </text>
            </box>
          </>
        }
      >
        <Show when={ask()}>
          {(a: Accessor<TurnRow>) => (
            <Bubble side="left" color={askColor(a())} max={bubble()}>
              <text>
                <span style={{ fg: theme.textMuted }}>▾ </span>
                <span
                  style={{ fg: askColor(a()) }}
                >{`${who(a())} · ${dayClock(a().started_at, riker.now())}`}</span>
              </text>
              <text fg={theme.text} wrapMode="word">
                {a().body}
              </text>
            </Bubble>
          )}
        </Show>
        <For each={props.card.answers}>
          {(turn) => (
            <Show
              when={turn.role !== TurnRole.trigger}
              fallback={
                <box flexDirection="row" justifyContent="center">
                  <text fg={theme.textMuted} wrapMode="word">
                    {`· ${turn.body} · ${clock(turn.started_at)}`}
                  </text>
                </box>
              }
            >
              <Bubble side="right" color={theme.accent} max={bubble()}>
                <ChatTurn
                  turn={turn}
                  latestAgent={turn.id === props.latestAgentId}
                  width={fitWidth(turn, bubble() - BUBBLE_FRAME)}
                  flush
                />
              </Bubble>
            </Show>
          )}
        </For>
      </Show>
    </box>
  );
}

// How much of the card a bubble may take, so each side's line shows.
const BUBBLE_SHARE = 0.8;
// A bubble's rule and padding.
const BUBBLE_FRAME = 3;

// A message bubble: the owner's on the left, Riker's on the right, each as
// wide as its words up to `max`, with a rule on its outer side.
function Bubble(props: {
  side: "left" | "right";
  color: string | undefined;
  max: number;
  children: JSX.Element;
}) {
  const theme = useTheme();
  return (
    <box
      flexDirection="column"
      alignSelf={props.side === "left" ? "flex-start" : "flex-end"}
      maxWidth={props.max}
      marginBottom={1}
      paddingLeft={1}
      paddingRight={1}
      border={[props.side]}
      borderStyle="heavy"
      borderColor={props.color}
      backgroundColor={theme.background}
    >
      {props.children}
    </box>
  );
}

// Riker's answer sized to its longest line, so a short one makes a small
// bubble; Markdown lays out at the width it is given.
function fitWidth(turn: TurnRow, max: number): number {
  const text =
    turn.status === TurnStatus.running ? "" : (turn.did ?? turn.body);
  const longest = Math.max(0, ...text.split("\n").map((l) => l.length));
  // The header (who, when, how long) needs about this much.
  return Math.min(max, Math.max(MIN_ANSWER, longest + 4));
}

const MIN_ANSWER = 36;
