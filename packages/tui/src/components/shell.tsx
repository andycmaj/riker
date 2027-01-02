// What both modes share: the app-wide keys, and the modals they open
// (palette, help, connections, and whatever dialog an action asked for).
// Each mode has its own FocusProvider, so this runs once per mode.

import { Show, type Accessor, type JSX } from "solid-js";
import type { Renderable } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import {
  CommandPalette,
  PaletteMode,
  useFocus,
  useKeymap,
  useScope,
  useTheme,
  type PaletteAction,
} from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { Commands } from "../commands";
import { useRiker, ViewMode } from "../context/riker";
import { DOC_PURPOSE, DocName, docPath } from "@riker/core/docs";
import { BoardTab, type HelpCtx } from "../keymap";
import { useActions, useDialogs, type Actions, type Dialogs } from "./actions";
import { FocusHelp } from "./focus-help";
import { INBOX_KEY, setBoardTab } from "./board-tab";
import { goToTab, hasTabs, showAgent, TaskTab } from "./task-tabs";
import { SearchModal, StatusModal } from "./modals";
import {
  createSettingsState,
  SettingsModal,
  type JsonEdit,
} from "./settings-modal";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@riker/core/paths";
import { errorMessage } from "@riker/core/log";
import { RailLegend } from "./rail";
import { useKeyFor } from "./ui";
import { useFocusBindings } from "./footer";
import { logger } from "@riker/core/log";
import { paletteEntries, PaletteGroup, type PaletteExtra } from "../palette";

export interface ShellApi {
  dialogs: Dialogs;
  actions: Actions;
  // Spread onto the mode's layout box: app keys apply while focus is in it.
  layoutRef: (r: Renderable) => void;
  // `ctx` is what the focused pane is on, for the ? help; `subject` names it
  // for the palette's title (a row's ref and title, or the Board's tab).
  Modals: (props: {
    ctx: Accessor<HelpCtx>;
    subject?: Accessor<string | null>;
  }) => JSX.Element;
}

const log = logger("shell");

// Below the default (0), so a pane's own layer for the same key runs first.
const ANYWHERE_PRIORITY = -1;

