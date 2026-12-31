// The app's view of the engine's store. Views read through the read model
// (core/read-model.ts), each read subscribing to the tables it queries. A
// table's signal bumps when its row in table_versions moves: checked on any
// in-process write (store.onChange) and when another process commits (an
// agent's hook; PRAGMA data_version).

import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Accessor,
  type ParentProps,
  type Setter,
} from "solid-js";
import { createRequiredContext, PaletteMode } from "@andycmaj/opentui-app";
import { coalesce } from "@riker/core/coalesce";
import { TABLES, type Table } from "@riker/core/db";
import type { Desk } from "@riker/core/desk";
import { Engine, type EngineStatus } from "@riker/core/engine";
import { laneOf, type BoardColumn, type LaneFacts } from "@riker/core/lanes";
import { count, perfOn, sample, timing } from "@riker/core/perf";
import { readModel, readTally, type ReadModel } from "@riker/core/read-model";
import {
  baseKey,
  cycleFilter as nextFilter,
  expandRail,
  filterCounts,
  filterRail,
  flattenRail,
  foldRail,
  nextKey,
  rowFor,
  Section,
  startedRail,
  walkableKeys,
  type RailFilter,
  type RailItem,
  type RailSection,
} from "@riker/core/rail";
import { lensSections, RailLens, withPrTasks } from "@riker/core/my-prs";
import type { Store } from "@riker/core/store";
import * as Effect from "effect/Effect";
import {
  Engine as EngineService,
  runtimeOf,
  type EngineRuntime,
} from "@riker/core/engine-layer";
import { NavHistory, type Place } from "@riker/core/nav-history";
import { LinkTracker, motionOn, type Link } from "@riker/core/link-state";
import { MotionContext } from "./motion";
import { useRenderPerf } from "./render-perf";
import {
  AgentState,
  type ProjectRow,
  type TaskRow,
  type TurnRow,
} from "@riker/core/types";

// How long a task's Canvas stays open before it counts as looked at.
export const SEEN_AFTER_MS = 1500;
export const ViewMode = { chat: "chat", board: "board" } as const;
export type ViewMode = (typeof ViewMode)[keyof typeof ViewMode];

