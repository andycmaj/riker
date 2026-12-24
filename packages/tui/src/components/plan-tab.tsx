// A plan-driven project's Canvas has two tabs: its manager's chat and its
// Plan (core/plan.ts). The Plan draws the file as written, each step a row
// with the rail's chip for its work, read from that work and never from the
// checkbox; a step whose checkbox says otherwise says so. The cursor walks
// the steps (j/k), Enter selects the step's task. Under each step is its
// brief or indented body, folded to a `…` mark: space folds or unfolds the
// step under the cursor, p,z every step; a done step starts folded. A
// step marked riker:hold says `hold`: it waits for the owner's start. With
// auto-start on, a line over the plan says what goes next or where it
// waits, and a step whose turn it is but cannot go says why. A bar over it
// all fills with the steps done, counted as the project row counts them
// (the reading's `done`); it gives up width before the count does. A
// bucket has no plan, so no tabs.
//
// The view follows the cursor: its row is on screen after every key that
// moves it and every change of layout, until the owner scrolls away with
// the mouse. A page scrolls the view and takes the cursor along.
//
// The tab, the cursor and what is unfolded are kept per project for the
// session; a project not yet switched opens on its chat.

import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import type { Renderable, ScrollBoxRenderable } from "@opentui/core";
import {
  contrastingForeground,
  useFocus,
  useTheme,
  type Theme,
  type ThemeColor,
} from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { Lane } from "@riker/core/lanes";
import {
  planFile,
  planLines,
  taskState,
  type PlanLine,
  type PlanReading,
  type StepWork,
} from "@riker/core/plan";
import { prChip } from "@riker/core/pr";
import { isClosed, taskRef } from "@riker/core/rows";
import { subjectKey } from "@riker/core/subjects";
import type { ProjectRow, TaskRow } from "@riker/core/types";
import { Commands } from "../commands";
import { type TaskItem, useTaskStanding } from "./rail-row-shell";
import { KeyHints, onPress, toneColor, useKeyFor, useLaneMeta } from "./ui";

export const ProjectTab = { chat: "chat", plan: "plan" } as const;
export type ProjectTab = (typeof ProjectTab)[keyof typeof ProjectTab];

const [tabs, setTabs] = createSignal<ReadonlyMap<number, ProjectTab>>(
  new Map(),
);
// The step under the cursor, by its place among the plan's steps.
const [cursors, setCursors] = createSignal<ReadonlyMap<number, number>>(
  new Map(),
);

// A step folded or not, by the owner's word, keyed by its task (a made
// step) or its text; a step not in here is folded when it is done.
const [folds, setFolds] = createSignal<
  ReadonlyMap<number, ReadonlyMap<string, boolean>>
>(new Map());

const foldKey = (w: StepWork) =>
  w.step.task !== null ? `t${w.step.task}` : `s${w.step.text}`;

const hasBody = (w: StepWork) => Boolean(w.brief.trim() || w.step.body.trim());

export function stepOpen(projectId: number, w: StepWork): boolean {
  return folds().get(projectId)?.get(foldKey(w)) ?? !w.done;
}

function setOpen(projectId: number, ws: StepWork[], open: boolean): void {
  setFolds((m) => {
    const mine = new Map(m.get(projectId) ?? []);
    for (const w of ws) {
      mine.set(foldKey(w), open);
    }
    return new Map(m).set(projectId, mine);
  });
}

// Space on the Plan: the step under the cursor folds or unfolds. False when
// it has nothing under it.
export function toggleStep(reading: PlanReading, projectId: number): boolean {
  const w = reading.work[planCursor(projectId, reading.work.length)];
  if (!w || !hasBody(w)) {
    return false;
  }
  setOpen(projectId, [w], !stepOpen(projectId, w));
  return true;
}

// p,z: every step folds when any is open, else every step unfolds.
export function toggleAllSteps(
  reading: PlanReading,
  projectId: number,
): boolean {
  const ws = reading.work.filter(hasBody);
  if (!ws.length) {
    return false;
  }
  setOpen(projectId, ws, !ws.some((w) => stepOpen(projectId, w)));
  return true;
}

export function projectTab(projectId: number): ProjectTab {
  return tabs().get(projectId) ?? ProjectTab.chat;
}

