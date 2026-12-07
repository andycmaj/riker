// A coding agent's live terminal on the Canvas. While the Canvas has focus
// and the session runs, every key goes to the agent except the terminal
// scope's: ctrl+\ detaches (focus back to the rail, the session keeps
// running) and ctrl+e shows or hides the rail and leaves you attached. On an
// agent, k,j typed fast detaches too (an escape sequence), unless a split in
// its window has the keys (a diff viewer in nvim).
// Attached to the editor, no ctrl key reaches it: ctrl+\ detaches and every
// other ctrl key does nothing.
// A paste goes in too, bracketed when the program asked for it. Shown but
// detached, the screen is greyed out under a veil, so it is plain that
// typing goes elsewhere.

import { batch, createEffect, createMemo, onCleanup, Show } from "solid-js";
import {
  decodePasteBytes,
  type BoxRenderable,
  type PasteEvent,
  type Renderable,
} from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import {
  useFocus,
  useKeyPassthrough,
  useScope,
  useTheme,
} from "@andycmaj/opentui-app";
import { Commands } from "../commands";
import { useTerminals } from "../context/terminals";
import { LinkPhase, type Link } from "@riker/core/link-state";
import { encodeKey } from "../terminal/key-encode";
import { LinkMark } from "./link-mark";
import { useKeyFor } from "./ui";

// Often enough that a split the agent opens while you watch takes j and k
// before you type in it; one tmux call each.
const SPLIT_POLL_MS = 500;

// Just the screen: adopts the session's renderable while mounted. The Canvas
// keeps one mounted as you move between live tasks, so it follows the id;
// adopting once would show the first task's claude while keys go to the next.
export function TermView(props: {
  id: string;
  // Shown but not taking keys: the screen is greyed out under a veil.
  veiled?: () => boolean;
  marginLeft?: number;
  marginRight?: number;
}) {
  const terminals = useTerminals();
  let host: BoxRenderable | undefined;
  // Mounted before its session opens (an agent's viewer is still on its
  // way), it adopts the session once it is listed, and again if reopened.
  const listed = createMemo(() => Boolean(terminals.get(props.id)));
  createEffect(() => {
    const id = props.id;
    if (!host || !listed()) {
      return;
    }
    const release = terminals.adopt(id, host);
    onCleanup(release);
  });
  // Tracks the list too: a session opened after mount still gets its veil.
  createEffect(() => {
    const id = props.id;
    if (!terminals.get(id)) {
      return;
    }
    terminals.veil(id, props.veiled?.() ?? false);
    onCleanup(() => terminals.veil(id, false));
  });
  return (
    <box
      ref={(r: BoxRenderable) => (host = r)}
      flexGrow={1}
      flexBasis={0}
      minHeight={0}
      overflow="hidden"
      marginLeft={props.marginLeft ?? 0}
      marginRight={props.marginRight ?? 0}
    />
  );
}

const CTRL_E = "\x05";

// An agent's viewer not yet opened: the Canvas shows it before tmux answers.
const OPENING: Link = { phase: LinkPhase.connecting, reason: null, since: 0 };

function within(node: Renderable | null, target: Renderable): boolean {
  for (let n: Renderable | null = node; n; n = n.parent) {
    if (n === target) {
      return true;
    }
  }
  return false;
}

