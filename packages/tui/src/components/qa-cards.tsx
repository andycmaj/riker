// A conversation's log as Q/A cards (core/qa-cards.ts): Home's and a project
// manager's. A card is ghdash's feed card: a heavy left rule in the pane's
// color, the accent's on the cursor's card. Folded, it is the question and
// one line of the answer; open, the question whole and its turns. The cursor
// and the owner's folds live here, per task, for the session.

import { createMemo, createSignal, For, Show, type Accessor } from "solid-js";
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
import { Kind, TurnRole, type TaskRow, type TurnRow } from "@riker/core/types";
import { ChatTurn } from "./chat-turn";
import { CHANNEL_WORD, dayClock } from "./ui";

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
  const inner = () => Math.max(20, props.width - 6);
  const ask = () => props.card.ask;
  const who = (t: TurnRow) => {
    if (t.role === TurnRole.you) {
      return "You";
    }
    const m = t.message_id ? riker.message(t.message_id) : null;
    return m ? `${CHANNEL_WORD[m.channel]} · ${m.author_name}` : t.author;
  };
  return (
    <box
      id={cardId(props.card)}
      flexDirection="column"
      marginBottom={1}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={props.open ? 1 : 0}
      paddingBottom={props.open ? 1 : 0}
      border={["left"]}
      borderStyle="heavy"
      borderColor={props.selected ? theme.primary : theme.contentPane}
      backgroundColor={theme.contentPane}
    >
      <Show when={ask()}>
        {(a: Accessor<TurnRow>) => (
          <>
            <text>
              <span style={{ fg: theme.textMuted }}>
                {props.open ? "▾ " : "▸ "}
              </span>
              <span
                style={{
                  fg:
                    a().role === TurnRole.you ? theme.primary : theme.secondary,
                }}
              >{`${who(a())} · ${dayClock(a().started_at, riker.now())}`}</span>
            </text>
            <Show
              when={props.open}
              fallback={
                <text fg={theme.text}>
                  {truncate(firstLine(a().body), inner())}
                </text>
              }
            >
              <text fg={theme.text} wrapMode="word">
                {a().body}
              </text>
            </Show>
          </>
        )}
      </Show>
      <Show
        when={props.open}
        fallback={
          <text fg={theme.textMuted}>
            {truncate(`  ${answerLine(props.card)}`, inner())}
          </text>
        }
      >
        <box flexDirection="column" marginTop={ask() ? 1 : 0}>
          <For each={props.card.answers}>
            {(turn) => (
              <ChatTurn
                turn={turn}
                latestAgent={turn.id === props.latestAgentId}
                width={props.width - 4}
              />
            )}
          </For>
        </box>
      </Show>
    </box>
  );
}