// The read model's reads sit on the context itself: riker.task(id),
// riker.turns(id), riker.pendingAction(id).
interface RikerContextValue extends ReadModel {
  engine: Engine;
  // A desk call the owner's key made (the Effect a desk method returns), run
  // through the TUI's one runtime as the engine's work: idle waits for it
  // and the runtime's dispose at exit interrupts it. It rejects with what
  // the Effect failed or died with.
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  // The same for an Effect no one awaits: a failure is logged.
  fork: (label: string, effect: Effect.Effect<unknown, unknown>) => void;
  // run and fork for a promise: a desk read of the world (the viewer's
  // command line) or the TUI's own work (a copy to the clipboard).
  track: <T>(work: () => Promise<T>) => Promise<T>;
  spawn: (label: string, work: () => Promise<unknown> | null) => void;
  // The engine's store, for the few views that write through no desk move.
  store: Store;
  // The owner's moves: what the keys and the palette call.
  desk: Desk;
  status: Accessor<EngineStatus>;
  // Each status line as a connection (core/link-state.ts): a poll still
  // waiting for its first answer is connecting, one that hangs past
  // CONNECT_TIMEOUT_MS reads failed until it answers.
  links: Accessor<Record<string, Link>>;
  now: Accessor<Date>;
  spinner: Accessor<string>;
  // A start asked and not answered yet (desk.isStarting): the row and the
  // Canvas say "starting" until the agent is up or the start fails.
  isStarting: (taskId: number) => boolean;
  // A task action set up or running on it (desk.actionsRunning): a,x
  // cancels it.
  actionRunning: (taskId: number) => boolean;
  // A task's latest action turn, from one read shared by every row: each
  // row reading latestActionTurns itself ran the query once per row on
  // every redraw and spinner frame.
  actionTurn: (taskId: number) => TurnRow | undefined;
  // Each open task's next step in words (core/next-step.ts), one read too.
  nextSteps: Accessor<Map<number, string>>;
  // A project by id, from one read shared by every row, as actionTurn.
  projectOf: (projectId: number) => ProjectRow | null;
  // Every row, folded ones included.
  rail: Accessor<RailSection[]>;
  items: Accessor<RailItem[]>;
  // What the rail shows: in the tasks lens, the status filter applied and
  // folded projects' tasks left out (Code Reviews too); in the reviews
  // lens, Code Reviews; in the PR lens, the owner's open PRs by repo. Both
  // lenses then list the other tasks on a PR (withPrTasks). The cursor and
  // the walk move over these.
  shownRail: Accessor<RailSection[]>;
  shownItems: Accessor<RailItem[]>;
  // The selected task's key (`t<id>`, never a copy's row key): what the
  // Canvas shows. A task listed twice (a Win, a Due task) is one
  // selection on either row.
  selectedKey: Accessor<string | null>;
  selected: Accessor<RailItem | null>;
  // The shown row that stands for the selection: the cursor's, when it is
  // on one of the selected task's rows, else the task's own row.
  selectedRowKey: Accessor<string | null>;
  // Selects a row; the rail cursor follows it.
  select: (key: string | null) => void;
  selectTask: (taskId: number) => void;
  // A task selected that has no rail row (done or dropped): its key.
  offRailKey: Accessor<string | null>;
  // The rail's highlight, which moves without changing the selection.
  cursorKey: Accessor<string | null>;
  cursorItem: Accessor<RailItem | null>;
  moveCursor: (key: string | null) => void;
  walk: (direction: 1 | -1) => string | null;
  // Selects a row in Chat from anywhere (the Board too): a jump.
  goTo: (key: string) => void;
  // Back and forward through the places you have been (core/nav-history).
  // False when there is nowhere to go.
  history: (direction: 1 | -1) => boolean;
  // Rows seen lately, most recent first, the selected one left out.
  recent: Accessor<RailItem[]>;
  pending: Accessor<Set<number>>;
  facts: (task: TaskRow) => LaneFacts;
  board: Accessor<Record<BoardColumn, TaskRow[]>>;
  mode: Accessor<ViewMode>;
  setMode: (mode: ViewMode) => void;
  // Projects whose tasks the rail hides under their row.
  folded: Accessor<Set<number>>;
  toggleFold: (projectId: number) => void;
  // Tasks whose +N row is open: every nested PR and thread shows.
  expanded: Accessor<Set<number>>;
  toggleExpand: (taskId: number) => void;
  // The palette's mode, kept for the session and shared by Chat and Board.
  paletteMode: Accessor<PaletteMode>;
  setPaletteMode: (mode: PaletteMode) => void;
  // Whether the go-to list shows done and dropped work, kept for the session.
  searchShowsDone: Accessor<boolean>;
  setSearchShowsDone: (on: boolean) => void;
  // The rail's status filter; empty shows every status.
  railFilter: Accessor<Set<RailFilter>>;
  filterCounts: Accessor<Record<RailFilter, number>>;
  toggleFilter: (filter: RailFilter) => void;
  cycleFilter: () => void;
  clearFilter: () => void;
  // The started filter (F): only tasks whose agent has ever run, with the
  // status filter applied over what it leaves.
  startedOnly: Accessor<boolean>;
  toggleStarted: () => void;
  // Which list the rail shows (core/my-prs.ts); the tasks lens unless the
  // owner asked for another, for the session.
  lens: Accessor<RailLens>;
  setLens: (lens: RailLens) => void;
  // Code Review tasks, which the tasks lens leaves to the reviews lens.
  reviewCount: Accessor<number>;
  // Home: the Assistant's thread, first on the rail.
  homeId: number;
  // Selects Home in Chat and asks for its box to take focus.
  goHome: () => void;
  // Chat focuses the box once it is mounted, then clears this.
  wantsInput: Accessor<boolean>;
  setWantsInput: (on: boolean) => void;
  // The same for the Canvas: an editor just opened there takes the keys.
  wantsCanvas: Accessor<boolean>;
  setWantsCanvas: (on: boolean) => void;
}

const [RikerContext, useRiker] =
  createRequiredContext<RikerContextValue>("Riker");
export { useRiker };

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// With motion off the spinner holds still, but a running turn's clock still
// reads its tick.
const SPIN_MS = 120;
const STILL_TICK_MS = 1000;
// A poll that has not answered by now reads failed. The Advisor is a model
// call, not a connection, and may think as long as it likes.
const CONNECT_TIMEOUT_MS = 60_000;
const NO_TIMEOUT = new Set(["advisor"]);

