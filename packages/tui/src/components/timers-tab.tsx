// The Timers tab: every reminder, follow-up and schedule still to fire
// (core/timers.ts), soonest first, under the ones that fired and still ring
// (their tasks under the rail's Due). Every change goes through the desk's
// timer methods, the same ones the retime, snooze and unschedule moves run,
// so this list and riker-tools never disagree, and ctrl+z takes one back.

import { createMemo, createSignal, Show } from "solid-js";
import { truncate, useTheme } from "@andycmaj/opentui-app";
import { Commands } from "../commands";
import { useRiker } from "../context/riker";
import { useToast } from "../context/toast";
import { errorMessage } from "@riker/core/log";
import { taskRef } from "@riker/core/rows";
import {
  DAY_MS,
  describeRule,
  inTimerFilter,
  kindWord,
  parseWhen,
  rowWhen,
  TIMER_FILTERS,
  TimerFilter,
  timerRef,
  TimerStage,
  type TimerListRow,
} from "@riker/core/timers";
import { TimerKind } from "@riker/core/types";
import type { HelpCtx } from "../keymap";
import type { Actions, Dialogs } from "./actions";
import {
  ExpandList,
  FilterPills,
  listCursor,
  selColor,
  type ListEntry,
} from "./expand-list";
import { ChoiceModal, PromptModal } from "./modals";
import { useKeyFor } from "./ui";

type Handler = () => false | void;

const HOUR = 3_600_000;

// Kept across tab switches, like the Board's tab.
const [filter, setFilter] = createSignal<TimerFilter>(TimerFilter.all);
export const setTimersFilter = setFilter;
const cursor = listCursor();