export function setProjectTab(projectId: number, tab: ProjectTab): void {
  setTabs((m) => new Map(m).set(projectId, tab));
}

// Kept in range of a plan that may have lost steps since.
export function planCursor(projectId: number, steps: number): number {
  return Math.max(0, Math.min(cursors().get(projectId) ?? 0, steps - 1));
}

// A page stopped inside a brief longer than the view, so the cursor's row is
// off screen and following it would undo the page. Any next move ends it.
let insideBrief = false;

function setPlanCursor(projectId: number, at: number, inside = false): void {
  insideBrief = inside;
  setCursors((m) => new Map(m).set(projectId, at));
}

// j/k and g,g/G on the Plan: the cursor moves over the steps. False when
// there are none, so the key scrolls instead.
export function movePlanCursor(
  reading: PlanReading,
  projectId: number,
  to: number | "top" | "bottom",
): boolean {
  const n = reading.work.length;
  if (!n) {
    return false;
  }
  const at = planCursor(projectId, n);
  setPlanCursor(
    projectId,
    to === "top"
      ? 0
      : to === "bottom"
        ? n - 1
        : Math.max(0, Math.min(n - 1, at + to)),
  );
  return true;
}

// Where a step's row is among the scrolled lines, read from the layout tree:
// a renderable off screen keeps the size it had when last drawn, none if it
// never was, and scrollChildIntoView would stop a row short of it. Null
// before the row's first layout.
function stepRow(
  box: ScrollBoxRenderable,
  id: string,
): { top: number; bottom: number } | null {
  const row = box.content.findDescendantById(id);
  if (!row) {
    return null;
  }
  let top = 0;
  for (
    let r: Renderable | null = row;
    r && r !== box.content;
    r = r.parent as Renderable | null
  ) {
    top += r.getLayoutNode().getComputedTop();
  }
  const height = row.getLayoutNode().getComputedHeight();
  return Number.isNaN(height) ? null : { top, bottom: top + height };
}

// A page on the Plan: the view scrolls, and a cursor it left behind goes to
// the nearest step on screen. Under a brief longer than the view no step's
// row is, so the cursor goes to the step the brief belongs to.
export function pagePlan(
  box: ScrollBoxRenderable,
  reading: PlanReading,
  projectId: number,
  pages: number,
): void {
  box.scrollBy(pages, "viewport");
  const top = box.scrollTop;
  const bottom = top + box.viewport.height;
  const rows = reading.work.map((_, i) => stepRow(box, stepId(projectId, i)));
  const inView = rows.flatMap((r, i) =>
    r && r.top >= top && r.bottom <= bottom ? [i] : [],
  );
  if (inView.includes(planCursor(projectId, rows.length))) {
    return;
  }
  const at = inView.length
    ? inView[pages > 0 ? 0 : inView.length - 1]
    : rows.findLastIndex((r) => r !== null && r.top < top);
  if (at >= 0) {
    setPlanCursor(projectId, at, !inView.length);
  }
}

// The task Enter goes to: the step's first one still open, else its first.
export function stepTask(
  reading: PlanReading,
  projectId: number,
): TaskRow | null {
  const w = reading.work[planCursor(projectId, reading.work.length)];
  if (!w) {
    return null;
  }
  return w.tasks.find((t) => !isClosed(t)) ?? w.tasks[0] ?? null;
}

const stepId = (projectId: number, i: number) => `plan-${projectId}-${i}`;

interface Chip {
  text: string;
  color: ThemeColor;
  taskId?: number;
}

