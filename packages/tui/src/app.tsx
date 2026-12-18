// The provider stack and the two modes. Each mode gets its own focus
// provider (its own panes); terminals, the store view and the Assistant's
// conversation sit above them and survive the switch.

import { Match, onCleanup, Switch } from "solid-js";
import { CliRenderEvents, type Selection } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import {
  copyToClipboard,
  FocusProvider,
  KeymapProvider,
  ThemeProvider,
  useKeymap,
  type ThemeName,
} from "@andycmaj/opentui-app";
import { holdOnlyForLiveSequences } from "./live-prefixes";
import { RikerProvider, useRiker, ViewMode } from "./context/riker";
import { useToast } from "./context/toast";
import { SelectionColors } from "./selection-colors";
import { TerminalsProvider } from "./context/terminals";
import { ToastProvider } from "./context/toast";
import { Toast } from "./components/toast";
import type { Engine } from "@riker/core/engine";
import type { EngineRuntime } from "@riker/core/engine-layer";
import { BoardMode } from "./components/board-mode";
import { ChatMode } from "./components/chat-mode";
import { logger } from "@riker/core/log";
import { keyedActions } from "@riker/core/task-actions";
import { Notice } from "@riker/core/notices";
import {
  actionKeys,
  BOARD_PANES,
  buildKeymap,
  CHAT_PANES,
  KEY_GROUPS,
  keyTiming,
  legacyKeyNames,
  type TerminalRefusal,
} from "./keymap";
import type { KeymapTable, RefusedOverride } from "@andycmaj/opentui-app";

const log = logger("app");

function Modes() {
  const riker = useRiker();
  return (
    <Switch>
      <Match when={riker.mode() === ViewMode.chat}>
        <FocusProvider panes={CHAT_PANES}>
          <ChatMode />
        </FocusProvider>
      </Match>
      <Match when={riker.mode() === ViewMode.board}>
        <FocusProvider panes={BOARD_PANES}>
          <BoardMode />
        </FocusProvider>
      </Match>
    </Switch>
  );
}

// The mouse is opentui's, on by default; config `mouse: false` hands it back
// to the terminal. Text dragged over (a chat, a brief) is copied once the
// button comes up, since with the mouse ours the terminal's own drag to
// select is gone.
function Mouse(props: {
  on: boolean;
  clipboard: (text: string) => Promise<boolean>;
}) {
  const riker = useRiker();
  const renderer = useRenderer();
  const { showToast } = useToast();
  renderer.useMouse = props.on;
  const copy = (selection: Selection) => {
    const text = selection.getSelectedText();
    if (!text.trim()) {
      return;
    }
    riker.spawn("props", () =>
      props
        .clipboard(text)
        .then((ok) =>
          ok ? showToast("Copied") : showToast("Could not copy", 4000, "error"),
        ),
    );
  };
  renderer.on(CliRenderEvents.SELECTION, copy);
  onCleanup(() => renderer.off(CliRenderEvents.SELECTION, copy));
  return null;
}

function LiveSequencesOnly() {
  onCleanup(holdOnlyForLiveSequences(useKeymap()));
  return null;
}

// Said once at start: the keys a config asked for that could not apply, an
// older config's key names, and (once per home) that the keys changed.
function KeyNotices(props: {
  refused: RefusedOverride[];
  terminalRefused: TerminalRefusal[];
  legacy: string[];
}) {
  const riker = useRiker();
  const { showToast } = useToast();
  const lines: string[] = [];
  if (riker.desk.firstTime(Notice.keysSequences)) {
    lines.push(
      "Riker's keys changed: sequences like g,r and t,d, a popup lists what follows. ? or docs/keyboard.html has them all.",
    );
  }
  if (riker.desk.firstTime(Notice.stopKey)) {
    lines.push("a,S now starts the agent and attaches to it; stop is a,q.");
  }
  if (props.legacy.length > 0) {
    lines.push(
      `config ${props.legacy.join(", ")}: read as keys.bind for now; move them there.`,
    );
  }
  for (const r of props.refused) {
    lines.push(`keys.bind ${r.cmd}: ${r.key ?? "null"} not used (${r.why})`);
  }
  for (const r of props.terminalRefused) {
    lines.push(`keys.terminal ${r.key}: not used (${r.why})`);
  }
  if (lines.length > 0) {
    const error = props.refused.length + props.terminalRefused.length > 0;
    showToast(
      lines.join("\n"),
      error ? 15000 : 10000,
      error ? "error" : "info",
    );
  }
  return null;
}

export function App(props: {
  engine: Engine;
  // The runtime index.tsx built the engine with; a test's engine has none.
  runtime?: EngineRuntime;
  theme?: ThemeName;
  // Tests copy somewhere other than the system clipboard.
  clipboard?: (text: string) => Promise<boolean>;
}) {
  // Config's keys and action keys are read once: the keymap engine binds
  // at start.
  const config = props.engine.desk.config();
  const { table, refused, terminalRefused } = buildKeymap(
    config.keys,
    keyedActions(config),
  );
  for (const r of actionKeys(
    keyedActions(config),
    buildKeymap(config.keys).table,
  ).refused) {
    log.warn("action key refused", r);
  }
  for (const r of refused) {
    log.warn("key override refused", { ...r, key: r.key ?? "null" });
  }
  for (const r of terminalRefused) {
    log.warn("keys.terminal refused", { ...r });
  }
  return (
    <ThemeProvider name={props.theme}>
      <SelectionColors />
      <RikerProvider engine={props.engine} runtime={props.runtime}>
        <TerminalsProvider>
          <ToastProvider>
            <KeymapProvider
              keymap={table as KeymapTable}
              groups={KEY_GROUPS}
              timing={keyTiming(config.keys)}
            >
              <LiveSequencesOnly />
              <Modes />
              <Toast />
              <KeyNotices
                refused={refused}
                terminalRefused={terminalRefused}
                legacy={legacyKeyNames(config.keys ?? {})}
              />
              <Mouse
                on={config.mouse !== false}
                clipboard={props.clipboard ?? copyToClipboard}
              />
            </KeymapProvider>
          </ToastProvider>
        </TerminalsProvider>
      </RikerProvider>
    </ThemeProvider>
  );
}
