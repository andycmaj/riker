// The Canvas: the selected row. A task is its header (the status lines)
// over its tabs, Brief, Notes and Updates (task-tabs.tsx), or, while a
// coding agent's terminal is open, that terminal (or ghdash on its PR,
// while the owner has that open), with the draft pinned above the box. A
// tab the owner goes to (g,b g,n g,u) covers the agent until g,a.
// Home, a project's manager and a System task are their chat; a project
// with a plan has a Plan tab beside its chat (plan-tab.tsx). A coding task
// has no box: its agent is talked to in its terminal.

import type { SyncView } from "@riker/core/sync-setup";
import type { Store } from "@riker/core/store";
import { ReviewView, selectedReview } from "./review-view";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type Accessor,
} from "solid-js";
import type {
  InputRenderable,
  Renderable,
  ScrollBoxRenderable,
} from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import {
  contrastingForeground,
  Pane,
  truncate,
  useFocus,
  useInputEscapes,
  usePane,
  usePaneEscapes,
  useScope,
  useTheme,
} from "@andycmaj/opentui-app";
import { Commands } from "../commands";
import { useRiker } from "../context/riker";
import { useToast } from "../context/toast";
import { useTerminals, type TermState } from "../context/terminals";
import { backgroundWord, type Lane, type LaneMeta } from "@riker/core/lanes";
import { proposalHeadline } from "@riker/core/knowledge";
import { prChip, prLine } from "@riker/core/pr";
import { usd } from "@riker/core/spend";
import {
  journalSwitch,
  lines,
  switchWords,
  SwitchFrom,
} from "@riker/core/digests";
import { forwardSwitch } from "@riker/core/review-forward";
import {
  type Mention,
  mentionAt,
  mentionRef,
  suggestMentions,
} from "@riker/core/mentions";
import type { RailItem } from "@riker/core/rail";
import { isClosed, taskRef } from "@riker/core/rows";
import {
  Channel,
  AgentState,
  Kind,
  ProposalSource,
  ProposalStatus,
  type ProjectRow,
  type TaskRow,
  type TurnRow,
} from "@riker/core/types";
import { inTmux } from "@riker/core/driver";
import { overseerCandidates } from "@riker/core/manager";
import type { PlanReading } from "@riker/core/plan";
import { timerLine } from "@riker/core/timers";
import { FullScreenHost, TerminalHost } from "./agent-terminal";
import { BROWSER_ID } from "./use-browser";
import {
  closedLine,
  goToTab,
  hasTabs,
  pickTab,
  tabFor,
  tabsOverAgent,
  TaskTab,
  TaskTabs,
} from "./task-tabs";
import { toggleEarlier } from "./updates-timeline";
import {
  movePlanCursor,
  pagePlan,
  PlanProgress,
  PlanTab,
  ProjectTab,
  projectTab,
  ProjectTabBar,
  setProjectTab,
  stepTask,
  toggleAllSteps,
  toggleStep,
} from "./plan-tab";
import { ActionCard, ChatTurn } from "./chat-turn";
import { useTaskStanding, type TaskItem } from "./rail-row-shell";
import { ChatBubbles, talksInBubbles } from "./chat-bubbles";
import {
  actionTermId,
  sideTermId,
  unlessTyping,
  type TaskActions,
} from "./task-actions";
import { docReviewId } from "./use-doc-review";
import { lensDashId, prDashId, usePrDash } from "./use-pr-dash";
import { viewerId, viewerUnavailable } from "./use-viewer";
import { RAIL_WIDTH } from "./rail";
import {
  Badge,
  CHANNEL_WORD,
  dayClock,
  keepUnchanged,
  KeyHints,
  useKeyFor,
  priorityColor,
  toneColor,
  useLaneMeta,
} from "./ui";

type Terminals = ReturnType<typeof useTerminals>;

// A coding agent's terminal takes the Canvas while its session is live.
// The session decides, not the viewer: tmux answers the viewer late, and a
// Canvas that waited for it would draw the task's tabs first. Until the
// viewer is up the terminal shows connecting; a viewer that cannot open
// leaves the tabs, and once it stops, its Result in the chat shows.
function agentTerminal(
  store: Store,
  terminals: Terminals,
  task: TaskRow,
  live: boolean,
): string | undefined {
  if (!inTmux(store, task)) {
    return undefined;
  }
  const tm = terminals.forTask(task.id);
  if (tm) {
    return tm.running ? tm.id : undefined;
  }
  return live && !viewerUnavailable(task.id) ? viewerId(task.id) : undefined;
}

// ghdash (P), a System task's diff in revdiff (e), a task action's
// terminal (the guide's review, a quiz) or a side shell with no agent
// window to split takes the Canvas over the chat and the agent.
function overTerminal(
  terminals: Terminals,
  taskId: number,
): TermState | undefined {
  for (const id of [
    prDashId(taskId),
    docReviewId(taskId),
    actionTermId(taskId),
    sideTermId(taskId),
  ]) {
    const t = terminals.get(id);
    if (t?.running) {
      return t;
    }
  }
  return undefined;
}

// Whether the task's Canvas shows a terminal instead of its chat: a turn
// that lands there now (a task action's answer) is out of sight. `live` is
// whether the task's agent session runs (riker.isLive).
export function chatHidden(
  store: Store,
  terminals: Terminals,
  task: TaskRow,
  live: boolean,
): boolean {
  return Boolean(
    overTerminal(terminals, task.id) ??
    shownAgent(store, terminals, task, live),
  );
}