// Each piece of a step's work as the rail shows it: a task's lane mark and
// word, a closed one's state, a PR's chip, a link to nothing.
function useWorkChips(): (w: StepWork, theme: Theme) => Chip[] {
  const riker = useRiker();
  const standing = useTaskStanding();
  const metaOf = useLaneMeta();
  const railRow = (id: number): TaskItem | null => {
    const row = riker
      .items()
      .find((i) => i.type === "task" && !i.copy && i.task.id === id);
    return row?.type === "task" ? row : null;
  };
  return (w, theme) => [
    ...w.tasks.map((t): Chip => {
      const row = railRow(t.id);
      if (row) {
        const s = standing(row, theme);
        return {
          text: `${s.view.mark} ${taskRef(t.id)} ${s.word}`,
          color: s.view.markColor,
          taskId: t.id,
        };
      }
      const done = metaOf(Lane.done);
      return {
        text: `${done.mark} ${taskRef(t.id)} ${taskState(t)}`,
        color: toneColor(theme, done.tone),
        taskId: t.id,
      };
    }),
    ...w.loose.map((a) => ({ text: `${a} missing`, color: theme.error })),
    ...w.outside.map((a): Chip => {
      const key = subjectKey(a);
      const pr = key ? riker.prStatus(key) : null;
      if (pr) {
        const chip = prChip(pr);
        return { text: chip.text, color: toneColor(theme, chip.tone) };
      }
      return { text: `↗ ${key ?? a}`, color: theme.textMuted };
    }),
  ];
}

export function ProjectTabBar(props: { projectId: number; counts: string }) {
  const theme = useTheme();
  const key = useKeyFor();
  const entries = () => [
    { tab: ProjectTab.chat, label: "Chat", cmd: Commands.PROJECT_TALK },
    {
      tab: ProjectTab.plan,
      label: `Plan ${props.counts}`,
      cmd: Commands.PLAN_TAB,
    },
  ];
  return (
    <box
      flexDirection="row"
      paddingLeft={2}
      paddingTop={1}
      gap={2}
      flexShrink={0}
    >
      <For each={entries()}>
        {(t) => {
          const on = () => projectTab(props.projectId) === t.tab;
          return (
            <text
              fg={on() ? contrastingForeground(theme.primary) : theme.textMuted}
              bg={on() ? theme.primary : undefined}
              onMouseDown={onPress(() => setProjectTab(props.projectId, t.tab))}
            >{` ${key(t.cmd)} ${t.label} `}</text>
          );
        }}
      </For>
    </box>
  );
}

// Past this the bar reads no better, and short of the least it is noise.
const BAR_MAX = 40;
const BAR_MIN = 4;

// The bar's cells and the count beside it, in `width` columns. A plan with
// no steps has neither; a narrow one keeps the count and drops the bar.
// Some but not all done never draws empty or full.
export function planProgress(
  done: number,
  total: number,
  width: number,
): { filled: string; empty: string; count: string } | null {
  if (total <= 0) {
    return null;
  }
  const count = `${done}/${total} steps done`;
  const cells = Math.min(BAR_MAX, width - count.length - 1);
  if (cells < BAR_MIN) {
    return { filled: "", empty: "", count };
  }
  const lit =
    done <= 0
      ? 0
      : done >= total
        ? cells
        : Math.min(cells - 1, Math.max(1, Math.round((done / total) * cells)));
  return {
    filled: "█".repeat(lit),
    empty: "░".repeat(cells - lit),
    count,
  };
}

function PlanProgress(props: { reading: PlanReading; width: number }) {
  const theme = useTheme();
  const bar = () =>
    planProgress(
      props.reading.done,
      props.reading.work.length,
      props.width - 4,
    );
  return (
    <Show when={bar()}>
      {(b: () => NonNullable<ReturnType<typeof planProgress>>) => (
        <box paddingLeft={2} paddingRight={2} paddingTop={1} flexShrink={0}>
          <text>
            <span style={{ fg: theme.success }}>{b().filled}</span>
            <span style={{ fg: theme.textMuted }}>{b().empty}</span>
            <span style={{ fg: theme.text }}>
              {b().filled || b().empty ? ` ${b().count}` : b().count}
            </span>
          </text>
        </box>
      )}
    </Show>
  );
}

