// The Board's list views (Inbox, Wins, Docs) share this: one wide list,
// a cursor that keeps its row in view, one row open at a time under it,
// headings between groups, a row of filter pills and a search prompt. Each
// view brings its rows' cells and what an open row shows.

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  Show,
  type JSX,
} from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import {
  contrastingForeground,
  useTheme,
  type ThemeColor,
} from "@andycmaj/opentui-app";
import type { Dialogs } from "./actions";
import { PromptModal } from "./modals";
import { onPress } from "./ui";

// Where the cursor is and which row is open. Made at module level by each
// view, so both survive a switch of Board tab.
export function listCursor() {
  const [at, setAt] = createSignal(0);
  const [openKey, setOpenKey] = createSignal<string | null>(null);
  return {
    at,
    openKey,
    // The cursor within n rows: a list that shrank keeps it on its last.
    index: (n: number) => Math.min(at(), n - 1),
    // Moving closes the open row: only the one you are on opens.
    move(d: number, n: number) {
      setAt((i) => Math.max(0, Math.min(n - 1, i + d)));
      setOpenKey(null);
    },
    reset() {
      setAt(0);
      setOpenKey(null);
    },
    toggle(key: string) {
      setOpenKey((k) => (k === key ? null : key));
    },
    open(key: string) {
      setOpenKey(key);
    },
    // A click: on the cursor's row it opens or closes it, as enter does;
    // elsewhere the cursor goes there, closing what was open.
    press(keys: string[], key: string) {
      const i = keys.indexOf(key);
      if (i < 0) {
        return;
      }
      if (i === Math.min(at(), keys.length - 1)) {
        setOpenKey((k) => (k === key ? null : key));
        return;
      }
      setAt(i);
      setOpenKey(null);
    },
  };
}

export type ListCursor = ReturnType<typeof listCursor>;

// The search prompt; / again with a search shown clears it.
export function askSearch(
  dialogs: Dialogs,
  current: string,
  set: (text: string) => void,
  words: { title: string; hint: string },
): void {
  if (current) {
    set("");
    return;
  }
  dialogs.show(() => (
    <PromptModal
      title={words.title}
      hint={words.hint}
      onSubmit={set}
      onClose={dialogs.close}
    />
  ));
}

// Today's time, else the day: a list read top-down by recency.
export function when(iso: string, now: Date): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toTimeString().slice(0, 5)
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export interface Pill {
  word: string;
  count?: number;
  on: boolean;
}

// A row of filter pills, the key that cycles them, and the search shown.
export function FilterPills(props: {
  pills: Pill[];
  hint?: string;
  query?: string;
  // A click on the pill at this index.
  onPill?: (index: number) => void;
  children?: JSX.Element;
}) {
  const theme = useTheme();
  return (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <For each={props.pills}>
        {(p, i) => (
          <text
            fg={p.on ? contrastingForeground(theme.secondary) : theme.textMuted}
            bg={p.on ? theme.secondary : undefined}
            onMouseDown={onPress(() => props.onPill?.(i()))}
          >{` ${p.word}${p.count === undefined ? "" : ` ${p.count}`} `}</text>
        )}
      </For>
      <Show when={props.hint}>
        <text fg={theme.textMuted}>{props.hint}</text>
      </Show>
      {props.children}
      <Show when={props.query}>
        <text fg={theme.accent}>{`/ "${props.query}"`}</text>
      </Show>
    </box>
  );
}

// A heading between groups, or a selectable row.
export type ListEntry<T> =
  | { heading: () => JSX.Element; key: string }
  | { row: T };

// Colors on the cursor row read against its background.
export function selColor(theme: ReturnType<typeof useTheme>, on: boolean) {
  return (c: ThemeColor): ThemeColor =>
    on ? contrastingForeground(theme.primary) : c;
}

// The most entries drawn at once, around the cursor. opentui caps the native
// text buffers alive at once (65,534) and every cell is one, so a list of
// thousands drawn whole ran out of them. The window follows the cursor.
export const LIST_WINDOW = 120;