export function RikerProvider(
  props: ParentProps<{ engine: Engine; runtime?: EngineRuntime }>,
) {
  const engine = props.engine;
  const store = engine.store;
  // index.tsx builds the engine through its layer and hands that runtime
  // down; a test's engine gets one over its own runner, disposed here.
  const runtime = props.runtime ?? runtimeOf(engine);
  if (!props.runtime) {
    onCleanup(() => {
      runtime.dispose().catch(() => undefined);
    });
  }
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
    runtime.runPromise(EngineService.use((e) => e.run(effect)));
  const fork = (label: string, effect: Effect.Effect<unknown, unknown>) => {
    spawn(label, () => run(effect));
  };
  const trackWork = <T,>(work: () => Promise<T>): Promise<T> =>
    runtime.runPromise(EngineService.use((e) => e.track(work)));
  const spawn = (label: string, work: () => Promise<unknown> | null) => {
    runtime.runSync(
      EngineService.use((e) => Effect.sync(() => e.spawn(label, work))),
    );
  };
  // One counter per table; a read subscribes to the ones it queries.
  const tableSignals = new Map<Table, [Accessor<number>, Setter<number>]>(
    TABLES.map((t) => [t, createSignal(0)]),
  );
  const track = (tables: readonly Table[]) => {
    for (const t of tables) {
      tableSignals.get(t)![0]();
    }
  };
  const reads = readModel(store, track, engine.desk);
  let seenTables = store.tableVersions();
  const refresh = () => {
    const started = performance.now();
    const tally = perfOn() ? readTally() : null;
    const next = store.tableVersions();
    const bumped: Table[] = [];
    batch(() => {
      for (const t of TABLES) {
        if (next[t] !== seenTables[t]) {
          bumped.push(t);
          tableSignals.get(t)![1]((v) => v + 1);
        }
      }
    });
    seenTables = next;
    // Solid re-runs the reads over the bumped tables when the batch ends,
    // so this times the whole fan-out a write causes (not the frame).
    if (!tally) {
      return;
    }
    for (const t of bumped) {
      count(`bump.${t}`);
    }
    // A data_version move that bumped no table we track (a write that
    // changed nothing): the redraw cost nothing, but the wakeup still did.
    if (!bumped.length) {
      count("tui.refresh_empty");
    }
    const { reads: reran, top } = tally();
    timing("tui.refresh", performance.now() - started, {
      tables: bumped.join(","),
      reads: reran,
      // The most-run reads: one read run once per rail row is an N+1.
      top,
    });
    sample("tui.refresh_reads", reran, "reads");
  };
  const [status, setStatus] = createSignal(engine.status);
  const [links, setLinks] = createSignal<Record<string, Link>>({});
  const trackers = new Map<string, LinkTracker>();
  const applyLinks = (next: EngineStatus) => {
    for (const [key, s] of Object.entries(next)) {
      let tracker = trackers.get(key);
      if (!tracker) {
        tracker = new LinkTracker({
          timeoutMs: NO_TIMEOUT.has(key) ? null : CONNECT_TIMEOUT_MS,
          onChange: (link) => setLinks((all) => ({ ...all, [key]: link })),
        });
        trackers.set(key, tracker);
      }
      tracker.apply(s);
    }
  };
  const motion = () => motionOn(engine.desk.config());
  const [starting, setStarting] = createSignal<ReadonlySet<number>>(new Set());
  const isStarting = (taskId: number) => starting().has(taskId);
  const [actionRuns, setActionRuns] = createSignal<ReadonlySet<number>>(
    new Set(),
  );
  const actionRunning = (taskId: number) => actionRuns().has(taskId);
  const [now, setNow] = createSignal(new Date());
  const [frame, setFrame] = createSignal(0);
  const [mode, setMode] = createSignal<ViewMode>(ViewMode.chat);
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const [cursorKey, setCursorKey] = createSignal<string | null>(null);
  // Writes come in bursts (a poll files a dozen messages, each with a few
  // writes), and every bump re-runs the views over the tables it touched.
  // One redraw per burst keeps that from churning thousands of native text
  // buffers.
  const redraw = coalesce(refresh);
  useRenderPerf();
  const bump = () => redraw.schedule();

  onMount(() => {
    const offChange = store.onChange(bump);
    applyLinks(engine.status);
    const offStatus = engine.onStatus((s) => {
      setStatus(s);
      applyLinks(s);
    });
    const offStarting = engine.desk.onStarting(setStarting);
    const offActionRuns = engine.desk.onActionRuns(setActionRuns);
    let seen = store.dataVersion();
    const poll = setInterval(() => {
      const v = store.dataVersion();
      if (v !== seen) {
        seen = v;
        count("tui.data_version");
        bump();
      }
    }, 400);
    const clock = setInterval(() => setNow(new Date()), 30_000);
    onCleanup(() => {
      offChange();
      offStatus();
      offStarting();
      offActionRuns();
      clearInterval(poll);
      clearInterval(clock);
      for (const t of trackers.values()) {
        t.dispose();
      }
      redraw.cancel();
    });
  });

  const pending = createMemo(() => reads.tasksWithPendingAction());
  const actionTurns = createMemo(() => reads.latestActionTurns());
  const actionTurn = (taskId: number) => actionTurns().get(taskId);
  // Read again on every turns write, so rows hear only of a step that moved.
  const nextSteps = createMemo(() => reads.nextSteps(), undefined, {
    equals: (a, b) =>
      a.size === b.size && [...b].every(([id, step]) => a.get(id) === step),
  });
  const projectsById = createMemo(() => reads.projectsById());
  const projectOf = (projectId: number) =>
    projectsById().get(projectId) ?? null;

  // Kept in kv by the desk, so a restart opens the rail folded as it was.
  const [folded, setFolded] = createSignal<Set<number>>(
    engine.desk.foldedProjects(),
  );
  const setFold = (projectId: number, on: boolean) => {
    if (folded().has(projectId) === on) {
      return;
    }
    const next = new Set(folded());
    if (on) {
      next.add(projectId);
    } else {
      next.delete(projectId);
    }
    setFolded(next);
    engine.desk.setFoldedProjects(next);
  };

  const homeId = reads.home().id;
  const [wantsInput, setWantsInput] = createSignal(false);
  const [wantsCanvas, setWantsCanvas] = createSignal(false);

  const rail = createMemo(() => reads.rail(now(), pending()));

  const items = createMemo(() => flattenRail(rail()));
  const [railFilter, setRailFilter] = createSignal<Set<RailFilter>>(new Set());
  const [paletteMode, setPaletteMode] = createSignal<PaletteMode>(
    PaletteMode.CONTEXT,
  );
  const [searchShowsDone, setSearchShowsDone] = createSignal(false);
  const [startedOnly, setStartedOnly] = createSignal(false);
  // Read only while on: sessions change with every step an agent takes.
  // Code Reviews is a lens of its own; the status filters narrow the tasks.
  const taskRail = createMemo(() => lensSections(rail(), RailLens.tasks));
  const reviewRail = createMemo(() => lensSections(rail(), RailLens.reviews));
  const reviewCount = createMemo(() =>
    reviewRail().reduce((n, s) => n + s.count, 0),
  );
  // The reviews lens as shown: the reviews, then the other tasks on a PR
  // still open.
  const reviewLens = createMemo(() => withPrTasks(reviewRail(), rail(), true));
  const startedTasks = createMemo(() =>
    startedRail(taskRail(), startedOnly() ? reads.startedTasks() : null),
  );
  const filtered = createMemo(() => filterRail(startedTasks(), railFilter()));
  const counts = createMemo(() => filterCounts(startedTasks()));
  // Opened +N rows, for the session: a restart closes them.
  const [expanded, setExpanded] = createSignal<Set<number>>(new Set());
  const [lens, setLensSignal] = createSignal<RailLens>(RailLens.tasks);
  // Read only while shown: it asks each PR which task has it.
  const prLens = createMemo((): RailSection[] =>
    lens() === RailLens.prs ? reads.prLens() : [],
  );
  // Its PR rows only: the tasks on a PR under them are rail rows.
  const lensItems = createMemo(() => flattenRail(prLens()));
  // Every row the cursor can stand on, the ones an opened +N row shows
  // too: items() holds only the +N row, not what it opened.
  const rows = createMemo(() => flattenRail(expandRail(rail(), expanded())));
  const shownRail = createMemo(() =>
    lens() === RailLens.prs
      ? expandRail(withPrTasks(prLens(), rail()), expanded())
      : lens() === RailLens.reviews
        ? expandRail(reviewLens(), expanded())
        : foldRail(expandRail(filtered(), expanded()), folded()),
  );
  const shownItems = createMemo(() => flattenRail(shownRail()));
  // Where the selection is on the rail. A row that just left keeps its key
  // here while the cursor is still on it, so Next goes on from it.
  const currentRow = (): string | null => {
    const sel = selectedKey();
    const cur = cursorKey();
    if (sel && cur && baseKey(cur) === sel) {
      return cur;
    }
    return rowFor(shownItems(), sel)?.key ?? sel;
  };
  const selectedRowKey = createMemo((): string | null => {
    const key = currentRow();
    return shownItems().some((i) => i.key === key) ? key : null;
  });
  // The order the walk last saw, so Next from a row that just left the rail
  // (marked done) goes on from where it stood.
  let lastOrder: string[] = [];
  const order = createMemo(() => {
    const keys = shownItems().map((i) => i.key);
    const current = currentRow();
    if (current && !keys.includes(current) && lastOrder.includes(current)) {
      // keep the departed key in place for one more Next
      const at = lastOrder.indexOf(current);
      const merged = [...keys];
      const before = lastOrder
        .slice(0, at)
        .filter((k) => keys.includes(k))
        .pop();
      merged.splice(before ? merged.indexOf(before) + 1 : 0, 0, current);
      return merged;
    }
    lastOrder = keys;
    return keys;
  });

  // A task the rail leaves out (done, dropped) that was gone to on purpose,
  // from the Inbox or the Board: the Canvas shows it all the same. Only the
  // one asked for, so a row that leaves the rail while selected (marked
  // done) still clears it.
  const [offRail, setOffRail] = createSignal<string | null>(null);

  const selected = createMemo((): RailItem | null => {
    const key = selectedKey();
    const item =
      rowFor(items(), key) ?? lensItems().find((i) => i.key === key) ?? null;
    if (item) {
      return item;
    }
    if (!key || key !== offRail()) {
      return null;
    }
    const task = reads.task(Number(key.slice(1)));
    if (!task) {
      return null;
    }
    return {
      type: "task",
      key,
      task,
      lane: laneOf(task, { hasPendingAction: pending().has(task.id) }),
      priority: task.priority,
      slipped: false,
      at: task.created_at,
      group: null,
      copy: false,
      tags: [],
    };
  });

  // A task selected from anywhere (Next, an @ link) unfolds its
  // project so the rail can show it. A task's key lands on its own row; a
  // copy's row key (from the rail) on that row.
  function select(key: string | null) {
    // A row written a moment ago (a new task) is on the rail before we look.
    redraw.flush();
    // A PR lens row selects its task, or the PR when no task has it; the
    // cursor stays on the row.
    const lensRow = lensItems().find((i) => i.key === key);
    if (lensRow) {
      setOffRail(null);
      setSelectedKey(baseKey(lensRow.key));
      setCursorKey(lensRow.key);
      return;
    }
    const item = rowFor(rows(), key);
    if (item?.type === "task" && item.group !== null) {
      setFold(item.group, false);
    }
    // A task the lens leaves out brings the lens that lists it: a Code
    // Review gone to from the tasks, or a task from the reviews.
    const base = baseKey(key);
    const lensRail = (l: RailLens) =>
      l === RailLens.reviews ? reviewLens() : taskRail();
    const lists = (l: RailLens) =>
      flattenRail(lensRail(l)).some((i) => baseKey(i.key) === base);
    if (item?.type === "task" && lens() !== RailLens.prs && !lists(lens())) {
      const other =
        lens() === RailLens.reviews ? RailLens.tasks : RailLens.reviews;
      if (lists(other)) {
        setLensSignal(other);
      }
    }
    // Nor does the status filter hide it: like tilt-tui's picker, going to
    // a row the filter leaves out clears the filter.
    if (
      item &&
      lens() === RailLens.tasks &&
      (railFilter().size > 0 || startedOnly()) &&
      !flattenRail(filtered()).some((i) => i.key === item.key)
    ) {
      setRailFilter(new Set<RailFilter>());
      setStartedOnly(false);
    }
    // The task's row in the lens shown: a review's row under Due, when the
    // tasks lens has only that one.
    const row =
      item && lens() !== RailLens.prs
        ? (rowFor(flattenRail(expandRail(lensRail(lens()), expanded())), key) ??
          item)
        : item;
    setOffRail(!item && base?.startsWith("t") ? base : null);
    setSelectedKey(base);
    setCursorKey(row?.key ?? base);
  }

  function selectTask(taskId: number) {
    select(`t${taskId}`);
  }

  function goHome() {
    setMode(ViewMode.chat);
    selectTask(homeId);
    setWantsInput(true);
  }

  // A task gone to off the rail (done or dropped, from go-to or the Board)
  // has no row: the cursor stands on it all the same, so the rail's keys (d
  // reopens) reach it until the cursor moves.
  const cursorItem = createMemo(() => {
    const key = cursorKey();
    const row =
      lensItems().find((i) => i.key === key) ??
      rows().find((i) => i.key === key);
    if (row) {
      return row;
    }
    const off = selected();
    return off && off.key === key && key === offRail() ? off : null;
  });

  // Folding a project brings the cursor up to its row.
  function toggleFold(projectId: number) {
    redraw.flush();
    const fold = !folded().has(projectId);
    if (fold) {
      const under = items().find((i) => i.key === cursorKey());
      if (under?.type === "task" && under.group === projectId) {
        setCursorKey(`p${projectId}`);
      }
    }
    setFold(projectId, fold);
  }

  // Closing a +N row brings the cursor from a row it hides to the +N row.
  function toggleExpand(taskId: number) {
    redraw.flush();
    const next = new Set(expanded());
    if (next.has(taskId)) {
      next.delete(taskId);
      const more = `t${taskId}/+`;
      const under = shownItems().find((i) => i.key === cursorKey());
      const hidden = shownItems().find((i) => i.key === more);
      if (
        under &&
        hidden?.type === "task" &&
        hidden.hidden?.some((h) => h.key === under.key)
      ) {
        setCursorKey(more);
      }
    } else {
      next.add(taskId);
    }
    setExpanded(next);
  }

  function toggleFilter(filter: RailFilter) {
    redraw.flush();
    const next = new Set(railFilter());
    if (next.has(filter)) {
      next.delete(filter);
    } else {
      next.add(filter);
    }
    setRailFilter(next);
  }

  // Leaving the PR lens with a PR no task has selected selects the row the
  // cursor lands on: the Canvas has nothing to show for that PR otherwise.
  function setLens(next: RailLens) {
    redraw.flush();
    const sel = selected();
    batch(() => {
      setLensSignal(next);
      if (next !== RailLens.prs && sel?.type === "pr") {
        const first = shownItems()[0];
        select(first?.key ?? `t${homeId}`);
      }
    });
  }

  function walk(direction: 1 | -1): string | null {
    redraw.flush();
    const walkable = walkableKeys(shownRail(), selectedKey());
    const key = nextKey(order(), walkable, currentRow(), direction);
    if (key) {
      select(key);
    }
    return key;
  }

  function goTo(key: string) {
    batch(() => {
      setMode(ViewMode.chat);
      select(key);
    });
  }

  // A task's Canvas open a moment is a look at it: what nests under it on
  // the rail is seen. Walking past a row is not; leaving one that was
  // looked at is, so a reply that came while it was open is seen too.
  let looking: number | null = null;
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  const seenNow = (taskId: number) => engine.desk.seenTask(taskId);
  createEffect(() => {
    const key = selectedKey();
    const taskId =
      mode() === ViewMode.chat && key && /^t\d+$/.test(key)
        ? Number(key.slice(1))
        : null;
    if (taskId === looking) {
      return;
    }
    clearTimeout(lookTimer);
    lookTimer = undefined;
    if (looking !== null) {
      seenNow(looking);
      looking = null;
    }
    if (taskId !== null) {
      lookTimer = setTimeout(() => {
        lookTimer = undefined;
        looking = taskId;
        seenNow(taskId);
      }, SEEN_AFTER_MS);
    }
  });
  onCleanup(() => clearTimeout(lookTimer));

  // Every way to change the selection or the view (open, walk, search, Home, v)
  // is a visit. Recorded after the handler that moved it is done, so a
  // switch to Chat and a select in one key make one visit, not two.
  // A task open on the Canvas while a timer on it rings (the rail's Due):
  // you have seen it, so it stops, whether you went to it or it fired while
  // you were there.
  createEffect(() => {
    const key = selectedKey();
    if (mode() !== ViewMode.chat || !key) {
      return;
    }
    const due = rail().find((s) => s.section === Section.due);
    if (due?.items.some((i) => baseKey(i.key) === key)) {
      engine.desk.seenTimers(Number(key.slice(1)));
    }
  });

  const trail = new NavHistory();
  const [trailMoved, setTrailMoved] = createSignal(0);
  let recordQueued = false;
  const here = (): Place | null => {
    if (mode() === ViewMode.board) {
      return { view: "board" };
    }
    const key = selectedKey();
    return key ? { view: "chat", key } : null;
  };
  createEffect(() => {
    mode();
    selectedKey();
    if (recordQueued) {
      return;
    }
    recordQueued = true;
    queueMicrotask(() => {
      recordQueued = false;
      const place = here();
      if (!place) {
        return;
      }
      trail.visit(place);
      setTrailMoved((n) => n + 1);
    });
  });
  const exists = (place: Place) =>
    place.view === "board" || rowFor(items(), place.key) !== null;
  function history(direction: 1 | -1): boolean {
    redraw.flush();
    const place = direction < 0 ? trail.back(exists) : trail.forward(exists);
    if (!place) {
      return false;
    }
    if (place.view === "board") {
      setMode(ViewMode.board);
    } else {
      goTo(place.key);
    }
    return true;
  }
  const recent = createMemo(() => {
    trailMoved();
    const list = items();
    return trail.recent().flatMap((k) => rowFor(list, k) ?? []);
  });

  const anyWorking = createMemo(
    () =>
      starting().size > 0 ||
      items().some(
        (i) => i.type === "task" && i.task.agent_state === AgentState.working,
      ),
  );
  // Ticks only while an agent works or starts: nothing redraws for it
  // otherwise.
  // Motion is read once per run, not per row per frame (config is a file).
  let spinMoves = true;
  createEffect(() => {
    if (!anyWorking()) {
      return;
    }
    spinMoves = motion();
    const spin = setInterval(
      () => {
        // A frame should redraw the spinners and read nothing: reads here
        // run eight times a second.
        const tally = perfOn() ? readTally() : null;
        const started = performance.now();
        setFrame((f) => (f + 1) % SPINNER.length);
        if (tally) {
          const { reads: ran, top } = tally();
          timing("tui.spin_frame", performance.now() - started, {
            reads: ran,
            top,
          });
          sample("tui.spin_reads", ran, "reads");
        }
      },
      spinMoves ? SPIN_MS : STILL_TICK_MS,
    );
    onCleanup(() => clearInterval(spin));
  });
  const spinner = () => {
    if (!anyWorking()) {
      return SPINNER[0];
    }
    const f = frame();
    return spinMoves ? SPINNER[f] : SPINNER[0];
  };

  const board = createMemo((): Record<BoardColumn, TaskRow[]> =>
    reads.board(pending()),
  );

  return (
    <RikerContext.Provider
      value={{
        ...reads,
        engine,
        run,
        fork,
        track: trackWork,
        spawn,
        store,
        desk: engine.desk,
        status,
        links,
        now,
        spinner,
        isStarting,
        actionRunning,
        actionTurn,
        nextSteps,
        projectOf,
        rail,
        items,
        shownRail,
        shownItems,
        selectedKey,
        selected,
        selectedRowKey,
        select,
        selectTask,
        offRailKey: offRail,
        cursorKey,
        cursorItem,
        moveCursor: setCursorKey,
        walk,
        goTo,
        history,
        recent,
        pending,
        facts: (task) => ({ hasPendingAction: pending().has(task.id) }),
        board,
        mode,
        setMode,
        folded,
        toggleFold,
        expanded,
        toggleExpand,
        paletteMode,
        setPaletteMode,
        searchShowsDone,
        setSearchShowsDone,
        railFilter,
        filterCounts: counts,
        toggleFilter,
        cycleFilter: () => {
          redraw.flush();
          setRailFilter(nextFilter(railFilter(), counts()));
        },
        clearFilter: () => setRailFilter(new Set<RailFilter>()),
        lens,
        setLens,
        reviewCount,
        startedOnly,
        toggleStarted: () => {
          redraw.flush();
          setStartedOnly(!startedOnly());
        },
        homeId,
        goHome,
        wantsInput,
        setWantsInput,
        wantsCanvas,
        setWantsCanvas,
      }}
    >
      <MotionContext.Provider value={motion}>
        {props.children}
      </MotionContext.Provider>
    </RikerContext.Provider>
  );
}