export function PlanTab(props: {
  projectId: number;
  reading: PlanReading;
  width: number;
  scrollRef: (r: ScrollBoxRenderable) => void;
  onOpen: (taskId: number) => void;
}) {
  const riker = useRiker();
  const theme = useTheme();
  const key = useKeyFor();
  const { isPaneFocused } = useFocus();
  const chips = useWorkChips();
  let scroll: ScrollBoxRenderable | undefined;

  // Each line with its step's place among the steps.
  const lines = createMemo(() => {
    let step = -1;
    return planLines(props.reading).map((l) => ({
      line: l,
      step: l.kind === "step" ? ++step : -1,
    }));
  });
  const cursor = createMemo(() =>
    planCursor(props.projectId, props.reading.work.length),
  );

  // Where following last left the view: elsewhere, the owner scrolled. Null
  // until the next layout, which places the cursor whatever the view shows.
  let left: number | null = null;
  const follow = () => {
    if (!scroll || insideBrief) {
      return;
    }
    const id = stepId(props.projectId, cursor());
    const row = stepRow(scroll, id);
    if (!row) {
      // A new reading rebuilds every row. The step's box, unlike the row in
      // it, is laid out off screen too.
      left = null;
      scroll.content.findDescendantById(id)?.parent?.once("resize", laidOut);
      return;
    }
    const view = scroll.viewport.height;
    let want = scroll.scrollTop;
    if (row.top < want || row.bottom - row.top >= view) {
      want = row.top;
    } else if (row.bottom > want + view) {
      want = row.bottom - view;
    }
    scroll.scrollTo(want);
    // Short while the scrollbar has yet to hear the content's new height,
    // whose own resize asks again.
    left = scroll.scrollTop === want ? want : null;
  };
  createEffect(
    on(
      () => props.projectId,
      () => (insideBrief = false),
    ),
  );
  createEffect(on([() => props.projectId, cursor], () => follow()));
  // Folds change where the rows are, once laid out.
  createEffect(
    on(
      folds,
      () => {
        insideBrief = false;
        left = null;
      },
      { defer: true },
    ),
  );
  const laidOut = () => {
    if (left === null || left === scroll?.scrollTop) {
      follow();
    }
  };
  const watch = (r: ScrollBoxRenderable) => {
    for (const box of [r.content, r.viewport]) {
      box.on("resize", laidOut);
      onCleanup(() => box.off("resize", laidOut));
    }
  };

  const unplanned = () => props.reading.unplanned;

  // Read again whenever the plan's reading or the switch moves.
  const [auto] = createResource(
    () => ({
      id: props.projectId,
      on: Boolean(riker.project(props.projectId)?.auto_start),
      reading: props.reading,
    }),
    ({ id, on }) =>
      on ? riker.run(riker.desk.autoView(id)) : Promise.resolve(null),
  );
  const autoLine = () => auto.latest?.line ?? null;

  return (
    <box flexDirection="column" flexGrow={1} flexBasis={0}>
      <PlanProgress reading={props.reading} width={props.width} />
      <scrollbox
        ref={(r: ScrollBoxRenderable) => {
          scroll = r;
          watch(r);
          props.scrollRef(r);
        }}
        flexGrow={1}
        flexBasis={0}
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
      >
        <Show when={autoLine()}>
          {(line: () => string) => (
            <text fg={theme.accent} wrapMode="word" marginBottom={1}>
              {line()}
            </text>
          )}
        </Show>
        <For each={lines()}>
          {(l) => (
            <PlanLineView
              line={l.line}
              why={auto.latest?.why.get(l.line.line) ?? ""}
              open={
                l.line.kind === "step" && stepOpen(props.projectId, l.line.work)
              }
              id={stepId(props.projectId, l.step)}
              cursor={l.step >= 0 && l.step === cursor()}
              focused={isPaneFocused("canvas")}
              chips={(w) => chips(w, theme)}
              onPress={() => {
                if (l.step < 0) {
                  return;
                }
                if (l.step === cursor()) {
                  const t = stepTask(props.reading, props.projectId);
                  if (t) {
                    props.onOpen(t.id);
                  }
                  return;
                }
                setPlanCursor(props.projectId, l.step);
              }}
            />
          )}
        </For>
        <Show when={unplanned().length > 0}>
          <box flexDirection="column" marginTop={1}>
            <text fg={theme.warning}>Open tasks no step links</text>
            <For each={unplanned()}>
              {(t) => (
                <text
                  fg={theme.textMuted}
                  wrapMode="word"
                  onMouseDown={onPress(() => props.onOpen(t.id))}
                >{`  ${taskRef(t.id)} ${t.title}`}</text>
              )}
            </For>
          </box>
        </Show>
        <box paddingLeft={1} marginTop={1}>
          <KeyHints
            hints={[
              ["enter", "select the step's task"],
              [key(Commands.CANVAS_UNFOLD), "fold / unfold the step"],
              [key(Commands.PLAN_FOLD_ALL), "fold / unfold all"],
              [key(Commands.PLAN_EDIT), "edit the plan"],
              [key(Commands.AUTO_START), "auto-start on/off"],
              [key(Commands.PROJECT_TALK), "chat"],
            ]}
          />
        </box>
        <Show when={riker.project(props.projectId)}>
          {(p: () => ProjectRow) => (
            <text fg={theme.textMuted} marginTop={1}>
              {planFile(riker.store, p()).replace(
                process.env.HOME ?? "\0",
                "~",
              )}
            </text>
          )}
        </Show>
      </scrollbox>
    </box>
  );
}