// The agent's terminal unless the owner went to a tab over it.
function shownAgent(
  store: Store,
  terminals: Terminals,
  task: TaskRow,
  live: boolean,
): string | undefined {
  return tabsOverAgent(task.id)
    ? undefined
    : agentTerminal(store, terminals, task, live);
}

// Whether the task's Canvas shows its tabs: work with no terminal over it.
export function showsTabs(
  store: Store,
  terminals: Terminals,
  task: TaskRow,
  live: boolean,
): boolean {
  return hasTabs(task) && !chatHidden(store, terminals, task, live);
}

type Compose = (initial: string, keep: (text: string) => void) => void;

export function Canvas(props: {
  actions: TaskActions;
  onSay: (text: string) => void;
  onCompose: Compose;
}) {
  const riker = useRiker();
  const terminals = useTerminals();
  const { isPaneFocused, setActivePane, sidebarVisible } = useFocus();
  const leave = () => setActivePane("rail");
  const { showToast } = useToast();
  const dims = useTerminalDimensions();
  let pane: Renderable | undefined;
  let scrollRef: ScrollBoxRenderable | undefined;

  const width = () =>
    dims().width - (sidebarVisible() ? RAIL_WIDTH + 2 : 0) - 6;
  const item = () => riker.selected();
  const task = createMemo(() => {
    const i = item();
    return i?.type === "task" ? riker.task(i.task.id) : null;
  });
  const live = () => {
    const t = task();
    return Boolean(t && riker.isLive(t));
  };
  const term = createMemo(() => {
    const t = task();
    return t ? shownAgent(riker.store, terminals, t, live()) : undefined;
  });
  const agentUnder = () => {
    const t = task();
    return Boolean(
      t && !term() && agentTerminal(riker.store, terminals, t, live()),
    );
  };
  // A review row under the selected task (core/reviews.ts): the Canvas
  // shows that review in place of the task's own body.
  const shownReview = createMemo(() => selectedReview(riker));
  const dash = createMemo(() => {
    const t = task();
    return t ? overTerminal(terminals, t.id) : undefined;
  });
  // ghdash on a PR lens row no task has.
  const lensDash = createMemo(() => {
    const i = item();
    const t = i?.type === "pr" ? terminals.get(lensDashId(i.mine.key)) : null;
    return t?.running ? t : undefined;
  });
  const attached = () => {
    const id = term();
    return (
      isPaneFocused("canvas") &&
      Boolean(dash() ?? lensDash() ?? (id && terminals.get(id)?.running))
    );
  };
  // The editor or the browser: over the Canvas, whatever is selected.
  const editor = () => terminals.get("editor");
  const browser = () => (editor() ? undefined : terminals.get(BROWSER_ID));
  const over = () => editor() ?? browser();
  const tabbed = () => {
    const t = task();
    return Boolean(t && showsTabs(riker.store, terminals, t, live()));
  };
  const showTab = (tab: TaskTab) => {
    const t = task();
    if (!t || !tabbed() || over()) {
      return false;
    }
    goToTab(t.id, tab);
  };
  // The selected project's plan while its Plan tab shows.
  const shownPlan = () => {
    const i = item();
    if (i?.type !== "project" || over()) {
      return null;
    }
    const reading = riker.plan(i.project.id);
    return reading && projectTab(i.project.id) === ProjectTab.plan
      ? { id: i.project.id, reading }
      : null;
  };
  // j/k on the Plan move its cursor over the steps; anywhere else, scroll.
  const onPlan = (to: number | "top" | "bottom", scroll: () => void) => () => {
    const p = shownPlan();
    if (!p || !movePlanCursor(p.reading, p.id, to)) {
      scroll();
    }
  };
  const page = (pages: number) => () => {
    const p = shownPlan();
    if (p && scrollRef) {
      pagePlan(scrollRef, p.reading, p.id, pages);
    } else {
      scrollRef?.scrollBy(pages, "viewport");
    }
  };
  const openStep = () => {
    const p = shownPlan();
    if (!p) {
      return false;
    }
    const t = stepTask(p.reading, p.id);
    if (!t) {
      showToast("No task on this step yet: ask the manager to make one.");
      return;
    }
    riker.select(`t${t.id}`);
  };

  useScope(
    "canvas",
    unlessTyping(
      {
        [Commands.NAV_DOWN]: onPlan(1, () => scrollRef?.scrollBy(2)),
        [Commands.NAV_UP]: onPlan(-1, () => scrollRef?.scrollBy(-2)),
        [Commands.NAV_TOP]: onPlan("top", () => scrollRef?.scrollTo(0)),
        [Commands.NAV_BOTTOM]: onPlan("bottom", () =>
          scrollRef?.scrollTo(scrollRef.scrollHeight),
        ),
        [Commands.OPEN]: openStep,
        [Commands.PLAN_FOLD_ALL]: () => {
          const p = shownPlan();
          return p && toggleAllSteps(p.reading, p.id) ? undefined : false;
        },
        [Commands.SCROLL_PAGEDOWN]: page(0.8),
        [Commands.SCROLL_PAGEUP]: page(-0.8),
        [Commands.BACK_TO_RAIL]: leave,
        [Commands.ESCAPE_RAIL]: leave,
        [Commands.CANVAS_TAB_1]: () => showTab(TaskTab.brief),
        [Commands.CANVAS_TAB_2]: () => showTab(TaskTab.notes),
        [Commands.CANVAS_TAB_3]: () => showTab(TaskTab.updates),
        [Commands.CANVAS_UNFOLD]: () => {
          const p = shownPlan();
          if (p) {
            return toggleStep(p.reading, p.id) ? undefined : false;
          }
          const t = task();
          if (!t || !tabbed() || tabFor(riker, t.id) !== TaskTab.updates) {
            return false;
          }
          toggleEarlier(t.id);
        },
        ...props.actions,
      },
      () => isPaneFocused("input"),
    ),
    { target: () => pane },
  );

  // k,j typed fast goes back to the rail: k scrolls at once, and a j right
  // after it leaves instead of scrolling. An attached terminal holds the
  // sequence itself (agent-terminal.tsx), and the chat box its own.
  usePaneEscapes("canvas", {
    target: () => pane,
    enabled: () => terminals.attached() === null,
  });

  // ghdash goes when the selection moves on: it polls GitHub while it runs.
  const prDash = usePrDash();
  createEffect(
    on(
      () => riker.selectedKey(),
      () => {
        const i = item();
        const t = task();
        prDash.closeOthers(
          t ? prDashId(t.id) : i?.type === "pr" ? lensDashId(i.mine.key) : null,
        );
      },
    ),
  );

  // A newly selected item opens at its newest line; task tabs and the Plan
  // place their own (task-tabs.tsx, plan-tab.tsx).
  createEffect(
    on(
      () => riker.selectedKey(),
      () =>
        queueMicrotask(() => {
          if (!tabbed() && !shownPlan()) {
            scrollRef?.scrollTo(scrollRef.scrollHeight);
          }
        }),
    ),
  );

  return (
    <Pane name="canvas" ref={(r) => (pane = r)}>
      <Show when={editor()}>
        {(ed: Accessor<TermState>) => (
          <>
            <box paddingLeft={2} paddingTop={1} flexShrink={0}>
              <text
                fg={useTheme().primary}
                attributes={1}
              >{`Editing ${ed().title} · save and quit the editor to finish`}</text>
            </box>
            <TerminalHost
              id={ed().id}
              attached={() => isPaneFocused("canvas")}
              pane={() => pane}
              onDetach={leave}
            />
          </>
        )}
      </Show>
      <Show when={browser()}>
        {(b: Accessor<TermState>) => (
          <FullScreenHost
            id={b().id}
            attached={() => isPaneFocused("canvas")}
            onDetach={leave}
          />
        )}
      </Show>
      <Switch
        fallback={
          <Show when={!over()}>
            <Opening />
          </Show>
        }
      >
        <Match when={over()}>{null}</Match>
        <Match when={task()}>
          {(t: Accessor<TaskRow>) => (
            <>
              <TaskHeader task={t()} width={width()} />
              <Show
                when={!dash()}
                fallback={
                  <TerminalHost
                    id={dash()?.id ?? prDashId(t().id)}
                    attached={attached}
                    pane={() => pane}
                    onDetach={leave}
                  />
                }
              >
                <Show
                  when={!shownReview()}
                  fallback={
                    <ReviewView
                      reviewKey={shownReview()!}
                      scrollRef={(r) => (scrollRef = r)}
                    />
                  }
                >
                  <Show
                    when={term()}
                    fallback={
                      <Show
                        when={hasTabs(t())}
                        fallback={
                          <TaskChat
                            task={t()}
                            width={width()}
                            scrollRef={(r) => (scrollRef = r)}
                          />
                        }
                      >
                        <TaskTabs
                          task={t()}
                          width={width()}
                          agent={agentUnder()}
                          scrollRef={(r) => (scrollRef = r)}
                        />
                      </Show>
                    }
                  >
                    {(id: Accessor<string>) => (
                      <TerminalHost
                        id={id()}
                        attached={attached}
                        pane={() => pane}
                        onDetach={leave}
                        agent
                        vimFocused={() => riker.desk.vimFocused(t().id)}
                      />
                    )}
                  </Show>
                </Show>
              </Show>
              <PendingCard taskId={t().id} />
              <ChatInput
                draft={`t${t().id}`}
                placeholder={placeholderFor(t())}
                hidden={() => attached() || t().kind === Kind.coding}
                onSay={(text) => {
                  pickTab(t().id, TaskTab.updates);
                  props.onSay(text);
                }}
                onCompose={props.onCompose}
              />
            </>
          )}
        </Match>
        <Match when={item()?.type === "pr" && item()}>
          {(i: Accessor<RailItem>) => (
            <Show
              when={lensDash()}
              fallback={
                <LensPrView item={i() as Extract<RailItem, { type: "pr" }>} />
              }
            >
              {(d: Accessor<TermState>) => (
                <>
                  <LensPrTitle
                    item={i() as Extract<RailItem, { type: "pr" }>}
                  />
                  <TerminalHost
                    id={d().id}
                    attached={attached}
                    pane={() => pane}
                    onDetach={leave}
                  />
                </>
              )}
            </Show>
          )}
        </Match>
        <Match when={item()?.type === "project" && item()}>
          {(i: Accessor<RailItem>) => {
            const p = () => i() as Extract<RailItem, { type: "project" }>;
            const id = () => p().project.id;
            const manager = () => riker.manager(id());
            const plan = () => shownPlan();
            return (
              <>
                <ProjectView
                  item={p()}
                  width={width()}
                  compact={Boolean(manager() || plan())}
                />
                <Show when={riker.plan(id())}>
                  {(r: Accessor<PlanReading>) => (
                    <ProjectTabBar
                      projectId={id()}
                      counts={`${r().done}/${r().work.length}`}
                    />
                  )}
                </Show>
                <Show
                  when={plan()}
                  fallback={
                    <Show
                      when={manager()}
                      fallback={<NoManager projectId={id()} />}
                    >
                      {(m: Accessor<TaskRow>) => (
                        <TaskChat
                          task={m()}
                          width={width()}
                          scrollRef={(r) => (scrollRef = r)}
                        />
                      )}
                    </Show>
                  }
                >
                  {(shown: Accessor<{ id: number; reading: PlanReading }>) => (
                    <PlanTab
                      projectId={shown().id}
                      reading={shown().reading}
                      width={width()}
                      scrollRef={(r) => (scrollRef = r)}
                      onOpen={(taskId) => riker.select(`t${taskId}`)}
                    />
                  )}
                </Show>
                <ChatInput
                  draft={`p${id()}`}
                  placeholder={`Ask about ${p().project.name}, or tell its manager what to do... (@ names a task, ^g editor)`}
                  hidden={() => false}
                  onSay={(text) => {
                    setProjectTab(id(), ProjectTab.chat);
                    props.onSay(text);
                  }}
                  onCompose={props.onCompose}
                />
              </>
            );
          }}
        </Match>
      </Switch>
    </Pane>
  );
}

