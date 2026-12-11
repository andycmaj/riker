// A Code Review task's row: one node for the task and the PR it reviews.
// The title is the PR's ref and subject ("ledger#12345: subject"), with no
// "Review ..." wording and no task ref; the PR's chip (open, checks, review
// required) leads the sub line, where a task's PR would otherwise have a
// child row of its own.

import { createMemo } from "solid-js";
import { prChip } from "@riker/core/pr";
import { reviewTitle } from "@riker/core/rail";
import { useRiker } from "../context/riker";
import {
  blankView,
  NEST,
  RailRowShell,
  useTaskStanding,
  type RowProps,
  type RowView,
} from "./rail-row-shell";
import { CHANNEL_WORD, projectChip, toneColor } from "./ui";

export function ReviewRailRow(props: RowProps) {
  const riker = useRiker();
  const standing = useTaskStanding();
  const view = createMemo((): RowView => {
    const item = props.item;
    const theme = props.theme;
    if (item.type !== "task") {
      return blankView(theme);
    }
    const { view, age, word, busy } = standing(item, theme);
    const pr = item.reviewPr;
    const chip = pr?.status ? prChip(pr.status) : null;
    const project = projectChip(
      item.task.project_id ? riker.projectOf(item.task.project_id) : null,
    );
    return {
      ...view,
      // Its lane's word is on the sub line, after the chip.
      detail: undefined,
      title: reviewTitle(item.task.title, pr),
      sub: busy
        ? word
        : [
            pr && !chip ? "not read yet" : "",
            age,
            (!props.nested && project) || CHANNEL_WORD[item.task.channel],
            word,
          ]
            .filter(Boolean)
            .join(" · "),
      // Its number is in the title already.
      chip: chip && {
        text: chip.text.replace(/^#\d+ /, ""),
        color: toneColor(theme, chip.tone),
      },
    };
  });
  return (
    <RailRowShell {...props} view={view()} indent={props.nested ? NEST : 0} />
  );
}