export function TerminalHost(props: {
  id: string;
  attached: () => boolean;
  pane: () => Renderable | undefined;
  onDetach: () => void;
  // An agent's terminal (it has a tmux window of its own): it takes the
  // escape sequence back to the rail and gives up ctrl+e. The editor and
  // ghdash get their j, k and ctrl+e at once.
  agent?: boolean;
  // Whether a split in the agent's window has the keys (a diff viewer in
  // nvim), which then gets j and k at once, as a terminal with no agent does.
  // Asked while attached, so a split the agent opens is seen in time.
  splitFocused?: () => Promise<boolean>;
}) {
  const terminals = useTerminals();
  const theme = useTheme();
  const key = useKeyFor();
  const state = () => terminals.get(props.id);
  const running = () => state()?.running ?? false;
  // The editor gets no ctrl keys at all; ctrl+\\ (a binding, not passed
  // through) still detaches.
  const noCtrl = () => state()?.kind === "editor";

  const write = (bytes: string) => {
    if (bytes) {
      terminals.write(props.id, bytes);
    }
  };
  let split = false;
  const passthrough = useKeyPassthrough(
    "terminal",
    // A dropped ctrl key still goes through here, so it lets a held escape
    // letter go (first) the way a passed key would.
    (event) => write(noCtrl() && event.ctrl ? "" : encodeKey(event)),
    {
      target: props.pane,
      enabled: () => running() && props.attached(),
      escapes: () => Boolean(props.agent) && !split,
    },
  );
  createEffect(() => {
    const ask = props.splitFocused;
    if (!ask || !running() || !props.attached()) {
      return;
    }
    let asking = false;
    const check = () => {
      if (asking) {
        return;
      }
      asking = true;
      ask()
        .then((focused) => {
          split = focused;
          if (focused) {
            passthrough.flush();
          }
        })
        .catch(() => {
          split = false;
        })
        .finally(() => {
          asking = false;
        });
    };
    check();
    const timer = setInterval(check, SPLIT_POLL_MS);
    onCleanup(() => clearInterval(timer));
  });

  createEffect(() => {
    if (!running() || !props.attached()) {
      return;
    }
    onCleanup(terminals.claimKeys(props.id));
  });

  // The outer terminal sends a paste bracketed, and opentui hands it over as
  // one paste event, never as keys, so the passthrough above never sees it.
  const renderer = useRenderer();
  const onPaste = (event: PasteEvent) => {
    const pane = props.pane();
    if (!pane || !running() || !props.attached()) {
      return;
    }
    if (!within(renderer.currentFocusedRenderable, pane)) {
      return;
    }
    if (event.metadata?.kind === "binary") {
      return;
    }
    passthrough.flush();
    event.preventDefault();
    event.stopPropagation();
    terminals.paste(props.id, decodePasteBytes(event.bytes));
  };
  renderer.keyInput.on("paste", onPaste);
  onCleanup(() => renderer.keyInput.off("paste", onPaste));

  // ctrl+e on a terminal with no agent goes to it as typed, except the
  // editor, which gets no ctrl keys.
  const passCtrl = (byte: string) => {
    if (!noCtrl()) {
      terminals.write(props.id, byte);
    }
  };
  const { toggleSidebar, setActivePane, state: focus } = useFocus();
  useScope(
    "terminal",
    {
      [Commands.TERMINAL_DETACH]: () => props.onDetach(),
      [Commands.ESCAPE_RAIL]: () => props.onDetach(),
      // Showing the rail focuses it, which would detach: put focus back in
      // the same batch, so the agent never loses the keys in between.
      [Commands.SIDEBAR_TOGGLE]: () => {
        if (!props.agent) {
          return passCtrl(CTRL_E);
        }
        const pane = focus.activePane;
        batch(() => {
          toggleSidebar();
          setActivePane(pane);
        });
      },
    },
    { target: props.pane },
  );

  // Until its first output the session is still connecting (tmux attach,
  // claude booting): say that, animated, rather than a blank screen.
  const link = () => {
    const s = state();
    if (!s) {
      return props.agent ? OPENING : null;
    }
    return s.running && s.link.phase !== "connected" ? s.link : null;
  };
  const status = createMemo(() => {
    const s = state();
    if (!s) {
      return { text: "no session", color: theme.textMuted };
    }
    if (!s.running && s.link.phase === "failed") {
      return { text: s.link.reason ?? "failed", color: theme.error };
    }
    if (!s.running) {
      return {
        text: `exited ${s.exitCode ?? "?"}`,
        color: s.exitCode === 0 ? theme.textMuted : theme.error,
      };
    }
    return props.attached()
      ? { text: "attached", color: theme.success }
      : { text: "detached · enter attach", color: theme.warning };
  });

  return (
    <box flexDirection="column" flexGrow={1} flexBasis={0}>
      <TermView
        id={props.id}
        veiled={() => !props.attached()}
        marginLeft={1}
        marginRight={1}
      />
      <box flexShrink={0} paddingLeft={2} flexDirection="row">
        <Show
          when={link()}
          fallback={<text fg={status().color}>{`[${status().text}]`}</text>}
        >
          {(l: () => NonNullable<ReturnType<typeof link>>) => (
            <text>
              <span>[</span>
              <LinkMark link={l()} />
              <span style={{ fg: theme.textMuted }}>
                {l().phase === "failed"
                  ? ` ${l().reason ?? "failed"}`
                  : " connecting"}
              </span>
              <span>]</span>
            </text>
          )}
        </Show>
        <Show when={state() && !running()}>
          <text fg={theme.textMuted}>
            {` · ${key(Commands.START)} continue · ${key(Commands.DONE)} done`}
          </text>
        </Show>
      </box>
    </box>
  );
}