// The entries [start, end) to draw: the whole list when it is short, else a
// window centred on the cursor's entry.
export function listWindow(
  n: number,
  at: number,
  size = LIST_WINDOW,
): [number, number] {
  if (n <= size) {
    return [0, n];
  }
  const start = Math.max(0, Math.min(n - size, at - Math.floor(size / 2)));
  return [start, start + size];
}

export function ExpandList<T>(props: {
  // Unique per view: rows are found by id to scroll them into view.
  id: string;
  entries: ListEntry<T>[];
  rowKey: (row: T) => string;
  selected: string | null;
  openKey: string | null;
  // The row's cells, laid out in a line; `on` is the cursor row.
  row: (row: T, on: boolean) => JSX.Element;
  detail: (row: T) => JSX.Element;
  // A click on a row's line (not what opened under it).
  onPress?: (key: string) => void;
  indent?: number;
  paddingRight?: number;
}) {
  const theme = useTheme();
  let scrollRef: ScrollBoxRenderable | undefined;
  const rowId = (key: string) => `${props.id}-${key}`;

  // Entries by key. Views rebuild their entries with fresh objects on every
  // store write; For over these strings keeps each drawn entry in place, so
  // a write or a cursor move does not remake every row's text.
  const keyed = createMemo(() => {
    const byKey = new Map<string, ListEntry<T>>();
    const keys: string[] = [];
    for (const e of props.entries) {
      const k = "heading" in e ? `h:${e.key}` : `r:${props.rowKey(e.row)}`;
      if (!byKey.has(k)) {
        byKey.set(k, e);
        keys.push(k);
      }
    }
    return { byKey, keys };
  });
  const span = createMemo(
    () => {
      const { keys } = keyed();
      const at = props.selected ? keys.indexOf(`r:${props.selected}`) : 0;
      return listWindow(keys.length, Math.max(0, at));
    },
    undefined,
    { equals: (a, b) => a[0] === b[0] && a[1] === b[1] },
  );
  const shown = createMemo(() => keyed().keys.slice(span()[0], span()[1]));
  const above = () => span()[0];
  const below = () => keyed().keys.length - span()[1];

  createEffect(
    on(
      () => [props.selected, props.openKey] as const,
      ([selected]) => {
        if (!selected) {
          return;
        }
        // After layout, so the row (and what opened under it) has its place.
        setTimeout(() => scrollRef?.scrollChildIntoView(rowId(selected)), 0);
      },
    ),
  );

  return (
    <scrollbox
      ref={(r: ScrollBoxRenderable) => (scrollRef = r)}
      flexGrow={1}
      flexBasis={0}
      paddingRight={props.paddingRight}
    >
      <Show when={above() > 0}>
        <text fg={theme.textMuted} paddingLeft={props.indent}>
          {`… ${above()} more above`}
        </text>
      </Show>
      <For each={shown()}>
        {(k) => {
          // The latest entry under this key; kept while the key leaves.
          const entry = createMemo<ListEntry<T>>(
            (prev) => keyed().byKey.get(k) ?? prev,
            keyed().byKey.get(k)!,
          );
          if (k.startsWith("h:")) {
            return (
              <>
                {(
                  entry() as Extract<ListEntry<T>, { heading: unknown }>
                ).heading()}
              </>
            );
          }
          const key = k.slice(2);
          const row = () => (entry() as { row: T }).row;
          // Only the rows the cursor leaves or lands on redraw on a move.
          const sel = createMemo(() => props.selected === key);
          const open = createMemo(() => props.openKey === key);
          return (
            <box
              id={rowId(key)}
              flexDirection="column"
              paddingLeft={props.indent}
            >
              <box
                flexDirection="row"
                gap={1}
                backgroundColor={sel() ? theme.primary : undefined}
                onMouseDown={onPress(() => props.onPress?.(key))}
              >
                {props.row(row(), sel())}
              </box>
              <Show when={open()}>{props.detail(row())}</Show>
            </box>
          );
        }}
      </For>
      <Show when={below() > 0}>
        <text fg={theme.textMuted} paddingLeft={props.indent}>
          {`… ${below()} more below`}
        </text>
      </Show>
    </scrollbox>
  );
}
