// A conversation's log (Home's, a project manager's) as a text thread: each
// turn is its own card, in the theme's card background. What the owner typed
// or what came in sits on the left, each answer on the right, Riker's notes
// centered. Nothing folds: the whole log shows and scrolls.

import { createMemo, For, Match, Switch, type JSX } from "solid-js";
import { useTheme } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import {
  Kind,
  TurnRole,
  TurnStatus,
  type TaskRow,
  type TurnRow,
} from "@riker/core/types";
import { ChatTurn } from "./chat-turn";
import { CHANNEL_WORD, clock, dayClock } from "./ui";

// The tasks whose chat is a conversation, read as bubbles.
export function talksInBubbles(task: Pick<TaskRow, "kind">): boolean {
  return task.kind === Kind.home || task.kind === Kind.manager;
}

const ASKS: ReadonlySet<string> = new Set([TurnRole.you, TurnRole.incoming]);

export function ChatBubbles(props: { turns: TurnRow[]; width: number }) {
  const theme = useTheme();
  const riker = useRiker();
  const latestAgentId = createMemo(
    () =>
      [...props.turns].reverse().find((t) => t.role === TurnRole.agent)?.id ??
      null,
  );
  const bubble = () => Math.max(20, Math.floor(props.width * BUBBLE_SHARE));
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
    <For each={props.turns}>
      {(turn) => (
        <Switch
          fallback={
            <Bubble side="right" color={theme.accent} max={bubble()}>
              <ChatTurn
                turn={turn}
                latestAgent={turn.id === latestAgentId()}
                width={fitWidth(turn, bubble() - BUBBLE_FRAME)}
                flush
              />
            </Bubble>
          }
        >
          <Match when={ASKS.has(turn.role)}>
            <Bubble side="left" color={askColor(turn)} max={bubble()}>
              {/* One text for header and words: in a long log opentui can lay
                  two sibling texts on the same row, words over the header. */}
              <text fg={theme.text} wrapMode="word">
                <span
                  style={{ fg: askColor(turn) }}
                >{`${who(turn)} · ${dayClock(turn.started_at, riker.now())}`}</span>
                {"\n"}
                {turn.body}
              </text>
            </Bubble>
          </Match>
          <Match when={turn.role === TurnRole.trigger}>
            <box flexDirection="row" justifyContent="center" marginBottom={1}>
              <text fg={theme.textMuted} wrapMode="word">
                {`· ${turn.body} · ${clock(turn.started_at)}`}
              </text>
            </box>
          </Match>
        </Switch>
      )}
    </For>
  );
}

// How much of the Canvas a bubble may take, so each side's lean shows.
const BUBBLE_SHARE = 0.8;
// A bubble's rule and padding.
const BUBBLE_FRAME = 5;

// A message bubble: the owner's on the left, Riker's on the right, each as
// wide as its words up to `max`, with a rule on its outer side. The bubble
// itself is the card: the theme's card background, nothing around it.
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
      paddingTop={1}
      // An answer's turn already ends on a blank row.
      paddingBottom={props.side === "left" ? 1 : 0}
      paddingLeft={2}
      paddingRight={2}
      border={[props.side]}
      borderStyle="heavy"
      borderColor={props.color}
      backgroundColor={theme.contentPane}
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