// "Mon Dec 15 09:00", in the owner's time.
function stamp(iso: string): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${day} ${d.toTimeString().slice(0, 5)}`;
}

// What it says on its row: a schedule its rule, then the note.
function what(row: TimerListRow): string {
  const rule = row.rule ? describeRule(row.rule) : null;
  const said = [rule, row.note].filter(Boolean).join(" · ");
  return said || (row.kind === TimerKind.remind ? "put away until then" : "—");
}

export function useTimersTab(opts: {
  active: () => boolean;
  actions: Actions;
  dialogs: Dialogs;
}) {
  const riker = useRiker();
  const { showToast } = useToast();
  const all = createMemo(() => (opts.active() ? riker.timerList() : []));
  const rows = createMemo(() =>
    all().filter((r) => inTimerFilter(r, filter())),
  );
  const row = (): TimerListRow | null =>
    rows()[cursor.index(rows().length)] ?? null;
  const move = (d: number) => cursor.move(d, rows().length);

  const onRow =
    (fn: (r: TimerListRow) => false | void): Handler =>
    () => {
      if (!opts.active()) {
        return false;
      }
      const r = row();
      return r ? fn(r) : false;
    };

  // A desk call's refusal (a rule it cannot read, a time past) is a toast.
  const attempt = (fn: () => string) => {
    try {
      showToast(fn());
    } catch (err) {
      showToast(errorMessage(err), 4000, "error");
    }
  };

  const label = (r: TimerListRow) =>
    `${timerRef(r.timerId)} (${kindWord(r.kind)} on ${taskRef(r.taskId)})`;

  const edit = (r: TimerListRow) => {
    if (r.kind === TimerKind.schedule) {
      opts.dialogs.show(() => (
        <PromptModal
          title={`New rule for ${label(r)}`}
          hint="Days and a local time: daily 7am, weekdays 09:00, mon,thu 14:30."
          initial={r.rule ?? ""}
          onSubmit={(text) =>
            attempt(() => {
              const t = riker.desk.retime(r.timerId, { rule: text });
              return `${timerRef(t.id)} ${describeRule(t.rule ?? text)}, next ${stamp(t.due_at)}`;
            })
          }
          onClose={opts.dialogs.close}
        />
      ));
      return;
    }
    opts.dialogs.show(() => (
      <PromptModal
        title={`Move ${label(r)}`}
        hint={`Now ${stamp(r.at)}. How long from now (30m, 3h, 1d, 2w), or a date and time (2026-12-20T09:00).`}
        onSubmit={(text) =>
          attempt(() => {
            const t = riker.desk.retime(r.timerId, {
              at: parseWhen(text, riker.now()),
            });
            return `${timerRef(t.id)} now ${stamp(t.due_at)}`;
          })
        }
        onClose={opts.dialogs.close}
      />
    ));
  };

  // A pending one moves on from when it was due; one that rang is set again
  // from now: a reminder puts its task away again, a follow-up comes back.
  const snooze = (r: TimerListRow): false | void => {
    const by = (word: string, ms: number) => ({
      label: word,
      run: () =>
        attempt(() => {
          const t = riker.desk.snooze(r.timerId, ms);
          return `${timerRef(t.id)} now ${stamp(t.due_at)}`;
        }),
    });
    if (r.stage === TimerStage.rang) {
      if (r.kind === TimerKind.schedule) {
        return false;
      }
      const again = (word: string, ms: number) => ({
        label: word,
        run: () =>
          attempt(() => {
            const at =
              r.kind === TimerKind.remind
                ? riker.desk.remind(r.taskId, Math.round(ms / DAY_MS))
                : riker.desk.followup(
                    r.taskId,
                    new Date(riker.now().getTime() + ms),
                    r.note,
                  ).due_at;
            riker.desk.dismissRang(r.messageId!);
            return `${taskRef(r.taskId)} again ${stamp(at)}`;
          }),
      });
      const remind = r.kind === TimerKind.remind;
      opts.dialogs.show(() => (
        <ChoiceModal
          title={
            remind
              ? `Remind me about ${taskRef(r.taskId)} again`
              : `Follow up on ${taskRef(r.taskId)} again`
          }
          hint={
            remind
              ? "Put away again until the day you pick, then back that morning."
              : "The same note, from now."
          }
          choices={
            remind
              ? [
                  again("Tomorrow", DAY_MS),
                  again("In 3 days", 3 * DAY_MS),
                  again("Next week", 7 * DAY_MS),
                ]
              : [
                  again("In 1 hour", HOUR),
                  again("In 3 hours", 3 * HOUR),
                  again("Tomorrow", DAY_MS),
                  again("Next week", 7 * DAY_MS),
                ]
          }
          onClose={opts.dialogs.close}
        />
      ));
      return;
    }
    if (r.kind === TimerKind.schedule) {
      opts.dialogs.show(() => (
        <ChoiceModal
          title={`Skip ${label(r)} on ${stamp(r.at)}?`}
          hint="It fires again at the time after."
          choices={[by("Yes, skip it", DAY_MS), { label: "No", run: () => {} }]}
          onClose={opts.dialogs.close}
        />
      ));
      return;
    }
    opts.dialogs.show(() => (
      <ChoiceModal
        title={`Snooze ${label(r)}`}
        hint={`Due ${stamp(r.at)}; pushed back from then.`}
        choices={
          r.kind === TimerKind.remind
            ? [
                by("A day", DAY_MS),
                by("3 days", 3 * DAY_MS),
                by("A week", 7 * DAY_MS),
              ]
            : [
                by("An hour", HOUR),
                by("3 hours", 3 * HOUR),
                by("A day", DAY_MS),
                by("A week", 7 * DAY_MS),
              ]
        }
        onClose={opts.dialogs.close}
      />
    ));
  };

  const cancel = (r: TimerListRow) => {
    if (r.stage === TimerStage.rang) {
      riker.desk.dismissRang(r.messageId!);
      showToast(`${taskRef(r.taskId)} stopped ringing`);
      return;
    }
    const remind = r.kind === TimerKind.remind;
    opts.dialogs.show(() => (
      <ChoiceModal
        title={
          remind
            ? `Bring ${taskRef(r.taskId)} back now?`
            : `Cancel ${label(r)}?`
        }
        hint={
          remind
            ? "Its reminder is cancelled and the task is open again."
            : "ctrl+z sets it again."
        }
        choices={[
          {
            label: remind ? "Yes, bring it back" : "Yes, cancel it",
            run: () =>
              attempt(() => {
                riker.desk.cancelTimer(r.timerId);
                return remind
                  ? `${taskRef(r.taskId)} is back`
                  : `${timerRef(r.timerId)} cancelled`;
              }),
          },
          { label: "No", run: () => {} },
        ]}
        onClose={opts.dialogs.close}
      />
    ));
  };

  const commands: Record<string, Handler> = {
    [Commands.TIMERS_EXPAND]: onRow((r) => cursor.toggle(r.key)),
    [Commands.TIMERS_GO]: onRow((r) => opts.actions.goToTask(r.taskId)),
    [Commands.TIMERS_EDIT]: onRow((r) =>
      r.stage === TimerStage.rang ? false : edit(r),
    ),
    [Commands.TIMERS_SNOOZE]: onRow(snooze),
    [Commands.TIMERS_CANCEL]: onRow(cancel),
    [Commands.TIMERS_FILTER]: () => {
      if (!opts.active()) {
        return false;
      }
      const i = TIMER_FILTERS.findIndex((f) => f.filter === filter());
      setFilter(TIMER_FILTERS[(i + 1) % TIMER_FILTERS.length].filter);
      cursor.reset();
    },
  };

  const ctx = (): Partial<HelpCtx> => {
    const r = row();
    if (!r) {
      return { item: null };
    }
    const rang = r.stage === TimerStage.rang;
    return {
      item: "timer",
      timerRang: rang,
      timerSnoozable: !(rang && r.kind === TimerKind.schedule),
    };
  };

  const counts = createMemo(() => {
    const out = new Map<TimerFilter, number>();
    for (const f of TIMER_FILTERS) {
      out.set(f.filter, all().filter((r) => inTimerFilter(r, f.filter)).length);
    }
    return out;
  });

  return {
    commands,
    ctx,
    move,
    subject: () => {
      const r = opts.active() ? row() : null;
      return r ? `${label(r)} ${what(r)}` : null;
    },
    View: (props: { width: number }) => (
      <TimersView
        rows={rows()}
        selected={row()?.key ?? null}
        openKey={cursor.openKey()}
        filter={filter()}
        counts={counts()}
        total={all().length}
        width={props.width}
        onRow={(key) =>
          cursor.press(
            rows().map((r) => r.key),
            key,
          )
        }
        onPill={(i) => {
          setFilter(TIMER_FILTERS[i].filter);
          cursor.reset();
        }}
      />
    ),
  };
}

function TimersView(props: {
  rows: TimerListRow[];
  selected: string | null;
  openKey: string | null;
  filter: TimerFilter;
  counts: Map<TimerFilter, number>;
  total: number;
  width: number;
  onRow: (key: string) => void;
  onPill: (index: number) => void;
}) {
  const key = useKeyFor();
  const theme = useTheme();
  const riker = useRiker();

  const entries = createMemo((): ListEntry<TimerListRow>[] =>
    props.rows.map((row) => ({ row })),
  );
  const taskWidth = () =>
    Math.max(24, Math.min(48, Math.floor(props.width * 0.3)));
  const whatWidth = () =>
    Math.max(16, props.width - 13 - 6 - 10 - taskWidth() - 12);
  const taskCol = (r: TimerListRow) =>
    `${taskRef(r.taskId)} ${riker.task(r.taskId)?.title ?? ""}`.trim();

  return (
    <box flexDirection="column" flexGrow={1} flexBasis={0} paddingLeft={1}>
      <box flexShrink={0} paddingBottom={1}>
        <FilterPills
          pills={TIMER_FILTERS.map((f) => ({
            word: f.word,
            count: props.counts.get(f.filter) ?? 0,
            on: f.filter === props.filter,
          }))}
          hint={`${key(Commands.TIMERS_FILTER)} next · ${key(Commands.TIMERS_EDIT)} change · ${key(Commands.TIMERS_SNOOZE)} snooze · ${key(Commands.TIMERS_CANCEL)} cancel`}
          onPill={props.onPill}
        />
      </box>
      <Show
        when={props.rows.length > 0}
        fallback={
          <text fg={theme.textMuted}>
            {props.total === 0
              ? "Nothing set. t,r puts a task away until a day; move followup and move schedule set the others."
              : "Nothing under this filter. The next one cycles back to all."}
          </text>
        }
      >
        <ExpandList
          id="timers"
          onPress={props.onRow}
          entries={entries()}
          rowKey={(r) => r.key}
          selected={props.selected}
          openKey={props.openKey}
          row={(r, sel) => {
            const fg = selColor(theme, sel);
            const rang = r.stage === TimerStage.rang;
            return (
              <>
                <text
                  fg={fg(rang ? theme.warning : theme.textMuted)}
                  width={13}
                  flexShrink={0}
                >
                  {rowWhen(r, riker.now())}
                </text>
                <text fg={fg(theme.textMuted)} width={6} flexShrink={0}>
                  {timerRef(r.timerId)}
                </text>
                <text fg={fg(theme.secondary)} width={10} flexShrink={0}>
                  {kindWord(r.kind)}
                </text>
                <text fg={fg(theme.text)} width={taskWidth()} flexShrink={0}>
                  {truncate(taskCol(r), taskWidth())}
                </text>
                <text fg={fg(theme.textMuted)} flexGrow={1}>
                  {truncate(what(r), whatWidth())}
                </text>
              </>
            );
          }}
          detail={(r) => <Detail row={r} width={props.width} />}
        />
      </Show>
    </box>
  );
}

// The open row: when, by whom, the rule, and the whole note.
function Detail(props: { row: TimerListRow; width: number }) {
  const theme = useTheme();
  const riker = useRiker();
  const r = () => props.row;
  const head = () =>
    [
      r().stage === TimerStage.rang
        ? `rang ${stamp(r().at)}`
        : `fires ${stamp(r().at)}`,
      r().rule ? describeRule(r().rule!) : null,
      `set by ${r().by}`,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingTop={1}
      paddingBottom={1}
      backgroundColor={theme.contentPane}
    >
      <text fg={theme.text}>
        {truncate(
          `${taskRef(r().taskId)} ${riker.task(r().taskId)?.title ?? ""}`,
          Math.max(20, props.width - 8),
        )}
      </text>
      <text fg={theme.textMuted}>{head()}</text>
      <Show when={r().note}>
        <text fg={theme.text} wrapMode="word">
          {r().note}
        </text>
      </Show>
    </box>
  );
}
