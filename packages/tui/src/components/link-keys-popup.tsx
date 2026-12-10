// The which-key popup for l: each digit beside the title of the link it
// opens, read from the row the keys act on each time it shows. It stands in
// for opentui-app's <WhichKey>, which knows only a binding's fixed words, and
// looks and waits the same: shown once l has been pending for `whichKeyMs`.

import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import {
  formatKey,
  useKeyTiming,
  usePendingSequence,
  useTheme,
  whichKeyLeft,
  whichKeyWidth,
} from "@andycmaj/opentui-app";
import type { LinkRow } from "@riker/core/types";
import { LINK_MORE_KEY, LINK_PREFIX, linkEntries } from "../link-keys";

// A title past this is cut, so a long one never widens the popup past the
// Canvas.
const LABEL_MAX = 56;

const cut = (s: string) =>
  s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s;

// The popup's lines for these links: the digits, then l,m when some are past
// them, or one quiet line when there are none.
export function linkPopupLines(
  links: LinkRow[],
): { key: string; desc: string; muted?: boolean }[] {
  const { entries, more } = linkEntries(links);
  if (entries.length === 0) {
    return [{ key: "", desc: "no links", muted: true }];
  }
  return [
    ...entries.map((e) => ({ key: e.key, desc: cut(e.label) })),
    ...(more > 0
      ? [{ key: LINK_MORE_KEY, desc: `+${more} more: pick from all` }]
      : []),
  ];
}

// `links` is null where l opens nothing (a text box or a terminal has the
// keys): the popup never shows there.
export function LinkKeysPopup(props: {
  links: () => LinkRow[] | null;
  left: number;
  bottom: number;
}) {
  const theme = useTheme();
  const timing = useKeyTiming();
  const pending = usePendingSequence();
  const dims = useTerminalDimensions();
  const [shown, setShown] = createSignal(false);
  createEffect(
    on(pending, (seq) => {
      setShown(false);
      if (seq !== LINK_PREFIX) {
        return;
      }
      const timer = setTimeout(() => setShown(true), timing.whichKeyMs);
      onCleanup(() => clearTimeout(timer));
    }),
  );

  const lines = () => {
    const links = props.links();
    return links === null ? [] : linkPopupLines(links);
  };
  const keyWidth = () => Math.max(1, ...lines().map((l) => l.key.length));
  const left = () =>
    whichKeyLeft(
      props.left,
      whichKeyWidth(lines().map((l) => ({ ...l, group: false }))),
      dims().width,
    );

  return (
    <Show when={shown() && lines().length > 0}>
      <box
        position="absolute"
        left={left()}
        bottom={props.bottom}
        flexDirection="column"
        border
        borderColor={theme.borderActive ?? theme.primary}
        backgroundColor={theme.contentPane}
        paddingLeft={1}
        paddingRight={1}
        title={` ${formatKey(LINK_PREFIX)} `}
      >
        <For each={lines()}>
          {(line) => (
            <box flexDirection="row">
              <text fg={theme.primary}>{line.key.padEnd(keyWidth())}</text>
              <text fg={line.muted ? theme.textMuted : theme.text}>
                {`  ${line.desc}`}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  );
}
