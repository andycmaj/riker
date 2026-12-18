// Key hints for the focused pane: the bindings reachable from it that apply
// to the item under it (`helpBindings`), plus the view switch on the right.

import { createMemo, Index, Show, type Accessor } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import {
  formatKey,
  getHelpItems,
  usePendingSequence,
  useReachableBindings,
  useTheme,
  type HelpBinding,
  type HelpItem,
} from "@andycmaj/opentui-app";
import { useRiker, ViewMode } from "../context/riker";
import { helpBindings, KEY_GROUPS, type HelpCtx } from "../keymap";
import { ModeSegments } from "./ui";

const VIEW_MODES = [
  { mode: ViewMode.chat, label: "Chat" },
  { mode: ViewMode.board, label: "Board" },
] as const;
// The view chip's columns: each segment is its label padded and framed (4
// more). Its key is g,v among the hints, not on the chip.
const VIEW_CHIP_WIDTH = VIEW_MODES.reduce((n, m) => n + m.label.length + 4, 0);

// The which-key popup's column offset into the pane it floats over: inside
// the pane's border, clear of its first column.
export const WHICH_KEY_INSET = 2;

// "escape" reads better as "esc" in a hint line.
const KEY_WORDS: Record<string, string> = { escape: "esc" };
export const keyLabel = (keys: string) => KEY_WORDS[keys] ?? keys;

// The reachable bindings that apply here, recomputed on focus, keymap and
// context changes. The footer and the ? help both read this.
export function useFocusBindings(
  ctx: Accessor<HelpCtx>,
): Accessor<HelpBinding[]> {
  const reachable = useReachableBindings();
  return () =>
    helpBindings(reachable(), ctx()).map((b) => ({
      ...b,
      keys: keyLabel(b.keys),
    }));
}

// Drop hints from the end until the line fits, but keep "? help" last: it is
// how to see the rest.
export function fitHints(items: HelpItem[], width: number): HelpItem[] {
  const cost = (item: HelpItem) => item.keys.length + item.text.length + 4;
  const help = items.find((item) => item.text === "help");
  let budget = width - (help ? cost(help) : 0);
  const out: HelpItem[] = [];
  for (const item of items) {
    if (item === help) {
      continue;
    }
    if (budget - cost(item) < 0) {
      break;
    }
    budget -= cost(item);
    out.push(item);
  }
  return help ? [...out, help] : out;
}

// A sequence's prefixes fold into one hint each ("g go to"); one typed so
// far leads the line at once ("g… go to"), before the which-key popup.
export function RikerFooter(props: { ctx: Accessor<HelpCtx>; left?: number }) {
  const theme = useTheme();
  const riker = useRiker();
  const dims = useTerminalDimensions();
  const bindings = useFocusBindings(() => props.ctx());
  const pending = usePendingSequence();
  const visible = createMemo(() => {
    const typed = pending();
    const items = getHelpItems(bindings(), { groups: KEY_GROUPS });
    return fitHints(
      typed
        ? [{ keys: `${formatKey(typed)}…`, text: KEY_GROUPS[typed] ?? "" }]
        : items,
      dims().width - (props.left ?? 0) - 4 - 2 - VIEW_CHIP_WIDTH,
    );
  });

  return (
    <box
      paddingLeft={2}
      paddingRight={2}
      flexShrink={0}
      flexDirection="row"
      justifyContent="space-between"
    >
      <box flexDirection="row" flexShrink={1}>
        {/* Index, not For: the hints are made again on every write and
            cursor move, and For would make every text again too. */}
        <Index each={visible()}>
          {(item, index) => (
            <>
              <Show when={index > 0}>
                <text fg={theme.textMuted}> · </text>
              </Show>
              <text fg={theme.primary}>{item().keys}</text>
              <text fg={theme.textMuted}> {item().text}</text>
            </>
          )}
        </Index>
      </box>
      <ModeSegments
        modes={VIEW_MODES}
        active={riker.mode()}
        onPick={riker.setMode}
      />
    </box>
  );
}