function TaskHeader(props: { task: TaskRow; width: number }) {
  const theme = useTheme();
  const riker = useRiker();
  const row = createMemo((): TaskItem | null => {
    const item = riker
      .items()
      .find((i) => i.type === "task" && i.task.id === props.task.id);
    return item?.type === "task" ? item : null;
  });
  const lane = () => row()?.lane ?? null;
  // A coding task's line under its rail title (its next step, mostly), in
  // the same words and color, with room here for two lines of it. Equal by
  // what it says: a running spinner works it out again each frame.
  const standing = useTaskStanding();
  const detail = createMemo(
    () => {
      const item = row();
      // A start in flight has the header's own line (says).
      return props.task.kind === Kind.coding &&
        item &&
        !riker.isStarting(item.task.id)
        ? (standing(item, theme).view.detail ?? null)
        : null;
    },
    null,
    { equals: (a, b) => a?.text === b?.text && a?.color === b?.color },
  );
  const metaOf = useLaneMeta();
  const meta = () => (lane() ? metaOf(lane()!) : null);
  const came = createMemo(() => {
    // A timer is Riker's own line, not where the task came from.
    const first = riker
      .messages(props.task.id)
      .find((m) => m.channel !== Channel.timer);
    const from = first
      ? `${CHANNEL_WORD[first.channel]} · ${first.author_name} · ${first.title}`
      : "typed by you";
    return `${from} · ${dayClock(props.task.created_at, riker.now())}`;
  });
  // What is due on it: follow-ups, schedules, the reminder.
  const timers = createMemo(() => {
    const lines = riker
      .timers(props.task.id)
      .map((t) => timerLine(t, riker.now()));
    return lines.length
      ? truncate(`timers · ${lines.join(" · ")}`, Math.max(20, props.width - 4))
      : null;
  });
  // The task's PR as of the last read; P opens it in ghdash. Several PRs
  // it works on are a word each.
  const pr = createMemo(() => {
    const work = riker.workPrs(props.task);
    if (work.length > 1) {
      const chips = work.map((w) =>
        w.status
          ? { ...prChip(w.status), repo: w.pr.repo }
          : {
              text: `#${w.pr.number} not read yet`,
              tone: "muted" as const,
              repo: w.pr.repo,
            },
      );
      const words = chips.map((c) => `${c.repo.split("/")[1]}${c.text}`);
      const open = chips.find((c) => c.tone !== "accent");
      return {
        text: truncate(
          `PRs · ${words.join(" · ")}  (P ghdash)`,
          Math.max(20, props.width - 4),
        ),
        tone: open?.tone ?? ("accent" as const),
      };
    }
    const found = riker.taskPrStatus(props.task);
    if (!found) {
      return null;
    }
    const { pr: ref, status } = found;
    const text = status
      ? prLine(status)
      : `PR ${ref.repo}#${ref.number} · not read yet`;
    return {
      text: truncate(`${text}  (P ghdash)`, Math.max(20, props.width - 4)),
      tone: status ? prChip(status).tone : ("muted" as const),
    };
  });
  // What its headless turns have cost (riker-tools spend, the Board's Cost).
  const spent = () => {
    const s = riker.taskSpend(props.task.id);
    return s.calls ? ` · ${usd(s.cost)} spent` : "";
  };
  const says = () => {
    const t = props.task;
    if (riker.isStarting(t.id)) {
      return "starting the agent…";
    }
    // Detail, when shown, says its question already.
    if (t.agent_state === AgentState.waiting && t.agent_says) {
      return detail() ? null : `agent ${t.agent_says}`;
    }
    if (t.agent_state === AgentState.queued && t.queue_reason) {
      return `waiting to start: ${t.queue_reason}`;
    }
    if (t.agent_state === AgentState.idle && (t.agent_background ?? 0) > 0) {
      return `agent ${backgroundWord(t.agent_background ?? 0)}`;
    }
    if (t.waiting_on) {
      return `waiting on ${t.waiting_on}`;
    }
    return null;
  };

  // A branch, not an early return: the Canvas keeps this header when the
  // selection moves from Home to a task, so the body must follow props.
  return (
    <Show
      when={props.task.kind !== Kind.home}
      fallback={
        <box
          flexDirection="column"
          flexShrink={0}
          paddingLeft={2}
          paddingTop={1}
        >
          <text fg={theme.primary} attributes={1}>
            Home · the Assistant
          </text>
          <text fg={theme.textMuted} wrapMode="word">
            Ask about any work (@ names a task or project), or tell it to make,
            move, start or close things.
          </text>
        </box>
      }
    >
      <box
        flexDirection="column"
        flexShrink={0}
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
      >
        <box flexDirection="row" justifyContent="space-between">
          <text>
            <span
              style={{ fg: theme.textMuted }}
            >{`${taskRef(props.task.id)}  `}</span>
            <span
              style={{
                fg: priorityColor(theme, props.task.priority) ?? theme.primary,
                attributes: 1,
              }}
            >
              {truncate(props.task.title, Math.max(20, props.width - 32))}
            </span>
          </text>
          <box flexDirection="row" gap={1}>
            <Show when={props.task.priority !== "regular"}>
              <Badge
                text={props.task.priority}
                color={priorityColor(theme, props.task.priority)}
              />
            </Show>
            <Show when={meta()}>
              {(m: Accessor<LaneMeta>) => (
                <Badge text={m().word} color={toneColor(theme, m().tone)} />
              )}
            </Show>
          </box>
        </box>
        <text fg={theme.textMuted} wrapMode="word">
          {`${props.task.kind} · ${came()}${spent()}`}
        </text>
        <Show when={detail()}>
          {(d: Accessor<NonNullable<ReturnType<typeof detail>>>) => (
            <text fg={d().color} wrapMode="word">
              {truncate(d().text, Math.max(20, (props.width - 4) * 2 - 10))}
            </text>
          )}
        </Show>
        <Show when={pr()}>
          {(p: Accessor<NonNullable<ReturnType<typeof pr>>>) => (
            <text fg={toneColor(theme, p().tone)}>{p().text}</text>
          )}
        </Show>
        <Show when={timers()}>
          <text fg={theme.accent}>{timers() ?? ""}</text>
        </Show>
        <Show when={props.task.triage_reason}>
          <text
            fg={theme.textMuted}
            wrapMode="word"
          >{`triage: ${props.task.triage_reason}`}</text>
        </Show>
        <Show when={says()}>
          <text fg={theme.warning} wrapMode="word">
            {says() ?? ""}
          </text>
        </Show>
      </box>
    </Show>
  );
}

