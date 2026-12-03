import { expect, test } from "bun:test";
import {
  answerLine,
  cardOpen,
  cursorIndex,
  moveCursor,
  qaCards,
} from "../src/qa-cards";
import { TurnRole, TurnStatus, type TurnRow } from "../src/types";

let next = 1;
function turn(
  role: TurnRow["role"],
  body: string,
  more: Partial<TurnRow> = {},
) {
  const row: TurnRow = {
    id: next++,
    task_id: 1,
    role,
    message_id: null,
    author: role === TurnRole.you ? "you" : "riker",
    body,
    about: null,
    did: null,
    next: null,
    action: null,
    action_state: null,
    action_result: null,
    steps: "[]",
    files: "[]",
    pending: 0,
    progress: null,
    status: TurnStatus.done,
    session_id: null,
    started_at: "2026-12-02T10:00:00Z",
    finished_at: null,
  };
  return { ...row, ...more };
}

test("each question starts a card and the turns after it are its answer", () => {
  const log = [
    turn(TurnRole.trigger, "Reminded today"),
    turn(TurnRole.you, "what is open?"),
    turn(TurnRole.agent, "Three tasks."),
    turn(TurnRole.trigger, "Sent the reply"),
    turn(TurnRole.incoming, "slack: ship it?"),
    turn(TurnRole.agent, "Shipped."),
    turn(TurnRole.you, "thanks"),
  ];
  const cards = qaCards(log);
  expect(cards.map((c) => [c.ask?.body ?? null, c.answers.length])).toEqual([
    [null, 1],
    ["what is open?", 2],
    ["slack: ship it?", 1],
    ["thanks", 0],
  ]);
  expect(cards.map((c) => c.key)).toEqual(
    log.filter((_, i) => [0, 1, 4, 6].includes(i)).map((t) => t.id),
  );
});

test("only the last card is open unless the owner folded one", () => {
  const cards = qaCards([
    turn(TurnRole.you, "a"),
    turn(TurnRole.agent, "A"),
    turn(TurnRole.you, "b"),
    turn(TurnRole.agent, "B"),
    turn(TurnRole.you, "c"),
  ]);
  const none = new Map<number, boolean>();
  expect(cards.map((_, i) => cardOpen(cards, i, none))).toEqual([
    false,
    false,
    true,
  ]);
  const folds = new Map([
    [cards[0].key, true],
    [cards[2].key, false],
  ]);
  expect(cards.map((_, i) => cardOpen(cards, i, folds))).toEqual([
    true,
    false,
    false,
  ]);
});

test("the cursor clamps, and lets go on the last card so it follows new ones", () => {
  const cards = qaCards([
    turn(TurnRole.you, "a"),
    turn(TurnRole.you, "b"),
    turn(TurnRole.you, "c"),
  ]);
  expect(cursorIndex(cards, null)).toBe(2);
  const up = moveCursor(cards, null, -1);
  expect(up).toBe(cards[1].key);
  expect(moveCursor(cards, up, -5)).toBe(cards[0].key);
  expect(moveCursor(cards, up, 1)).toBeNull();
  expect(moveCursor(cards, null, 1)).toBeNull();
  // A key no longer in the log reads as the last card.
  expect(cursorIndex(cards, 9999)).toBe(2);
  expect(moveCursor([], null, -1)).toBeNull();
});

test("a folded card's answer is one line: the latest reply's first line", () => {
  const [card] = qaCards([
    turn(TurnRole.you, "status?"),
    turn(TurnRole.agent, "old"),
    turn(TurnRole.agent, "raw", { did: "## Where things stand\n\nmore" }),
  ]);
  expect(answerLine(card)).toBe("Where things stand");
  const [marked] = qaCards([
    turn(TurnRole.you, "q"),
    turn(TurnRole.agent, "I manage **ledger fixes**: `2` open"),
  ]);
  expect(answerLine(marked)).toBe("I manage ledger fixes: 2 open");
  const [running] = qaCards([
    turn(TurnRole.you, "q"),
    turn(TurnRole.agent, "", { status: TurnStatus.running }),
  ]);
  expect(answerLine(running)).toBe("working…");
  const [failed] = qaCards([
    turn(TurnRole.you, "q"),
    turn(TurnRole.agent, "claude exited 1", { status: TurnStatus.failed }),
  ]);
  expect(answerLine(failed)).toBe("failed: claude exited 1");
  const [unanswered] = qaCards([turn(TurnRole.you, "q")]);
  expect(answerLine(unanswered)).toBe("no answer yet");
});
