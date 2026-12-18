// The work rail (sidebar): what still wants something from you, under its
// headings, oldest first. Moving the cursor selects the row; the actions on
// a row work from here as from the Canvas.

import {
  createEffect,
  createMemo,
  For,
  Index,
  Match,
  on,
  Show,
  Switch,
} from "solid-js";
import type { Renderable, ScrollBoxRenderable } from "@opentui/core";
import {
  contrastingForeground,
  Pane,
  truncate,
  type CommandHandlers,
  useFocus,
  useScope,
  useTheme,
  type ThemeColor,
} from "@andycmaj/opentui-app";
import { Commands } from "../commands";
import { FILTER_COMMANDS } from "../keymap";
import { useRiker } from "../context/riker";
import { Lane, LANE_META } from "@riker/core/lanes";
import {
  baseKey,
  ageLabel,
  childDepth,
  isChildRow,
  moreRowTask,
  MANAGER_GLYPH,
  MANAGER_WORD,
  ManagerMark,
  managerMark,
  RAIL_FILTERS,
  Section,
  SECTION_TITLES,
  sourceMark,
  TAG_MARK,
  type RailFilter,
  type RailItem,
  type RailSection,
} from "@riker/core/rail";
import { prChip } from "@riker/core/pr";
import { REVIEW_MARK, ReviewState } from "@riker/core/reviews";
import type { Tone } from "@riker/core/lanes";
import { AgentState, Kind } from "@riker/core/types";
import { nerdFont } from "@riker/core/glyphs";
import {
  CHANNEL_WORD,
  onPress,
  projectChip,
  toneColor,
  useLaneMeta,
  useKeyFor,
} from "./ui";
import { ConnectorLine } from "./connector-line";
import {
  blankView,
  NEST,
  PRIORITY_MARK,
  RAIL_WIDTH,
  RailRowShell,
  taskSub,
  useTaskStanding,
  useTaskWord,
  type RowProps,
  type RowView,
} from "./rail-row-shell";
import { ReviewRailRow } from "./review-rail-row";
import { MinePrRailRow } from "./mine-pr-rail-row";
import { RailLens } from "@riker/core/my-prs";
import { WinRailRow } from "./win-rail-row";
import type { TaskActions } from "./task-actions";

export { RAIL_WIDTH };

const isNested = (item: RailItem) =>
  item.type === "task" && item.group !== null;

// Which row component draws an item: a PR lens row and a task under Wins
// have their own, a Code Review task its one-node row, anything else the
// generic one.
function rowKind(
  section: Section,
  item: RailItem,
): "mine" | "win" | "review" | "row" {
  if (item.type === "pr" || (item.type === "task" && item.mine)) {
    return "mine";
  }
  if (
    item.type !== "task" ||
    isChildRow(item) ||
    item.task.kind === Kind.home
  ) {
    return "row";
  }
  if (section === Section.wins) {
    return "win";
  }
  return item.review ? "review" : "row";
}