function TaskChat(props: {
  task: TaskRow;
  width: number;
  scrollRef: (r: ScrollBoxRenderable) => void;
}) {
  const riker = useRiker();
  const theme = useTheme();
  const key = useKeyFor();
  const turns = createMemo((prev?: TurnRow[]) =>
    keepUnchanged(prev, riker.turns(props.task.id)),
  );
  const latestAgentId = createMemo(
    () => [...turns()].reverse().find((t) => t.role === "agent")?.id ?? null,
  );
  // A System task's open proposals: which doc, how big, and why.
  const proposals = createMemo(() => {
    return props.task.kind === Kind.system
      ? riker
          .proposals(props.task.id)
          .filter((p) => p.status === ProposalStatus.open)
      : [];
  });
  // What Riker asks, on a System task.
  const brief = createMemo((): string | null =>
    props.task.kind === Kind.system && riker.briefEditable(props.task.id)
      ? props.task.summary
      : null,
  );
  const hint = createMemo((): [string, string][] => {
    const t = props.task;
    if (t.kind === Kind.home) {
      return [
        [key(Commands.TYPE), "talk"],
        ["@", "name a task or project"],
      ];
    }
    if (t.kind === Kind.manager) {
      return [
        [key(Commands.TYPE), "talk to the manager"],
        [key(Commands.STOP), "stop its turn"],
      ];
    }
    if (t.kind === Kind.system) {
      return proposals().length
        ? [
            [key(Commands.DOC_REVIEW), "read the diff"],
            [key(Commands.DOC_ACCEPT), "accept"],
            [key(Commands.DOC_REJECT), "reject"],
            ...(proposals().some((p) => p.source !== ProposalSource.shipped)
              ? ([[key(Commands.TYPE), "notes to redraft it"]] as [
                  string,
                  string,
                ][])
              : []),
          ]
        : [
            [key(Commands.DOC_ACCEPT), "accept"],
            [key(Commands.DOC_REJECT), "skip"],
          ];
    }
    return [[key(Commands.TYPE), "type"]];
  });

  return (
    <scrollbox
      ref={props.scrollRef}
      flexGrow={1}
      flexBasis={0}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      stickyScroll
      stickyStart="bottom"
    >
      <Show when={brief()}>
        {(text: Accessor<string>) => (
          <box flexDirection="column" marginBottom={1}>
            <text fg={theme.textMuted}>Riker asks</text>
            <text wrapMode="word">{text()}</text>
          </box>
        )}
      </Show>
      <For each={proposals()}>
        {(p) => (
          <box flexDirection="column" marginBottom={1}>
            <text fg={theme.primary}>{proposalHeadline(p)}</text>
            <Show when={p.reason}>
              <text wrapMode="word" fg={theme.textMuted}>
                {p.reason}
              </text>
            </Show>
          </box>
        )}
      </For>
      <Show
        when={talksInBubbles(props.task)}
        fallback={
          <For each={turns()}>
            {(turn) => (
              <ChatTurn
                turn={turn}
                latestAgent={turn.id === latestAgentId()}
                width={props.width}
              />
            )}
          </For>
        }
      >
        <ChatBubbles turns={turns()} width={props.width} />
      </Show>
      <Show when={isClosed(props.task) && props.task.kind !== Kind.home}>
        <text fg={theme.textMuted}>{closedLine(props.task)}</text>
      </Show>
      <box paddingLeft={1} marginTop={1}>
        <KeyHints hints={hint()} />
      </box>
    </scrollbox>
  );
}

