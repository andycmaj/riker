// A row under Wins: today's focus, kept short. It leaves out the project
// (and where the task came from), which took the sub line's room, so the
// line is its age and its lane's word. A Code Review Win is titled as its
// Code Review row is, with no task ref.

import { createMemo } from "solid-js";
import { reviewTitle } from "@riker/core/rail";
import { taskRef } from "@riker/core/rows";
import {
  blankView,
  RailRowShell,
  useTaskStanding,
  type RowProps,
  type RowView,
} from "./rail-row-shell";

export function WinRailRow(props: RowProps) {
  const standing = useTaskStanding();
  const view = createMemo((): RowView => {
    const item = props.item;
    if (item.type !== "task") {
      return blankView(props.theme);
    }
    const { view, age, word, busy } = standing(item, props.theme);
    return {
      ...view,
      title: item.review
        ? reviewTitle(item.task.title, item.reviewPr)
        : item.task.title,
      sub: busy ? word : `${age} · ${word}`,
      ref: item.review ? undefined : taskRef(item.task.id),
    };
  });
  return <RailRowShell {...props} view={view()} indent={0} />;
}