export function Rail(props: { actions: TaskActions }) {
  const riker = useRiker();
  const theme = useTheme();
  const { isPaneFocused, setActivePane } = useFocus();
  const focused = () => isPaneFocused("rail");
  let scrollRef: ScrollBoxRenderable | undefined;
  let pane: Renderable | undefined;
  const wordOf = useTaskWord();
  // Which rows draw a detail line: a task's own row or Win, never a Code
  // Review (its word is on its sub line) or a PR lens row.
  const detailed = (section: Section, item: RailItem) => {
    const kind = rowKind(section, item);
    return (
      item.type === "task" &&
      (kind === "row" || kind === "win") &&
      !isChildRow(item) &&
      item.task.kind !== Kind.home &&
      wordOf(item).detail !== null
    );
  };

  // First visit: the first row is selected. A cursor whose row left the rail
  // comes back to the selected row, if the rail shows it. A task gone to
  // that has no row (done or dropped) keeps it, so the rail's keys reach it.
  createEffect(() => {
    const list = riker.shownItems();
    if (list.length === 0) {
      return;
    }
    const shown = (key: string | null) => list.some((i) => i.key === key);
    if (!riker.selectedKey()) {
      riker.select(list[0].key);
    } else if (
      !shown(riker.cursorKey()) &&
      riker.cursorKey() !== riker.offRailKey()
    ) {
      riker.moveCursor(riker.selectedRowKey() ?? list[0].key);
    }
  });

  const cursorIndex = () =>
    riker.shownItems().findIndex((i) => i.key === riker.cursorKey());

  // A scroll asked before the rows it needs were laid out (the lens just
  // switched to a longer list, rows were just added) stops short; the rows'
  // box growing asks for it again, unless the owner scrolled since.
  let short: { want: number; got: number } | null = null;
  function scrollTo(want: number) {
    if (!scrollRef) {
      return;
    }
    scrollRef.scrollTo(want);
    const got = scrollRef.scrollTop;
    short = got === want ? null : { want, got };
  }

  function showCursorRow(key: string | null) {
    if (!scrollRef) {
      return;
    }
    const { top, height } = rowsOf(riker.shownRail(), detailed).get(
      key ?? "",
    ) ?? {
      top: 0,
      height: 1,
    };
    const view = scrollRef.viewport.height ?? 10;
    // Keep the section heading in view when its first row is selected.
    const want = Math.max(0, top - 1);
    if (want < scrollRef.scrollTop) {
      scrollTo(want);
    } else if (top + height > scrollRef.scrollTop + view) {
      scrollTo(top + height - view);
    } else {
      short = null;
    }
  }

  // The rail is rebuilt on every write, so a rebuild must not move what the
  // owner is looking at: the row anchoring the view (the cursor's, while in
  // view, else the first in view) stays on the same screen line. Only the
  // cursor moving scrolls to it.
  function keepView(was: Map<string, RowSpan>, now: Map<string, RowSpan>) {
    if (!scrollRef) {
      return;
    }
    const top = scrollRef.scrollTop;
    const view = scrollRef.viewport.height ?? 10;
    const inView = (r: RowSpan) =>
      r.top >= top && r.top + r.height <= top + view;
    const cursor = was.get(riker.cursorKey() ?? "");
    const anchor =
      cursor && inView(cursor)
        ? cursor
        : [...was.values()].find((r) => r.top >= top);
    if (!anchor) {
      return;
    }
    const moved = now.get(anchor.key);
    if (!moved) {
      return;
    }
    const want = Math.max(0, top + moved.top - anchor.top);
    if (want !== top) {
      scrollTo(want);
    }
  }

  // The rows as last laid out, kept: a next step that comes or goes changes
  // a row's height, so the old rail measured now would not be what it was.
  let laidOut = new Map<string, RowSpan>();
  createEffect(
    on(
      [riker.cursorKey, riker.shownRail, riker.nextSteps],
      ([key, rail], prev) => {
        const rows = rowsOf(rail, detailed);
        if (!prev || prev[0] !== key) {
          showCursorRow(key);
        } else {
          keepView(laidOut, rows);
        }
        laidOut = rows;
      },
    ),
  );

  // A filter that hides the cursor's row, or leaves it on Home (which every
  // filter keeps), lands it on the first task the filter left.
  function landCursor() {
    const list = riker.shownItems();
    const at = list.find((i) => i.key === riker.cursorKey());
    if (at && !(at.type === "task" && at.task.kind === Kind.home)) {
      return;
    }
    const first =
      list.find((i) => i.type === "task" && i.task.kind !== Kind.home) ??
      list[0];
    if (first) {
      riker.moveCursor(first.key);
    }
  }

  // The status filters narrow the tasks; in another lens they do nothing.
  const tasksLensOnly = (handlers: CommandHandlers): CommandHandlers =>
    Object.fromEntries(
      Object.entries(handlers).map(([cmd, fn]) => [
        cmd,
        () => (riker.lens() !== RailLens.tasks ? false : fn?.()),
      ]),
    );
  // A lens's key shows it, and again goes back to the tasks.
  const flipLens = (lens: RailLens) => {
    riker.setLens(riker.lens() === lens ? RailLens.tasks : lens);
    landCursor();
  };

  const filterHandlers = Object.fromEntries(
    RAIL_FILTERS.map((f, i) => [
      FILTER_COMMANDS[i],
      () => {
        riker.toggleFilter(f.filter);
        landCursor();
      },
    ]),
  );

  function move(next: (i: number, n: number) => number) {
    const list = riker.shownItems();
    if (list.length === 0) {
      return;
    }
    const i = Math.max(0, cursorIndex());
    riker.moveCursor(
      list[Math.min(list.length - 1, Math.max(0, next(i, list.length)))].key,
    );
  }

  useScope(
    "rail",
    {
      [Commands.NAV_DOWN]: () => move((i) => i + 1),
      [Commands.NAV_UP]: () => move((i) => i - 1),
      [Commands.NAV_TOP]: () => move(() => 0),
      [Commands.NAV_BOTTOM]: () => move((_, n) => n - 1),
      // enter selects the row under the cursor; on a project's row the
      // rail keeps focus (space folds it, i talks to its manager), and on a
      // +N row it opens or closes it, as space does.
      [Commands.OPEN]: () => {
        const item = riker.cursorItem();
        if (riker.lens() === RailLens.prs) {
          return props.actions[Commands.LENS_OPEN]?.();
        }
        const more = moreRowTask(item);
        if (more !== null) {
          riker.toggleExpand(more);
          return;
        }
        riker.select(riker.cursorKey());
        if (item?.type !== "project") {
          setActivePane("canvas");
        }
      },
      // space folds a project's row and opens a +N row.
      [Commands.FOLD]: () => {
        const item = riker.cursorItem();
        if (item?.type === "project") {
          return riker.toggleFold(item.project.id);
        }
        const more = moreRowTask(item);
        if (more === null) {
          return false;
        }
        riker.toggleExpand(more);
      },
      ...tasksLensOnly({
        [Commands.FILTER_CYCLE]: () => {
          riker.cycleFilter();
          landCursor();
        },
        [Commands.FILTER_CLEAR]: () => riker.clearFilter(),
        [Commands.FILTER_STARTED]: () => {
          riker.toggleStarted();
          landCursor();
        },
        ...filterHandlers,
      }),
      [Commands.LENS_PRS]: () => flipLens(RailLens.prs),
      [Commands.LENS_REVIEWS]: () => flipLens(RailLens.reviews),
      ...props.actions,
    },
    { target: () => pane },
  );

  return (
    <Pane
      name="rail"
      variant="sidebar"
      width={RAIL_WIDTH}
      ref={(r) => (pane = r)}
    >
      <Switch
        fallback={
          <FilterBar
            onToggle={(f) => {
              riker.toggleFilter(f);
              landCursor();
            }}
            onReviews={() => flipLens(RailLens.reviews)}
          />
        }
      >
        <Match when={riker.lens() === RailLens.prs}>
          <PrLensBar />
        </Match>
        <Match when={riker.lens() === RailLens.reviews}>
          <ReviewsLensBar />
        </Match>
      </Switch>

      <scrollbox
        ref={(r: ScrollBoxRenderable) => (scrollRef = r)}
        paddingLeft={1}
        flexGrow={1}
        stickyScroll={false}
      >
        <box
          flexDirection="column"
          flexShrink={0}
          onSizeChange={() => {
            if (short && scrollRef?.scrollTop === short.got) {
              scrollTo(short.want);
            } else {
              short = null;
            }
          }}
        >
          <Show
            when={riker.shownRail().length > 0}
            fallback={
              riker.lens() === RailLens.prs ? (
                <EmptyLens />
              ) : riker.lens() === RailLens.reviews ? (
                <EmptyReviews />
              ) : (
                <EmptyRail />
              )
            }
          >
            {/* Index, not For: the rail is rebuilt with fresh objects on every
              store write, and For would recreate every row (thousands of
              native text buffers) each time. By position, rows are reused
              and only their contents change. Headings and rows get an Index
              each, so a slot never turns from one into the other: a row
              behind a <Match> whose own memos ran before the Switch dropped
              it threw "Stale read from <Match>". */}
            <Index each={riker.shownRail()}>
              {(section, index) => (
                <>
                  <box
                    paddingLeft={1}
                    marginTop={index > 0 ? 1 : 0}
                    flexDirection="row"
                  >
                    <text fg={theme.accent} attributes={1}>
                      {section().done !== undefined
                        ? `${section().title ?? SECTION_TITLES[section().section]} (${section().done}/${section().count})`
                        : `${section().title ?? SECTION_TITLES[section().section]} (${section().count})`}
                    </text>
                  </box>
                  <Index each={section().items}>
                    {(item, at) => {
                      const row: RowProps = {
                        get item() {
                          return item();
                        },
                        onPress: () => riker.select(item().key),
                        get nested() {
                          return isNested(item());
                        },
                        get cursor() {
                          return riker.cursorKey() === item().key;
                        },
                        get onTable() {
                          return riker.selectedRowKey() === item().key;
                        },
                        get twin() {
                          return (
                            riker.selectedRowKey() !== item().key &&
                            riker.selectedKey() === baseKey(item().key)
                          );
                        },
                        get focused() {
                          return focused();
                        },
                        get gapAfter() {
                          return gapAfter(section().items, at);
                        },
                        theme,
                      };
                      // Each kind of row is its own component. A slot can
                      // change kind as the rail is rebuilt; every one of them
                      // draws any item, so the one going out never throws.
                      return (
                        <Show
                          when={rowKind(section().section, item()) !== "mine"}
                          fallback={<MinePrRailRow {...row} />}
                        >
                          <Show
                            when={rowKind(section().section, item()) === "win"}
                            fallback={
                              <Show
                                when={
                                  rowKind(section().section, item()) ===
                                  "review"
                                }
                                fallback={<RailRow {...row} />}
                              >
                                <ReviewRailRow {...row} />
                              </Show>
                            }
                          >
                            <WinRailRow {...row} />
                          </Show>
                        </Show>
                      );
                    }}
                  </Index>
                </>
              )}
            </Index>
          </Show>
        </box>
      </scrollbox>

      <ConnectorLine />
    </Pane>
  );
}