function PendingCard(props: { taskId: number }) {
  const riker = useRiker();
  const pending = createMemo(() => riker.pendingAction(props.taskId));
  return (
    <Show when={pending()}>
      {(p: Accessor<NonNullable<ReturnType<typeof riker.pendingAction>>>) => (
        <ActionCard action={p().action} result={p().turn.action_result} />
      )}
    </Show>
  );
}

function mentionLine(m: Mention, openTasks: (p: ProjectRow) => number): string {
  if (m.type === "project") {
    const open = openTasks(m.project);
    return `@${mentionRef(m)}  project ${m.project.name}, ${open} open`;
  }
  const t = m.task;
  return `${taskRef(t.id)}  ${t.title}${t.status === "open" ? "" : ` (${t.status})`}`;
}

// Each task's unsent text: what the editor handed back (the box unmounts
// while the editor has the Canvas) and what was typed before the selection
// moved on. The box stays mounted from task to task, so without this a draft
// would follow you, even into Home's box, where enter sends it.
const unsent = new Map<string, string>();

// A coding task has no box: its agent is talked to in its own terminal.
function placeholderFor(task: TaskRow): string {
  return task.kind === Kind.home
    ? "Ask about anything, or tell riker what to do... (@ names a task or project, ^g editor)"
    : "Tell the agent what's wrong, or ask about anything here... (^g editor)";
}

