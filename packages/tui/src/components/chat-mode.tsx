// Chat: the rail beside the Canvas. The regular workflow - walk what waits,
// one item at a time, each task one chat.

import { RailLens } from "@riker/core/my-prs";
import { ChildKind, childKind } from "../rail-child";
import { selectedReview } from "./review-view";
import { createEffect, createMemo, Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useFocus, useTheme, WhichKey } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { isClosed, taskRef } from "@riker/core/rows";
import { AgentState, Kind } from "@riker/core/types";
import { KEY_GROUP_EMPTY, type HelpCtx } from "../keymap";
import { Canvas, showsTabs } from "./canvas";
import { tabFor, TaskTab } from "./task-tabs";
import { ProjectTab, projectTab } from "./plan-tab";
import { RikerFooter, WHICH_KEY_INSET } from "./footer";
import { Rail, RAIL_WIDTH } from "./rail";
import { useShell } from "./shell";
import { PaletteGroup, type PaletteExtra } from "../palette";
import { actionsFor } from "@riker/core/task-actions";
import { OPEN_REVIEW_TITLE } from "@riker/core/guide-turn";
import { overseerCandidates } from "@riker/core/manager";
import { noteRef } from "@riker/core/task-notes";
import { LINK_COMMANDS, linkDigit, linkLabel, rowLinks } from "../link-keys";