// The status filter bar: a pill per status with its count, lit while it
// filters. f then a digit toggles a pill, in this order; f,f steps through.
// Nine pills fit the rail only as mark+count with one space between. It is
// the rail's only header: the pills already count the work. A pill says
// little, so a line under them says the key that shows everything again,
// then in words what the lit ones show. The started filter has no
// pill: it narrows what every pill counts, and the line says it.
function FilterBar(props: {
  onToggle: (filter: RailFilter) => void;
  onReviews: () => void;
}) {
  const riker = useRiker();
  const theme = useTheme();
  const key = useKeyFor();
  const anyOn = () => riker.railFilter().size > 0;
  const shown = () =>
    [
      riker.startedOnly()
        ? `started only (${key(Commands.FILTER_STARTED)})`
        : null,
      // The way back first: the words can run past the rail's width.
      anyOn()
        ? `${key(Commands.FILTER_CLEAR)} all · ${RAIL_FILTERS.filter((f) =>
            riker.railFilter().has(f.filter),
          )
            .map((f) => f.word)
            .join(" + ")}`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <box flexDirection="column" paddingTop={1} paddingBottom={1} flexShrink={0}>
      <box
        flexDirection="row"
        paddingLeft={2}
        flexWrap="wrap"
        justifyContent="space-evenly"
      >
        <For each={RAIL_FILTERS}>
          {(f) => {
            const on = () => riker.railFilter().has(f.filter);
            const count = () => riker.filterCounts()[f.filter];
            const color = () => toneColor(theme, f.tone);
            const fg = () =>
              on()
                ? contrastingForeground(color())
                : anyOn() || count() === 0
                  ? (theme.borderSubtle ?? theme.textMuted)
                  : color();
            return (
              <Show when={count() > 0}>
                <text
                  fg={fg()}
                  bg={on() ? color() : undefined}
                  attributes={on() ? 1 : 0}
                  onMouseDown={onPress(() => props.onToggle(f.filter))}
                >{` ${f.mark} ${count()} `}</text>
              </Show>
            );
          }}
        </For>
      </box>
      <Show when={anyOn() || riker.startedOnly()}>
        <box paddingLeft={3}>
          <text fg={theme.textMuted}>{truncate(shown(), RAIL_WIDTH - 5)}</text>
        </box>
      </Show>
      {/* Code Reviews live in a lens of their own: the count says they
        wait, so none goes unseen from the tasks. */}
      <Show when={riker.reviewCount() > 0}>
        <box paddingLeft={3} onMouseDown={onPress(props.onReviews)}>
          <text fg={theme.textMuted}>
            {truncate(
              `${riker.reviewCount()} code review${riker.reviewCount() === 1 ? "" : "s"} · ${key(Commands.LENS_REVIEWS)}`,
              RAIL_WIDTH - 5,
            )}
          </text>
        </box>
      </Show>
    </box>
  );
}