// The box under the chat. Typing always continues the same conversation.
// `@` offers tasks and projects to name; enter or tab takes the highlighted
// one. While a live terminal is attached, keys go to it, so the box hides
// (but keeps its draft) until detach.
// `draft` keys its unsent text: `t<id>` for a task, `p<id>` for a project.
function ChatInput(props: {
  draft: string;
  placeholder: string;
  hidden: () => boolean;
  onSay: (text: string) => void;
  onCompose: Compose;
}) {
  const theme = useTheme();
  const riker = useRiker();
  const { setActivePane } = useFocus();
  const p = usePane("input");
  let input: InputRenderable | undefined;
  const [before, setBefore] = createSignal("");
  const [pick, setPick] = createSignal(0);
  const [dismissed, setDismissed] = createSignal<string | null>(null);

  const mention = createMemo(() => {
    const at = mentionAt(before());
    return at && dismissed() !== before() ? at : null;
  });
  const suggestions = createMemo(() => {
    const at = mention();
    return at ? suggestMentions(riker.store, at.query) : [];
  });
  const offering = () => suggestions().length > 0;

  const track = () => {
    const value = input?.value ?? "";
    setBefore(value.slice(0, input?.cursorOffset ?? value.length));
    setPick(0);
  };

  const take = () => {
    const at = mention();
    const chosen = suggestions()[pick()];
    if (!input || !at || !chosen) {
      return false;
    }
    const value = input.value;
    const cut = before().length;
    const ref = `@${mentionRef(chosen)} `;
    input.value =
      value.slice(0, at.start) + ref + value.slice(cut).replace(/^ /, "");
    input.cursorOffset = at.start + ref.length;
    track();
  };

  onMount(() => {
    const text = unsent.get(props.draft);
    unsent.delete(props.draft);
    if (input && text) {
      input.value = text;
    }
  });
  // Read at unmount, when the task accessor may already be gone.
  let shown = props.draft;
  const keep = () => {
    const text = input?.value ?? "";
    if (text) {
      unsent.set(shown, text);
    }
  };
  createEffect(
    on(
      () => props.draft,
      (id) => {
        if (!input) {
          return;
        }
        keep();
        shown = id;
        input.value = unsent.get(id) ?? "";
        unsent.delete(id);
        track();
      },
      { defer: true },
    ),
  );
  onCleanup(keep);

  // Focusing the pane focuses the field inside it. A hidden box (a coding
  // task's) passes focus on, so tab cycles past it.
  createEffect(() => {
    if (p.isFocused() && props.hidden()) {
      setActivePane("rail");
      return;
    }
    if (p.isFocused()) {
      setTimeout(() => input?.focus(), 0);
    }
  });

  // k,j typed fast goes back to the rail (an escape sequence). The box types
  // the first letter as usual, so a lone k never waits, and takes it back
  // out. The field itself, not the pane: a dialog over it (go to, the
  // palette) has a box of its own, where k,j is just typed.
  useInputEscapes("input", () => input, {
    enabled: () => !props.hidden(),
    onRetract: track,
  });

  useScope(
    "input",
    {
      [Commands.INPUT_SUBMIT]: () => {
        if (offering()) {
          return take();
        }
        const text = input?.value ?? "";
        if (!text.trim()) {
          return;
        }
        props.onSay(text);
        if (input) {
          input.value = "";
        }
        track();
      },
      [Commands.INPUT_COMPLETE]: () => (offering() ? take() : false),
      [Commands.INPUT_PICK_UP]: () => {
        if (!offering()) {
          return false;
        }
        setPick((i) => (i + suggestions().length - 1) % suggestions().length);
      },
      [Commands.INPUT_PICK_DOWN]: () => {
        if (!offering()) {
          return false;
        }
        setPick((i) => (i + 1) % suggestions().length);
      },
      [Commands.INPUT_LEAVE]: () => {
        if (offering()) {
          setDismissed(before());
          return;
        }
        setActivePane("canvas");
      },
      [Commands.ESCAPE_RAIL]: () => setActivePane("rail"),
      [Commands.INPUT_EDITOR]: () => {
        const id = props.draft;
        const text = input?.value ?? "";
        // The editor owns the text now. The box unmounts under it and keeps
        // what it holds, so it lets go first; only a cancel hands it back.
        if (input) {
          input.value = "";
        }
        track();
        props.onCompose(text, (back) => {
          if (back) {
            unsent.set(id, back);
          }
        });
      },
    },
    { target: p.target },
  );

  return (
    <box flexDirection="column" flexShrink={0} visible={!props.hidden()}>
      <Show when={offering()}>
        <box
          flexDirection="column"
          marginLeft={2}
          marginTop={1}
          paddingLeft={1}
          paddingRight={1}
          border
          borderStyle="rounded"
          borderColor={theme.border}
        >
          <For each={suggestions()}>
            {(m: Mention, i) => (
              <text
                fg={
                  i() === pick()
                    ? contrastingForeground(theme.secondary)
                    : theme.text
                }
                bg={i() === pick() ? theme.secondary : undefined}
              >
                {truncate(
                  mentionLine(m, (p) => riker.projectSummary(p).open),
                  70,
                )}
              </text>
            )}
          </For>
        </box>
      </Show>
      <box
        ref={p.ref}
        flexShrink={0}
        marginTop={1}
        marginLeft={1}
        marginRight={1}
        paddingLeft={1}
        paddingRight={1}
        border
        borderStyle="rounded"
        borderColor={p.isFocused() ? theme.secondary : theme.border}
        focusedBorderColor={theme.secondary}
      >
        <input
          ref={(r: InputRenderable) => (input = r)}
          placeholder={props.placeholder}
          onInput={track}
          focusedBackgroundColor={theme.background}
          backgroundColor={theme.background}
          cursorColor={theme.primary}
          focusedTextColor={theme.text}
          textColor={theme.text}
        />
      </box>
    </box>
  );
}

