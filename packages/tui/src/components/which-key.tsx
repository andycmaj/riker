// The which-key popup: once a sequence has been pending for the keymap's
// `whichKeyMs`, the keys that can follow it here, floating over the bottom
// left of the Canvas (`left` is where the Canvas starts) above the footer.
// opentui-app's own WhichKey sits only at the right, so this one is built
// from its parts; KeymapProvider still owns Esc and Backspace.

import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { Accessor } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import {
  formatKey,
  reachableBindings,
  useKeyGroups,
  useKeymap,
  useKeyTiming,
  usePendingSequence,
  useTheme,
  whichKeyEntries,
  type WhichKeyEntry,
} from "@andycmaj/opentui-app";

// Columns the popup's frame adds around its rows: border and padding each
// side, and the gap between key and words.
const FRAME = 2 + 2 + 2;
// Inside the Canvas's own border, clear of its first column.
export const WHICH_KEY_INSET = 2;

export function whichKeyWidth(entries: WhichKeyEntry[]): number {
  const keys = Math.max(1, ...entries.map((e) => e.key.length));
  const words = Math.max(
    0,
    ...entries.map((e) => e.desc.length + (e.group ? 1 : 0)),
  );
  return keys + words + FRAME;
}

// Where the popup's left edge goes: inset into the Canvas, pulled back left
// when the terminal is too narrow to hold it there, never past column 0.
export function whichKeyLeft(
  canvasLeft: number,
  popupWidth: number,
  screenWidth: number,
): number {
  const wanted = canvasLeft + WHICH_KEY_INSET;
  return Math.max(0, Math.min(wanted, screenWidth - popupWidth));
}

export function WhichKey<Ctx>(props: {
  ctx?: Accessor<Ctx>;
  left: number;
  bottom?: number;
}) {
  const theme = useTheme();
  const keymap = useKeymap();
  const groups = useKeyGroups();
  const timing = useKeyTiming();
  const pending = usePendingSequence();
  const dims = useTerminalDimensions();
  const [shown, setShown] = createSignal("");
  createEffect(
    on(pending, (seq) => {
      setShown("");
      if (!seq) {
        return;
      }
      const timer = setTimeout(() => setShown(seq), timing.whichKeyMs);
      onCleanup(() => clearTimeout(timer));
    }),
  );

  // Asked of the real focus each time it shows: the keys that would run.
  const entries = () =>
    whichKeyEntries(reachableBindings(keymap), shown(), groups, props.ctx?.());
  const keyWidth = () =>
    Math.max(1, ...entries().map((entry) => entry.key.length));
  const left = () =>
    whichKeyLeft(props.left, whichKeyWidth(entries()), dims().width);

  return (
    <Show when={shown() && entries().length > 0}>
      <box
        position="absolute"
        left={left()}
        bottom={props.bottom ?? 2}
        flexDirection="column"
        border
        borderColor={theme.borderActive ?? theme.primary}
        backgroundColor={theme.contentPane}
        paddingLeft={1}
        paddingRight={1}
        title={` ${formatKey(shown())} `}
      >
        <For each={entries()}>
          {(entry) => (
            <box flexDirection="row">
              <text fg={theme.primary}>{entry.key.padEnd(keyWidth())}</text>
              <text
                fg={entry.group ? (theme.accent ?? theme.primary) : theme.text}
              >
                {`  ${entry.group ? "+" : ""}${entry.desc}`}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  );
}
