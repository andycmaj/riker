// The ? help: every key that does something where focus is, for the item
// under it, grouped innermost scope first. The same bindings as the footer
// (`useFocusBindings`), with their long descriptions; keys for other panes
// and other rows show when you are there.

import { createMemo, For, Show, type Accessor, type JSX } from "solid-js";
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import {
  BaseCommands,
  Modal,
  ModalCommands,
  ModalHeader,
  modalListRows,
  mergeByCommand,
  navBindings,
  useTheme,
  type BindingSpec,
  type HelpBinding,
  type HelpRow,
} from "@andycmaj/opentui-app";
import { KEY_GROUPS, SCOPE_LABELS, type HelpCtx } from "../keymap";
import { useFocusBindings } from "./footer";

// Rows that say the same thing are one row: the rail's filter pills are
// "f1-f9", not nine lines.
function mergeByDesc(rows: HelpRow[]): HelpRow[] {
  const out: HelpRow[] = [];
  for (const row of rows) {
    const same = out.find((r) => r.desc === row.desc);
    if (same) {
      same.keys = `${same.keys}/${row.keys}`;
    } else {
      out.push({ ...row });
    }
  }
  return out.map((r) => ({ ...r, keys: digitRange(r.keys) }));
}

// "f1/f2/f3" -> "f1-f3": keys that differ only in a last digit, in a run.
function digitRange(keys: string): string {
  const parts = keys.split("/");
  const lead = parts[0]?.slice(0, -1) ?? "";
  const digits = parts.map((p) => Number(p.slice(-1)));
  const run =
    parts.length > 2 &&
    parts.every((p) => p.length === lead.length + 1 && p.startsWith(lead)) &&
    parts.every((p) => /[0-9]$/.test(p)) &&
    digits.every((d, i) => i === 0 || d === (digits[i - 1] ?? 0) + 1);
  return run ? `${parts[0]}-${parts[parts.length - 1]}` : keys;
}

// A binding's section: its sequence's group ("g go to"), else its scope.
function sectionOf(b: HelpBinding): string {
  const first = b.strokes?.[0];
  if (b.strokes && b.strokes.length > 1 && first && KEY_GROUPS[first]) {
    return `${first} · ${KEY_GROUPS[first]}`;
  }
  return SCOPE_LABELS[b.scope ?? "app"] ?? b.scope ?? "app";
}

// The card's rows besides its scrollbox: padding and header. The list takes
// the rest of the screen, so the frame's bottom edge stays on it.
const OTHER_ROWS = 4;
// Most of the screen, so long descriptions sit on one line.
const WIDTH_SHARE = 0.8;

const CLOSE_BINDINGS: BindingSpec[] = [
  { key: "?", cmd: ModalCommands.MODAL_CLOSE, desc: "close" },
  { key: "q", cmd: ModalCommands.MODAL_CLOSE, desc: "close" },
];

export function FocusHelp(props: {
  ctx: Accessor<HelpCtx>;
  onClose: () => void;
  // Above the keys (the rail's colors) and below them (a closing note).
  header?: JSX.Element;
  footer?: JSX.Element;
}) {
  const theme = useTheme();
  const bindings = useFocusBindings(() => props.ctx());
  const dims = useTerminalDimensions();
  let scrollRef: ScrollBoxRenderable | undefined;

  // The sequence groups first, in KEY_GROUPS' order, then each scope's
  // own keys, innermost first.
  const groups = createMemo(() => {
    const bySection = new Map<string, HelpBinding[]>();
    for (const b of bindings()) {
      const section = sectionOf(b);
      bySection.set(section, [...(bySection.get(section) ?? []), b]);
    }
    const order = Object.entries(KEY_GROUPS).map(([k, v]) => `${k} · ${v}`);
    const rank = (title: string) => {
      const i = order.indexOf(title);
      return i < 0 ? order.length : i;
    };
    return [...bySection]
      .map(([title, list]) => ({
        title,
        rows: mergeByDesc(mergeByCommand(list)),
      }))
      .sort((a, b) => rank(a.title) - rank(b.title));
  });

  const page = () => scrollRef?.viewport?.height ?? 8;

  return (
    <Modal
      width={Math.floor(dims().width * WIDTH_SHARE)}
      padding={{ y: 1 }}
      onClose={props.onClose}
      bindings={[...navBindings(), ...CLOSE_BINDINGS]}
      commands={{
        [BaseCommands.NAV_DOWN]: () => scrollRef?.scrollBy(1),
        [BaseCommands.NAV_UP]: () => scrollRef?.scrollBy(-1),
        [BaseCommands.NAV_TOP]: () => scrollRef?.scrollTo(0),
        [BaseCommands.NAV_BOTTOM]: () => scrollRef?.scrollTo(999999),
        [BaseCommands.SCROLL_PAGEDOWN]: () => scrollRef?.scrollBy(page()),
        [BaseCommands.SCROLL_PAGEUP]: () => scrollRef?.scrollBy(-page()),
      }}
    >
      <ModalHeader title="Keys here" hint="j/k scroll · esc/q/?" paddingX={4} />
      <scrollbox
        ref={(r: ScrollBoxRenderable) => (scrollRef = r)}
        maxHeight={modalListRows(Infinity, OTHER_ROWS, dims().height)}
        paddingLeft={4}
        paddingRight={4}
      >
        <Show when={props.header}>
          <box marginBottom={1}>{props.header}</box>
        </Show>
        <For each={groups()}>
          {(group) => (
            <box flexDirection="column" marginBottom={1}>
              <text fg={theme.accent} attributes={TextAttributes.BOLD}>
                {group.title}
              </text>
              <For each={group.rows}>
                {(row) => (
                  <box flexDirection="row">
                    <box width={12} flexShrink={0}>
                      <text fg={theme.primary}>{row.keys}</text>
                    </box>
                    <text fg={theme.textMuted}>{row.desc}</text>
                  </box>
                )}
              </For>
            </box>
          )}
        </For>
        <text fg={theme.textMuted}>
          Only the keys for where you are and what is under the cursor.
        </text>
        <box paddingTop={1}>{props.footer}</box>
      </scrollbox>
    </Modal>
  );
}