// A project's Canvas is its manager's conversation (or, with a plan, its
// Plan tab), under this header: the project's name, counts, the bar of
// its plan's steps done and its standing, never its task list (the rail
// folds that open). Its keys are the footer's, which lists only what acts
// on a project.
function ProjectView(props: {
  item: Extract<RailItem, { type: "project" }>;
  width: number;
  // Its chat or its Plan under the header: the standing keeps to a line.
  compact: boolean;
}) {
  const theme = useTheme();
  const riker = useRiker();
  const p = () => riker.project(props.item.project.id) ?? props.item.project;
  const reading = () => riker.plan(p().id);
  const steps = () => (reading()?.work.length ? reading() : null);
  // Off by default says nothing the owner chose, and the line is short.
  const forwarding = () => {
    const now = forwardSwitch(riker.desk.config(), p());
    return now.on || now.from === SwitchFrom.project
      ? switchWords("forward reviews", now)
      : "";
  };
  // The bar says how many steps are done; this, what it cannot.
  const plan = () => {
    const r = reading();
    if (!r) {
      return "no plan";
    }
    const n = r.unplanned.length;
    return [
      r.work.length ? "" : "plan has no steps",
      n ? `${n} unplanned task${n === 1 ? "" : "s"}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const standing = () => {
    const text = p().standing;
    if (!text) {
      return null;
    }
    const at = p().standing_at
      ? ` · ${dayClock(p().standing_at!, riker.now())}`
      : "";
    return {
      text: props.compact
        ? truncate(lines(text).join(" · "), Math.max(20, props.width - 14))
        : text,
      at,
    };
  };
  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      flexShrink={0}
    >
      <text fg={theme.secondary} attributes={1}>
        {`Project · ${p().name}`}
      </text>
      <text fg={theme.textMuted} wrapMode="word">
        {[
          `tmux ${p().tmux_session}`,
          props.item.repos.join(", ") || "no repo",
          `${props.item.open} open`,
          props.item.working ? `${props.item.working} working` : "",
          switchWords("journal", journalSwitch(riker.desk.config(), p())),
          forwarding(),
          plan(),
          p().done_at ? "marked done" : "",
          syncWords(riker.syncStatus(p().id)),
        ]
          .filter(Boolean)
          .join(" · ")}
      </text>
      <Show when={steps() || standing()}>
        <box flexDirection="column" marginTop={1}>
          <Show when={steps()}>
            {(r: Accessor<PlanReading>) => (
              <PlanProgress reading={r()} width={props.width - 4} />
            )}
          </Show>
          <Show when={standing()}>
            {(st: Accessor<{ text: string; at: string }>) => (
              <>
                <text fg={theme.textMuted}>{`standing${st().at}`}</text>
                <text wrapMode="word">{st().text}</text>
              </>
            )}
          </Show>
        </box>
      </Show>
    </box>
  );
}

// Where a bound project syncs, and what fails there; nothing if unbound.
function syncWords(view: SyncView | null): string {
  if (!view) {
    return "";
  }
  return view.failing > 0
    ? `sync ${view.target}: ${view.failing} failing`
    : `sync ${view.target}${view.lastSync ? "" : ": not written yet"}`;
}

// A project's chat before it has a manager: what one is and how to start
// it, and the tasks that read as an overview, any of which could be one.
function NoManager(props: { projectId: number }) {
  const theme = useTheme();
  const riker = useRiker();
  const candidates = createMemo(() =>
    overseerCandidates(
      riker
        .tasksForProject(props.projectId)
        .filter((t) => t.status === "open" || t.status === "later"),
    ),
  );
  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      flexGrow={1}
      flexBasis={0}
    >
      <text fg={theme.textMuted} wrapMode="word">
        No manager yet. Type below (i) and one starts: it reads the whole
        project, answers about it, keeps its standing and runs its tasks.
      </text>
      <For each={candidates()}>
        {(t) => (
          <text fg={theme.textMuted} wrapMode="word">
            {`${taskRef(t.id)} reads as an overview: make it the manager from the palette (:), its chat kept.`}
          </text>
        )}
      </For>
    </box>
  );
}

// Over ghdash on a PR lens row no task has: which PR it is.
function LensPrTitle(props: { item: Extract<RailItem, { type: "pr" }> }) {
  const theme = useTheme();
  const pr = () => props.item.mine;
  return (
    <box paddingLeft={2} paddingTop={1} flexShrink={0}>
      <text fg={theme.secondary} attributes={1}>
        {`${pr().repo}#${pr().number} · ${pr().title}`}
      </text>
    </box>
  );
}

// One of the owner's open PRs that no task has, from the rail's PR lens:
// what GitHub last said of it, and the way to make it a task.
function LensPrView(props: { item: Extract<RailItem, { type: "pr" }> }) {
  const theme = useTheme();
  const key = useKeyFor();
  const riker = useRiker();
  const pr = () => props.item.mine;
  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      flexGrow={1}
      flexShrink={0}
      flexBasis={0}
    >
      <text fg={theme.secondary} attributes={1} wrapMode="word">
        {`${pr().repo}#${pr().number} · ${pr().title}`}
      </text>
      <text fg={theme.textMuted} wrapMode="word">
        {[
          `opened ${dayClock(pr().createdAt, riker.now())}`,
          pr().branch ? `branch ${pr().branch}` : "",
          pr().url,
        ]
          .filter(Boolean)
          .join(" · ")}
      </text>
      <text wrapMode="word" marginTop={1}>
        {pr().status ? prLine(pr().status!) : "Not read yet."}
      </text>
      <text fg={theme.textMuted} wrapMode="word" marginTop={1}>
        No task has this PR. Enter on its row offers to make a coding task that
        works on it, so its reviews and CI land there.
      </text>
      <KeyHints
        hints={[
          ["enter", "make a task"],
          [key(Commands.OPEN_URL), "open in browser"],
          [key(Commands.PR_DASH), "ghdash"],
          [key(Commands.LENS_PRS), "back to tasks"],
        ]}
      />
    </box>
  );
}