export function ChatMode() {
  const riker = useRiker();
  const theme = useTheme();
  const terminals = useTerminals();
  const dims = useTerminalDimensions();
  const { sidebarVisible, isPaneFocused, setActivePane } = useFocus();
  const shell = useShell({
    typing: () => isPaneFocused("input"),
    extraPalette: () => taskActionEntries(),
  });

  // A task overseeing its project can become the project's manager: offered
  // on the task, and on the project for the tasks that read as one.
  const managerEntries = (): PaletteExtra[] => {
    const item = isPaneFocused("rail") ? riker.cursorItem() : riker.selected();
    if (item?.type === "project") {
      if (riker.manager(item.project.id)) {
        return [];
      }
      return overseerCandidates(riker.tasksForProject(item.project.id)).map(
        (t) => ({
          id: `manager-${t.id}`,
          group: PaletteGroup.row,
          label: `Make ${taskRef(t.id)} ${t.title} its manager`,
          inContext: true,
          run: () => shell.actions.promoteManager(t),
        }),
      );
    }
    if (item?.type !== "task") {
      return [];
    }
    const task = riker.task(item.task.id);
    if (
      !task?.project_id ||
      task.kind === Kind.home ||
      task.kind === Kind.system
    ) {
      return [];
    }
    if (riker.manager(task.project_id)) {
      return [];
    }
    return [
      {
        id: "manager-promote",
        group: PaletteGroup.row,
        label: "Make it its project's manager",
        inContext: true,
        run: () => shell.actions.promoteManager(task),
      },
    ];
  };

  // Each link on the row, by its title: l's digits, which the palette
  // leaves out since their words are only "open link 3".
  const linkEntries = (): PaletteExtra[] =>
    (linksHere() ?? []).map((l, i) => ({
      id: `link-${i}`,
      group: PaletteGroup.row,
      label: `Open ${linkLabel(l)}`,
      hint: i < LINK_COMMANDS.length ? `l${linkDigit(i)}` : undefined,
      inContext: true,
      run: () => shell.actions.openLink(l.url),
    }));

  // Every action that applies to the row the keys act on, one entry each.
  const taskActionEntries = (): PaletteExtra[] => {
    const item = isPaneFocused("rail") ? riker.cursorItem() : riker.selected();
    if (item?.type !== "task") {
      return managerEntries().concat(linkEntries());
    }
    const task = riker.task(item.task.id);
    if (!task) {
      return [];
    }
    return actionsFor(riker.store, riker.desk.config(), task)
      .map((a): PaletteExtra => ({
        id: `action-${a.name}`,
        group: PaletteGroup.row,
        label: `Action: ${a.title}`,
        hint: a.key ?? ".",
        inContext: true,
        run: () => shell.actions.runAction(task, a.name),
      }))
      .concat(
        riker.desk.hasGuideReview(task.id)
          ? [
              {
                id: "action-guide-review",
                group: PaletteGroup.row,
                label: `Action: ${OPEN_REVIEW_TITLE}`,
                hint: ".",
                inContext: true,
                run: () =>
                  riker.spawn("openGuideReview", () =>
                    shell.actions.openGuideReview(task),
                  ),
              },
            ]
          : [],
      )
      .concat(managerEntries())
      .concat(linkEntries())
      .concat(
        riker.notesLeft(task.id).map((n): PaletteExtra => ({
          id: `note-off-${n.id}`,
          group: PaletteGroup.row,
          label: `Take ${noteRef(n.id)} off (${n.author}: ${n.body.slice(0, 40)})`,
          inContext: true,
          run: () => shell.actions.takeNoteOff(task.id, n.id),
        })),
      );
  };

  // `a` from anywhere (the Board too) lands in Home's box.
  createEffect(() => {
    if (!riker.wantsInput() || riker.selectedKey() !== `t${riker.homeId}`) {
      return;
    }
    riker.setWantsInput(false);
    setActivePane("input");
  });

  createEffect(() => {
    if (!riker.wantsCanvas()) {
      return;
    }
    riker.setWantsCanvas(false);
    setActivePane("canvas");
  });

  // A key on the rail acts on the row under the cursor; on the Canvas, on the
  // selected row.
  const canvasActions = shell.actions.taskActions(
    riker.selected,
    () => setActivePane("input"),
    () => selectedReview(riker),
  );
  const railActions = shell.actions.taskActions(riker.cursorItem, () => {
    riker.select(riker.cursorKey());
    setActivePane("input");
  });

  // On a project's row, the line goes to its manager (made on the first).
  const onSay = (text: string) => {
    const item = riker.selected();
    if (item?.type === "project") {
      return shell.actions.sayToProject(item.project.id, text);
    }
    if (item?.type !== "task") {
      return;
    }
    const task = riker.task(item.task.id);
    if (task) {
      shell.actions.say(task, text);
    }
  };

  const onCompose = (initial: string, keep: (text: string) => void) => {
    const item = riker.selected();
    if (item?.type === "project") {
      return shell.actions.compose(
        riker.desk.ensureManager(item.project.id),
        initial,
        keep,
      );
    }
    if (item?.type !== "task") {
      return;
    }
    const task = riker.task(item.task.id);
    if (task) {
      shell.actions.compose(task, initial, keep);
    }
  };

  const baseCtx = createMemo((): HelpCtx => {
    const item = isPaneFocused("rail") ? riker.cursorItem() : riker.selected();
    if (!item) {
      return {
        item: null,
        kind: null,
        hasDraft: false,
        live: false,
        coding: false,
        started: false,
        pr: false,
      };
    }
    if (item.type === "project") {
      // A project's row stops its manager's turn.
      const manager = riker.manager(item.project.id);
      return {
        item: "project",
        kind: null,
        hasDraft: false,
        live: manager?.agent_state === AgentState.working,
        coding: false,
        started: false,
        pr: false,
        inProject: true,
        synced: riker.syncStatus(item.project.id) !== null,
        projectDone: Boolean(riker.project(item.project.id)?.done_at),
      };
    }
    // A PR in the PR lens no task has: open it, show it in ghdash, or make
    // it a task.
    if (item.type === "pr") {
      return {
        item: "pr",
        kind: null,
        hasDraft: false,
        live: false,
        coding: false,
        started: false,
        pr: true,
      };
    }
    const t = item.task;
    const child = isPaneFocused("rail") ? childKind(item) : null;
    const live =
      t.agent_state === AgentState.working ||
      Boolean(terminals.forTask(t.id)?.running) ||
      riker.isLive(t);
    return {
      item: "task",
      kind: t.kind,
      hasDraft: riker.pending().has(t.id),
      live,
      coding: t.kind === Kind.coding,
      started: !riker.briefEditable(t.id),
      stepBrief: riker.desk.stepBrief(t.id) !== null,
      // A nested row is its own Subject: P only on a PR's or a review's.
      pr: child
        ? child === ChildKind.pr || child === ChildKind.review
        : riker.taskPr(t) !== null,
      child,
      closed: isClosed(t),
      inProject: t.project_id !== null,
      actions: actionsFor(
        riker.store,
        riker.desk.config(),
        riker.task(t.id) ?? t,
      ).map((a) => a.name),
      actionRunning: riker.actionRunning(t.id),
    };
  });

  // The selected task's tabs show, and the Canvas has the keys.
  const canvasTabs = () => {
    const item = riker.selected();
    if (!isPaneFocused("canvas") || item?.type !== "task") {
      return false;
    }
    const t = riker.task(item.task.id);
    return Boolean(t && showsTabs(riker.store, terminals, t, riker.isLive(t)));
  };

  // What the palette's context mode is about: the row the keys act on.
  const subject = (): string | null => {
    const item = isPaneFocused("rail") ? riker.cursorItem() : riker.selected();
    if (!item) {
      return null;
    }
    if (item.type === "project") {
      return `project ${item.project.name}`;
    }
    if (item.type === "pr") {
      return `${item.mine.repo}#${item.mine.number} ${item.mine.title}`;
    }
    return `${taskRef(item.task.id)} ${item.task.title}`;
  };

  const canvasLeft = () => (sidebarVisible() ? RAIL_WIDTH + 2 : 0);

  const updatesTab = () => {
    const item = riker.selected();
    return (
      canvasTabs() &&
      item?.type === "task" &&
      tabFor(riker, item.task.id) === TaskTab.updates
    );
  };

  // The links l and a digit open: the row's the keys act on, none while a
  // text box or a terminal takes the keys.
  const linksHere = createMemo(() =>
    isPaneFocused("input") || terminals.attached() !== null
      ? null
      : rowLinks(
          isPaneFocused("rail") ? riker.cursorItem() : riker.selected(),
          riker,
        ),
  );

  // The selected project's Plan tab shows, and the Canvas has the keys.
  const planTab = () => {
    const item = riker.selected();
    return (
      isPaneFocused("canvas") &&
      item?.type === "project" &&
      riker.plan(item.project.id) !== null &&
      projectTab(item.project.id) === ProjectTab.plan
    );
  };

  const ctx = createMemo((): HelpCtx => ({
    ...baseCtx(),
    canvasTabs: canvasTabs(),
    reviewShown: isPaneFocused("canvas") && selectedReview(riker) !== null,
    updatesTab: updatesTab(),
    planTab: planTab(),
    typing: isPaneFocused("input"),
    filtered: riker.railFilter().size > 0,
    prLens: riker.lens() === RailLens.prs,
    reviewsLens: riker.lens() === RailLens.reviews,
    attached: terminals.attached() !== null,
    linkTitles: (linksHere() ?? []).map(linkLabel),
  }));

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={theme.background}
    >
      <box ref={shell.layoutRef} flexDirection="row" flexGrow={1}>
        <Show when={sidebarVisible()}>
          <Rail actions={railActions} />
        </Show>
        <box flexDirection="column" flexGrow={1}>
          <Canvas actions={canvasActions} onSay={onSay} onCompose={onCompose} />
          <RikerFooter ctx={ctx} left={canvasLeft()} />
          <box height={1} flexShrink={0} />
        </box>
      </box>
      <WhichKey
        ctx={ctx}
        empty={KEY_GROUP_EMPTY}
        left={canvasLeft() + WHICH_KEY_INSET}
        bottom={3}
      />
      <shell.Modals ctx={ctx} subject={subject} />
      <Show when={dims().width < 80}>
        <text fg={theme.warning}>widen the terminal for the full rail</text>
      </Show>
    </box>
  );
}