// Over a lens, in the filter bar's place: what the list is, how many, and
// the key back to the tasks.
function LensBar(props: { title: string; count: string; hint: string }) {
  const theme = useTheme();
  return (
    <box flexDirection="column" paddingTop={1} paddingBottom={1} flexShrink={0}>
      <box paddingLeft={2} flexDirection="row" gap={1}>
        <text fg={theme.accent} attributes={1}>
          {props.title}
        </text>
        <text fg={theme.textMuted}>{props.count}</text>
      </box>
      <box paddingLeft={2}>
        <text fg={theme.textMuted}>{truncate(props.hint, RAIL_WIDTH - 4)}</text>
      </box>
    </box>
  );
}

function PrLensBar() {
  const riker = useRiker();
  const key = useKeyFor();
  const mine = () =>
    riker.shownRail().filter((s) => s.section === Section.mine);
  const count = () => mine().reduce((n, s) => n + s.items.length, 0);
  const repos = () => mine().length;
  return (
    <LensBar
      title={SECTION_TITLES[Section.mine]}
      count={
        count() > 0
          ? `${count()} in ${repos()} repo${repos() === 1 ? "" : "s"}`
          : ""
      }
      hint={`${key(Commands.LENS_PRS)} back to tasks · enter goes to its task`}
    />
  );
}