function Opening() {
  const theme = useTheme();
  const key = useKeyFor();
  const riker = useRiker();
  const metaOf = useLaneMeta();
  const hour = () => riker.now().getHours();
  const greeting = () =>
    hour() < 12
      ? "Good morning"
      : hour() < 18
        ? "Good afternoon"
        : "Good evening";
  const lanes = createMemo(() => {
    const counts = new Map<string, number>();
    for (const i of riker.items()) {
      if (i.type !== "task" || i.copy) {
        continue;
      }
      counts.set(i.lane, (counts.get(i.lane) ?? 0) + 1);
    }
    return [...counts.entries()];
  });
  return (
    <box flexDirection="column" paddingLeft={2} paddingTop={1} flexGrow={1}>
      <text fg={theme.primary} attributes={1}>
        {greeting()}
      </text>
      <text fg={theme.textMuted}>{riker.now().toDateString()}</text>
      <box flexDirection="column" marginTop={1}>
        <For
          each={lanes()}
          fallback={<text fg={theme.textMuted}>Nothing waits on you.</text>}
        >
          {([lane, n]) => {
            const meta = metaOf(lane as Lane);
            return (
              <text>
                <span
                  style={{ fg: toneColor(theme, meta.tone) }}
                >{`${meta.mark} ${n} `}</span>
                <span style={{ fg: theme.text }}>{meta.word}</span>
              </text>
            );
          }}
        </For>
      </box>
      <box marginTop={1}>
        <KeyHints
          hints={[
            [key(Commands.WALK_NEXT), "walk me through my tasks"],
            [key(Commands.GO_HOME), "home"],
            [key(Commands.NEW_TASK), "new task"],
            [key(Commands.VIEW_TOGGLE), "board"],
          ]}
        />
      </box>
    </box>
  );
}