export function useShell(opts: {
  typing: Accessor<boolean>;
  extraPalette?: () => PaletteExtra[];
}): ShellApi {
  const renderer = useRenderer();
  const riker = useRiker();
  const focus = useFocus();
  const { activeModal, openModal, closeModal, toggleSidebar } = focus;
  const { showToast } = useToast();
  const theme = useTheme();
  const key = useKeyFor();
  const dialogs = useDialogs();
  const actions = useActions(dialogs);
  const keymap = useKeymap();
  let layout: Renderable | undefined;
  const settings = createSettingsState();

  // One setting's value in $EDITOR as JSON, checked when it closes and
  // written as the modal would; the modal opens again where it was. null
  // puts it back to its default.
  const editSetting = (edit: JsonEdit) => {
    closeModal();
    const file = join(paths.drafts(), "setting.json");
    mkdirSync(paths.drafts(), { recursive: true });
    writeFileSync(file, `${JSON.stringify(edit.value ?? null, null, 2)}\n`);
    actions.openEditor(
      file,
      `${edit.path.join(".")}.json`,
      () => {
        let value: unknown;
        try {
          value = JSON.parse(readFileSync(file, "utf8"));
        } catch (err) {
          showToast(`Not saved: ${errorMessage(err)}`, 6000, "error");
          return;
        }
        if (value !== null) {
          const problem = edit.problem(value);
          if (problem) {
            showToast(`Not saved: ${problem}`, 6000, "error");
            return;
          }
        }
        try {
          riker.desk.setSetting(edit.path, value ?? undefined);
          showToast(`Saved ${edit.path.join(".")}`);
        } catch (err) {
          showToast(errorMessage(err), 6000, "error");
        }
      },
      () => openModal("settings"),
    );
  };

  // App keys decline while a text box has focus, so typing reaches it.
  const unlessTyping = (fn: () => unknown) => () =>
    opts.typing() ? false : fn();

  const quit = () => {
    riker.engine.stop();
    renderer.destroy();
    process.exit(0);
  };

  const toggleView = () =>
    riker.setMode(
      riker.mode() === ViewMode.chat ? ViewMode.board : ViewMode.chat,
    );
  // A pane of Chat's; from the Board, Chat opens on its rail.
  const toPane = (pane: "rail" | "canvas") => {
    if (riker.mode() !== ViewMode.chat) {
      riker.setMode(ViewMode.chat);
      return;
    }
    focus.setActivePane(pane);
  };
  const toBoard = (tab: BoardTab) => {
    setBoardTab(tab);
    riker.setMode(ViewMode.board);
  };
  // The selected task's Canvas tab; a row with no tabs says so.
  const toTaskTab = (tab: TaskTab) => {
    const item = riker.selected();
    if (item?.type !== "task" || !hasTabs(item.task)) {
      showToast("No tabs here: select a work task first");
      return;
    }
    goToTab(item.task.id, tab);
    riker.setMode(ViewMode.chat);
    focus.setActivePane("canvas");
  };
  const pollNow = () => {
    showToast("Checking GitHub and Slack...");
    riker.spawn("pollNow", () => riker.engine.pollNow());
  };
  // A row found from the Board opens in Chat, where the Canvas is. A jump
  // lands on the rail, never attached: the row it picks may be another
  // agent's terminal, and keys must not start going to it unasked.
  const openFromSearch = (key: string) => {
    if (key === INBOX_KEY) {
      setBoardTab(BoardTab.inbox);
      riker.setMode(ViewMode.board);
      return;
    }
    if (focus.isPaneFocused("canvas")) {
      focus.setActivePane("rail");
    }
    riker.goTo(key);
  };
  const history = (direction: 1 | -1) => {
    if (!riker.history(direction)) {
      showToast(
        direction < 0 ? "Nowhere further back" : "Nowhere further forward",
      );
    }
  };
  // Newest move first; one that cannot be undone, or whose task changed
  // since, says so and leaves the stack, so ctrl+z again reaches the one
  // before it.
  const undo = () =>
    riker.spawn("undo", () =>
      riker.run(riker.desk.undo()).then(
        (r) => showToast(r.text, r.ok ? 3000 : 5000, r.ok ? "info" : "error"),
        (err) =>
          showToast(
            `Could not undo: ${err instanceof Error ? err.message : String(err)}`,
            5000,
            "error",
          ),
      ),
    );
  const advisor = () => {
    showToast("The Advisor is reading your work...");
    riker.spawn("advisorNow", () => riker.engine.advisorNow());
  };

  useScope(
    "app",
    {
      [Commands.APP_QUIT]: unlessTyping(quit),
      [Commands.PALETTE_OPEN]: unlessTyping(() => openModal("palette")),
      [Commands.HELP_OPEN]: unlessTyping(() => openModal("help")),
      [Commands.SIDEBAR_TOGGLE]: toggleSidebar,
      [Commands.FOCUS_NEXT]: focus.cyclePane,
      [Commands.VIEW_TOGGLE]: unlessTyping(toggleView),
      [Commands.NEW_TASK]: unlessTyping(actions.newTask),
      [Commands.REPOS]: unlessTyping(() =>
        riker.spawn("showRepos", () => actions.showRepos()),
      ),
      [Commands.GOTO_RAIL]: unlessTyping(() => toPane("rail")),
      [Commands.GOTO_CANVAS]: unlessTyping(() => {
        // A live agent under the task's tabs comes back.
        const item = riker.selected();
        if (item?.type === "task") {
          showAgent(item.task.id);
        }
        toPane("canvas");
      }),
      [Commands.CANVAS_TAB_1]: unlessTyping(() => toTaskTab(TaskTab.brief)),
      [Commands.CANVAS_TAB_2]: unlessTyping(() => toTaskTab(TaskTab.notes)),
      [Commands.CANVAS_TAB_3]: unlessTyping(() => toTaskTab(TaskTab.updates)),
      [Commands.BOARD_TAB_1]: unlessTyping(() => toBoard(BoardTab.wins)),
      [Commands.BOARD_TAB_2]: unlessTyping(() => toBoard(BoardTab.columns)),
      [Commands.BOARD_TAB_3]: unlessTyping(() => toBoard(BoardTab.knowledge)),
      [Commands.BOARD_TAB_4]: unlessTyping(() => toBoard(BoardTab.inbox)),
      [Commands.BOARD_TAB_5]: unlessTyping(() => toBoard(BoardTab.cost)),
      [Commands.BOARD_TAB_6]: unlessTyping(() => toBoard(BoardTab.docs)),
      [Commands.BOARD_TAB_7]: unlessTyping(() => toBoard(BoardTab.timers)),
      [Commands.POLL_NOW]: pollNow,
      [Commands.DOCS_OPEN]: unlessTyping(actions.docs),
      [Commands.STATUS_OPEN]: unlessTyping(() => openModal("status")),
      [Commands.SETTINGS_OPEN]: unlessTyping(() => openModal("settings")),
      [Commands.WALK_NEXT]: unlessTyping(() => {
        riker.setMode(ViewMode.chat);
        actions.walk(1);
      }),
      [Commands.WALK_PREV]: unlessTyping(() => actions.walk(-1)),
      [Commands.SEARCH_OPEN]: unlessTyping(() => openModal("search")),
      [Commands.HISTORY_FORWARD]: unlessTyping(() => history(1)),
      [Commands.UNDO]: unlessTyping(undo),
    },
    { target: () => layout },
  );

  // Back and Home mean the same from a dialog with no text box (outside the
  // layout) as from a pane: a layer with no target, below every other. Back
  // leaves the dialog or the Canvas first, so it lands on the rail.
  const leaveAll = () => {
    if (focus.isModalOpen()) {
      closeModal();
    }
    if (focus.isPaneFocused("canvas") || focus.isPaneFocused("input")) {
      focus.setActivePane("rail");
    }
  };
  useScope(
    "app",
    {
      [Commands.HISTORY_BACK]: unlessTyping(() => {
        leaveAll();
        history(-1);
      }),
      // Out of the box first: Home focuses its own box afresh, and a box
      // that keeps focus across the switch loses its field's.
      [Commands.GO_HOME]: () => {
        leaveAll();
        riker.goHome();
      },
    },
    { priority: ANYWHERE_PRIORITY },
  );

  // Moves with no key of their own; everything with a key comes from the
  // keymap (palette.ts).
  const paletteExtras = (): PaletteExtra[] => [
    {
      id: "advisor",
      group: "Connections",
      label: "Run the Advisor now",
      run: advisor,
    },
    {
      id: "edit-config",
      group: PaletteGroup.anywhere,
      label: "Edit config",
      hint: "config.json",
      run: actions.editConfig,
    },
    ...Object.values(DocName).map((name) => ({
      id: `doc-${name}`,
      group: "Docs",
      label: `Edit ${name}`,
      hint: DOC_PURPOSE[name].slice(0, 24),
      run: () => actions.openEditor(docPath(name), name),
    })),
  ];

  // Runs the command as its key would, from the pane the palette was opened
  // over (a modal holds focus while it is open).
  const runCommand = (cmd: string) => {
    const result = keymap.dispatchCommand(cmd, {
      focused: focus.activePaneTarget() ?? null,
    });
    if (!result.ok) {
      log.info(`palette: ${cmd} did not run (${result.reason})`);
    }
  };

  function Palette(props: {
    ctx: Accessor<HelpCtx>;
    subject?: Accessor<string | null>;
  }) {
    const bindings = useFocusBindings(() => props.ctx());
    const entries = (): PaletteAction[] =>
      paletteEntries(bindings(), props.ctx(), [
        ...paletteExtras(),
        ...(opts.extraPalette?.() ?? []),
      ]).map((e) => ({
        id: e.id,
        label: e.label,
        hint: e.hint,
        // Context is a short list about one row: no headers.
        group: riker.paletteMode() === PaletteMode.ALL ? e.group : undefined,
        inContext: e.inContext,
        run: () => {
          const cmd = e.cmd;
          if (cmd) {
            runCommand(cmd);
          } else {
            e.run?.();
          }
        },
      }));
    const title = () => {
      if (riker.paletteMode() === PaletteMode.ALL) {
        return "All commands";
      }
      const subject = props.subject?.();
      return subject ? `Commands · ${subject}` : "Commands";
    };
    return (
      <CommandPalette
        actions={entries()}
        title={title()}
        mode={riker.paletteMode()}
        onModeChange={riker.setPaletteMode}
        onClose={closeModal}
      />
    );
  }

  function Modals(props: {
    ctx: Accessor<HelpCtx>;
    subject?: Accessor<string | null>;
  }) {
    return (
      <>
        <Show when={activeModal() === "palette"}>
          <Palette ctx={props.ctx} subject={props.subject} />
        </Show>
        <Show when={activeModal() === "help"}>
          <FocusHelp
            ctx={() => props.ctx()}
            onClose={closeModal}
            header={riker.mode() === ViewMode.chat ? <RailLegend /> : undefined}
            footer={
              <box flexDirection="column">
                <text fg={theme.textMuted}>
                  {`Nothing goes out until you press ${key(Commands.SEND)} and confirm.`}
                </text>
                <text fg={theme.textMuted}>
                  Click a row or a tab to go there; drag over text to copy it.
                  Config mouse: false leaves the mouse to your terminal.
                </text>
              </box>
            }
          />
        </Show>
        <Show when={activeModal() === "search"}>
          <SearchModal onClose={closeModal} onPick={openFromSearch} />
        </Show>
        <Show when={activeModal() === "status"}>
          <StatusModal
            onClose={closeModal}
            onAdvisor={advisor}
            onPoll={pollNow}
          />
        </Show>
        <Show when={activeModal() === "settings"}>
          <SettingsModal
            state={settings}
            onClose={closeModal}
            onEditJson={editSetting}
          />
        </Show>
        <Show when={activeModal() === "dialog" && dialogs.dialog()}>
          {(render: Accessor<() => JSX.Element>) => render()()}
        </Show>
      </>
    );
  }

  return { dialogs, actions, layoutRef: (r) => (layout = r), Modals };
}