// Its one heading already counts the reviews.
function ReviewsLensBar() {
  const key = useKeyFor();
  return (
    <LensBar
      title="Reviews lens"
      count=""
      hint={`${key(Commands.LENS_REVIEWS)} back to tasks · ${key(Commands.REVIEW_PR)} on a PR row makes one`}
    />
  );
}

function EmptyLens() {
  const theme = useTheme();
  return (
    <box paddingLeft={1} paddingTop={1} flexDirection="column">
      <text fg={theme.textMuted}>No open PRs of yours.</text>
      <text fg={theme.textMuted}>GitHub's poll lists them here.</text>
    </box>
  );
}

function EmptyReviews() {
  const theme = useTheme();
  const key = useKeyFor();
  return (
    <box paddingLeft={1} paddingTop={1} flexDirection="column">
      <text fg={theme.textMuted}>No code reviews waiting.</text>
      <text fg={theme.textMuted}>
        {truncate(
          `${key(Commands.REVIEW_PR)} on a PR row makes one.`,
          RAIL_WIDTH - 3,
        )}
      </text>
    </box>
  );
}

function EmptyRail() {
  const theme = useTheme();
  return (
    <box paddingLeft={1} paddingTop={1} flexDirection="column">
      <text fg={theme.textMuted}>Nothing wants you right now.</text>
      <text fg={theme.textMuted}>New GitHub and Slack work lands here.</text>
    </box>
  );
}