function PlanLineView(props: {
  line: PlanLine;
  // Why the step, whose turn it is, does not start by itself.
  why: string;
  // A step's brief or body shows under it.
  open: boolean;
  id: string;
  cursor: boolean;
  focused: boolean;
  chips: (w: StepWork) => Chip[];
  onPress: () => void;
}) {
  const theme = useTheme();
  const l = () => props.line;
  return (
    <Show
      when={l().kind === "step" && l()}
      fallback={<StaticLine line={l()} />}
    >
      {(s: () => Extract<PlanLine, { kind: "step" }>) => {
        const lit = () => props.cursor;
        const bg = () =>
          lit() ? (props.focused ? theme.primary : theme.secondary) : undefined;
        const fg = (c: ThemeColor) =>
          lit() ? contrastingForeground(bg()!) : c;
        const work = () => s().work;
        const disagree = () =>
          s().disagrees
            ? work().step.checked
              ? "ticked, not done"
              : "done, not ticked"
            : "";
        const body = () => s().body;
        return (
          <box flexDirection="column">
            <text
              id={props.id}
              bg={bg()}
              wrapMode="word"
              onMouseDown={onPress(props.onPress)}
            >
              <span style={{ fg: fg(theme.textMuted) }}>
                {`${lit() ? "▸" : " "} `}
              </span>
              <span
                style={{
                  fg: fg(s().disagrees ? theme.warning : theme.textMuted),
                }}
              >
                {work().step.checked ? "[x] " : "[ ] "}
              </span>
              <span
                style={{ fg: fg(work().done ? theme.textMuted : theme.text) }}
              >
                {work().step.text}
              </span>
              <Show when={work().step.hold}>
                <span style={{ fg: fg(theme.warning) }}>{"  hold"}</span>
              </Show>
              <For each={props.chips(work())}>
                {(c) => (
                  <span style={{ fg: fg(c.color) }}>{`  ${c.text}`}</span>
                )}
              </For>
              <Show when={props.why}>
                <span
                  style={{ fg: fg(theme.warning) }}
                >{`  · ${props.why}`}</span>
              </Show>
              <Show when={disagree()}>
                <span
                  style={{ fg: fg(theme.warning) }}
                >{`  · ${disagree()}`}</span>
              </Show>
              <Show when={body().length > 0 && !props.open}>
                <span style={{ fg: fg(theme.textMuted) }}>{"  …"}</span>
              </Show>
            </text>
            <Show when={body().length > 0 && props.open}>
              <box flexDirection="column" paddingLeft={6}>
                <For each={body()}>
                  {(b) => (
                    <text fg={theme.textMuted} wrapMode="word">
                      {b || " "}
                    </text>
                  )}
                </For>
              </box>
            </Show>
          </box>
        );
      }}
    </Show>
  );
}

function StaticLine(props: { line: PlanLine }) {
  const theme = useTheme();
  const l = () => props.line;
  return (
    <Show when={l().kind !== "blank"} fallback={<text> </text>}>
      <text
        wrapMode="word"
        fg={
          l().kind === "title"
            ? theme.primary
            : l().kind === "heading"
              ? theme.secondary
              : theme.text
        }
        attributes={l().kind === "title" || l().kind === "heading" ? 1 : 0}
      >
        {"text" in l() ? (l() as { text: string }).text : ""}
      </text>
    </Show>
  );
}
