// A conversation's log (Home's, a project manager's) as question and answer
// cards: each line the owner typed or that came in starts a card, and every
// turn after it, up to the next such line, is its answer. Only the last card
// is open unless the owner folded one by hand. The cursor is a card's key, or
// null for the last card, so it follows a new question as it lands.

import { TurnRole, TurnStatus, type TurnRow } from "./types";

export interface QaCard {
  // The first turn's id: stable as turns are added after it.
  key: number;
  // What was asked; null for turns before the first question.
  ask: TurnRow | null;
  answers: TurnRow[];
}

const ASKS: ReadonlySet<string> = new Set([TurnRole.you, TurnRole.incoming]);

export function qaCards(turns: readonly TurnRow[]): QaCard[] {
  const cards: QaCard[] = [];
  for (const turn of turns) {
    const last = cards[cards.length - 1];
    if (ASKS.has(turn.role) || !last) {
      const ask = ASKS.has(turn.role) ? turn : null;
      cards.push({ key: turn.id, ask, answers: ask ? [] : [turn] });
    } else {
      last.answers.push(turn);
    }
  }
  return cards;
}

// The owner's fold wins; otherwise only the last card is open.
export function cardOpen(
  cards: readonly QaCard[],
  index: number,
  folds: ReadonlyMap<number, boolean>,
): boolean {
  const card = cards[index];
  if (!card) {
    return false;
  }
  return folds.get(card.key) ?? index === cards.length - 1;
}

// Where the cursor is: a key no longer in the log falls to the last card.
export function cursorIndex(
  cards: readonly QaCard[],
  cursor: number | null,
): number {
  if (cursor === null) {
    return cards.length - 1;
  }
  const i = cards.findIndex((c) => c.key === cursor);
  return i < 0 ? cards.length - 1 : i;
}

// Moving onto the last card lets go of it (null), so the next question
// takes the cursor with it.
export function moveCursor(
  cards: readonly QaCard[],
  cursor: number | null,
  step: number,
): number | null {
  if (cards.length === 0) {
    return null;
  }
  const at = Math.max(
    0,
    Math.min(cards.length - 1, cursorIndex(cards, cursor) + step),
  );
  return at === cards.length - 1 ? null : cards[at].key;
}

// One line of the card's answer for its folded look.
export function answerLine(card: QaCard): string {
  const said = [...card.answers]
    .reverse()
    .find((t) => t.role === TurnRole.agent || t.role === TurnRole.action);
  if (!said) {
    const note = card.answers[card.answers.length - 1];
    return note ? firstLine(note.body) : "no answer yet";
  }
  if (said.status === TurnStatus.running) {
    return "working…";
  }
  if (said.status === TurnStatus.failed) {
    return `failed: ${firstLine(said.body)}`;
  }
  return firstLine(said.did ?? said.body) || "(no answer)";
}

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  // One line in the pane's plain text: Markdown's marks would show as is.
  return line
    .trim()
    .replace(/^(#+|[-*>]|\d+\.)\s+/, "")
    .replace(/(\*\*|__|`)/g, "");
}