const REVIEW_TONE: Record<ReviewState, Tone> = {
  [ReviewState.approved]: "success",
  [ReviewState.changes]: "error",
  [ReviewState.commented]: "warning",
  [ReviewState.dismissed]: "muted",
};

type RowSpan = { key: string; top: number; height: number };

// Where each row of a rail sits in the scrollbox's content, in lines: a
// heading is one line (with one above it but the first), a task's row two
// (three with a detail line: `detailed`), a child row one, and a blank line
// after a row that no child row follows.
function rowsOf(
  rail: RailSection[],
  detailed: (section: Section, item: RailItem) => boolean,
): Map<string, RowSpan> {
  const rows = new Map<string, RowSpan>();
  let line = 0;
  let first = true;
  for (const section of rail) {
    line += first ? 1 : 2;
    first = false;
    for (let at = 0; at < section.items.length; at++) {
      const item = section.items[at];
      const height = isChildRow(item)
        ? 1
        : detailed(section.section, item)
          ? 3
          : 2;
      rows.set(item.key, { key: item.key, top: line, height });
      line += height + (gapAfter(section.items, at) ? 1 : 0);
    }
  }
  return rows;
}

// A blank line follows a row unless the next one is nested under it.
function gapAfter(items: RailItem[], at: number): boolean {
  const next = items[at + 1];
  return !next || !isChildRow(next);
}

