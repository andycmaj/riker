// A review on one of the task's PRs, on the Canvas while its row is the
// selected one (core/reviews.ts): who, the verdict and when, its body, its
// inline threads (each one's first comment, resolved or not), and whether
// it is handled and by what.

import { For, Show, type Accessor } from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useTheme } from "@andycmaj/opentui-app";
import { useRiker } from "../context/riker";
import { ageLabel } from "@riker/core/rail";
import {
  REVIEW_MARK,
  ReviewState,
  reviewWord,
  type ReviewThread,
} from "@riker/core/reviews";
import { taskRef } from "@riker/core/rows";
import type { ReviewRow } from "@riker/core/store";
import { SendBy } from "@riker/core/types";

const UNHANDLED: Record<ReviewState, string> = {
  [ReviewState.approved]: "waits until its threads are resolved",
  [ReviewState.changes]:
    "waits until its threads are resolved, or a commit lands after it",
  [ReviewState.commented]:
    "waits until its threads are resolved, or a commit lands after it",
  [ReviewState.dismissed]: "",
};

// The review the Canvas shows: the selected row's, when that row is one.
export function selectedReview(
  riker: Pick<ReturnType<typeof useRiker>, "selectedRowKey" | "shownItems">,
): string | null {
  const key = riker.selectedRowKey();
  const row = key ? riker.shownItems().find((i) => i.key === key) : null;
  return row?.type === "task" && row.prReview ? row.prReview.key : null;
}

export function ReviewView(props: {
  reviewKey: string;
  scrollRef: (r: ScrollBoxRenderable) => void;
}) {
  const riker = useRiker();
  const theme = useTheme();
  const review = () => riker.reviewNode(props.reviewKey);
  const sent = () => {
    const s = riker.reviewSend(props.reviewKey);
    return s?.task_id
      ? `sent to ${taskRef(s.task_id)}'s agent ${ageLabel(s.at, riker.now())} ago${s.by === SendBy.auto ? ", by itself" : ""}${s.read_at ? ", read" : ""}`
      : null;
  };
  const tone = (state: ReviewState) =>
    state === ReviewState.changes
      ? theme.error
      : state === ReviewState.approved
        ? theme.success
        : state === ReviewState.commented
          ? theme.warning
          : theme.textMuted;

  return (
    <Show
      when={review()}
      fallback={
        <text fg={theme.textMuted} paddingLeft={2}>
          This review is gone.
        </text>
      }
    >
      {(r: Accessor<ReviewRow>) => (
        <scrollbox
          ref={(s: ScrollBoxRenderable) => props.scrollRef(s)}
          flexGrow={1}
          flexBasis={0}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
        >
          <box flexDirection="row" gap={1}>
            <text fg={tone(r().state)}>{REVIEW_MARK[r().state]}</text>
            <text attributes={1}>
              {`@${r().meta.author} ${reviewWord(r().state)}`}
            </text>
            <text fg={theme.textMuted}>
              {`${ageLabel([r().meta.submittedAt, riker.now().toISOString()].sort()[0], riker.now())} ago${r().meta.bot ? " · bot" : ""}`}
            </text>
          </box>
          <text fg={r().meta.handled ? theme.success : theme.warning}>
            {r().meta.handled
              ? `handled: ${r().meta.why}`
              : `on you: ${UNHANDLED[r().state]}`}
          </text>
          <Show when={sent()}>
            <text fg={theme.textMuted}>{sent()}</text>
          </Show>
          <Show when={r().meta.body.trim()}>
            <text wrapMode="word" marginTop={1}>
              {r().meta.body.trim()}
            </text>
          </Show>
          <Show when={r().meta.threads.length > 0}>
            <text fg={theme.accent} attributes={1} marginTop={1}>
              {`Threads (${r().meta.threads.filter((t) => !t.resolved).length} open of ${r().meta.threads.length})`}
            </text>
            <For each={r().meta.threads}>
              {(t: ReviewThread) => (
                <box flexDirection="column" marginTop={1}>
                  <box flexDirection="row" gap={1}>
                    <text fg={t.resolved ? theme.success : theme.warning}>
                      {t.resolved ? "✓" : "○"}
                    </text>
                    <text fg={theme.textMuted}>
                      {t.path
                        ? `${t.path}${t.line ? `:${t.line}` : ""}`
                        : "on the PR"}
                    </text>
                  </box>
                  <text
                    wrapMode="word"
                    paddingLeft={2}
                    fg={t.resolved ? theme.textMuted : theme.text}
                  >
                    {t.body.trim()}
                  </text>
                </box>
              )}
            </For>
          </Show>
          <Show when={r().meta.comments > r().meta.threads.length}>
            <text fg={theme.textMuted} marginTop={1}>
              {`${r().meta.comments - r().meta.threads.length} more comments answer other threads`}
            </text>
          </Show>
        </scrollbox>
      )}
    </Show>
  );
}