// The row of anything with no row of its own kind: a task, a task's PR or
// followed thread (each marked with its source), Home, a project.
function RailRow(props: RowProps) {
  const riker = useRiker();
  const key = useKeyFor();
  const theme = () => props.theme;
  const standing = useTaskStanding();

  // A nested Subject's row sits one step in from its task's.
  const indent = () => ((props.nested ? 1 : 0) + childDepth(props.item)) * NEST;
  const nerd = () => nerdFont(riker.desk.config());
  const view = createMemo((): RowView => {
    const item = props.item;
    const now = riker.now();
    switch (item.type) {
      case "task": {
        const muted = theme().borderSubtle ?? theme().textMuted;
        // One of the task's PRs, under its row, on one line: where it
        // stands alone.
        if (item.pr) {
          const chip = item.pr.status ? prChip(item.pr.status) : null;
          return {
            bar: muted,
            bar2: muted,
            mark: sourceMark("github", nerd()),
            markColor: item.fresh ? theme().warning : theme().textMuted,
            title: `${item.pr.repo.split("/").pop()}#${item.pr.number}`,
            titleColor: item.fresh ? theme().text : theme().textMuted,
            sub: "",
            oneLine: true,
            // Its number is the title already.
            chip: chip
              ? {
                  text: chip.text.replace(/^#\d+ /, ""),
                  color: toneColor(theme(), chip.tone),
                }
              : { text: "not read yet", color: theme().textMuted },
          };
        }
        // A review on one of its PRs, under the PR's row: who, the verdict,
        // its comments and open threads, how long ago.
        if (item.prReview) {
          const r = item.prReview;
          const notes = [
            r.open > 0
              ? `${r.open} open`
              : r.comments > 0
                ? `${r.comments}c`
                : "",
            // The rail's clock ticks by the minute: a review newer than it
            // is now.
            ageLabel([r.submittedAt, now.toISOString()].sort()[0], now),
          ].filter(Boolean);
          return {
            bar: muted,
            bar2: muted,
            mark: REVIEW_MARK[r.state],
            markColor: toneColor(theme(), REVIEW_TONE[r.state]),
            title: [`@${r.author} ${r.state}`, ...notes].join(" · "),
            titleColor: item.fresh ? theme().text : theme().textMuted,
            sub: "",
            oneLine: true,
          };
        }
        // A Slack thread it follows: what it is about, and whether a reply
        // came since you last looked.
        if (item.thread) {
          const t = item.thread;
          return {
            bar: muted,
            bar2: muted,
            mark: sourceMark("slack", nerd()),
            markColor: item.fresh ? theme().warning : theme().textMuted,
            title: t.title,
            // Seen but still unanswered: on you, quietly.
            titleColor: t.reply ? theme().text : theme().textMuted,
            sub: "",
            oneLine: true,
            chip: item.fresh
              ? { text: "new reply", color: theme().warning }
              : null,
          };
        }
        // The quiet ones past the rail's few: space shows them above it, and
        // hides them again.
        if (item.more !== undefined) {
          return {
            bar: muted,
            bar2: muted,
            mark: item.expanded ? "−" : "+",
            markColor: theme().textMuted,
            title: item.expanded
              ? `${item.more} quiet, shown`
              : `${item.more} more, quiet`,
            titleColor: theme().textMuted,
            sub: "",
            oneLine: true,
            chip: {
              text: item.expanded ? "space hides" : "space shows",
              color: theme().textMuted,
            },
          };
        }
        if (item.task.kind === Kind.home) {
          const working = item.task.agent_state === AgentState.working;
          return {
            bar: theme().primary,
            bar2: theme().borderSubtle ?? theme().textMuted,
            mark: working ? riker.spinner() : "⌂",
            markColor: theme().primary,
            title: "Home",
            titleColor: theme().text,
            sub: working
              ? "the Assistant is working"
              : `ask the Assistant · ${key(Commands.GO_HOME)}`,
          };
        }
        const { view, age } = standing(item, theme());
        const project = projectChip(
          item.task.project_id ? riker.projectOf(item.task.project_id) : null,
        );
        return {
          ...view,
          title: item.task.title,
          // Its PRs are rows of their own under it. A copy out of its
          // project names it in place of the channel. The lane is the bar
          // and mark; what they cannot say is the line above it (detail).
          sub: taskSub(item.task.id, [
            age,
            (!props.nested && project) || CHANNEL_WORD[item.task.channel],
          ]),
        };
      }
      // A PR lens row has its own component (mine-pr-rail-row.tsx).
      case "pr":
        return blankView(theme());
      case "project": {
        const folded = riker.folded().has(item.project.id);
        // Folded, what its hidden tasks want from you still shows here.
        let asks = 0;
        let review = 0;
        let ready = 0;
        if (folded) {
          for (const i of riker.items()) {
            if (
              i.type !== "task" ||
              i.group !== item.project.id ||
              isChildRow(i)
            ) {
              continue;
            }
            if (i.lane === Lane.waiting) {
              asks++;
            }
            if (i.lane === Lane.ready) {
              review++;
            }
            if (i.lane === Lane.approve) {
              ready++;
            }
          }
        }
        // Its manager, once the owner has talked to it: on while its
        // session would resume, asleep past the idle hour.
        const manager = managerMark(
          item.manager,
          now,
          riker.desk.config().chat.idleMinutes,
        );
        return {
          bar: item.working ? theme().info : theme().secondary,
          bar2: theme().borderSubtle ?? theme().textMuted,
          mark: item.working ? riker.spinner() : folded ? "⊞" : "⊟",
          markColor: item.working ? theme().info : theme().secondary,
          title: item.project.name,
          titleColor: theme().text,
          tags: manager
            ? manager === ManagerMark.working
              ? riker.spinner()
              : MANAGER_GLYPH[manager]
            : undefined,
          tagColor:
            manager === ManagerMark.asleep
              ? theme().textMuted
              : manager === ManagerMark.waiting
                ? theme().warning
                : theme().accent,
          sub: [
            manager && manager !== ManagerMark.asleep
              ? MANAGER_WORD[manager]
              : "",
            item.project.auto_start ? "» auto" : "",
            `${item.open} open`,
            item.working ? `${item.working} working` : "",
            asks ? `${LANE_META.waiting.mark} ${asks}` : "",
            review ? `${LANE_META.ready.mark} ${review}` : "",
            ready ? `${LANE_META.approve.mark} ${ready}` : "",
            item.repos.join(", ") || "no repo",
          ]
            .filter(Boolean)
            .join(" · "),
        };
      }
    }
  });

  return <RailRowShell {...props} view={view()} indent={indent()} />;
}

interface LegendEntry {
  bar: ThemeColor;
  mark: string;
  markColor: ThemeColor;
  word: string;
}

// Done never reaches the rail, so it has no place in the key.
const LEGEND_LANES = (Object.keys(LANE_META) as Lane[]).filter(
  (l) => l !== Lane.done,
);
const LEGEND_COLUMN = 28;

// The help dialog's key to the rail's colors and marks. Lanes come from
// LANE_META, so a new lane shows here without anyone remembering to add it.
export function RailLegend() {
  const theme = useTheme();
  const metaOf = useLaneMeta();
  const entries = (): LegendEntry[] => [
    ...LEGEND_LANES.map((lane) => {
      const meta = metaOf(lane);
      const color = toneColor(theme, meta.tone);
      return { bar: color, mark: meta.mark, markColor: color, word: meta.word };
    }),
    {
      bar: theme.error,
      mark: LANE_META.theirs.mark,
      markColor: theme.textMuted,
      word: "slipped, quiet 3+ days",
    },
    {
      bar: theme.primary,
      mark: "⌂",
      markColor: theme.primary,
      word: "Home",
    },
    {
      bar: theme.borderSubtle ?? theme.textMuted,
      mark: TAG_MARK.win,
      markColor: theme.warning,
      word: "Win, listed under Wins",
    },
    {
      bar: theme.secondary,
      mark: "⊟",
      markColor: theme.secondary,
      word: "project",
    },
    {
      bar: theme.info,
      mark: "⊟",
      markColor: theme.info,
      word: "project, agents working",
    },
    {
      bar: theme.secondary,
      mark: MANAGER_GLYPH.active,
      markColor: theme.accent,
      word: "project's manager on",
    },
    {
      bar: theme.secondary,
      mark: MANAGER_GLYPH.asleep,
      markColor: theme.textMuted,
      word: "project's manager asleep",
    },
  ];
  const columns = () => {
    const all = entries();
    const half = Math.ceil(all.length / 2);
    return [all.slice(0, half), all.slice(half)];
  };

  return (
    <box flexDirection="column">
      <text fg={theme.accent} attributes={1}>
        The rail's colors
      </text>
      <box flexDirection="row">
        <For each={columns()}>
          {(column) => (
            <box flexDirection="column" width={LEGEND_COLUMN} flexShrink={0}>
              <For each={column}>
                {(e) => (
                  <box flexDirection="row" gap={1}>
                    <text bg={e.bar}> </text>
                    <text fg={e.markColor}>{e.mark}</text>
                    <text fg={theme.textMuted}>{e.word}</text>
                  </box>
                )}
              </For>
            </box>
          )}
        </For>
      </box>
      <box flexDirection="row" gap={1} marginTop={1}>
        <text fg={theme.textMuted}>lower bar</text>
        <text bg={theme.error}> </text>
        <text fg={theme.error}>{PRIORITY_MARK.urgent}</text>
        <text fg={theme.textMuted}>urgent</text>
        <text bg={theme.secondary}> </text>
        <text fg={theme.secondary}>{PRIORITY_MARK.important}</text>
        <text fg={theme.textMuted}>important</text>
        <text fg={theme.accent}>▸</text>
        <text fg={theme.textMuted}>selected</text>
      </box>
    </box>
  );
}
