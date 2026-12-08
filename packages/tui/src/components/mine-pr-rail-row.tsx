// A row of the rail's PR lens (core/my-prs.ts): one of the owner's open
// PRs. Its title is the PR's; the task that has it is named where a task's
// ref goes, "no task" when none does; the sub line says its number, CI,
// review, what else stands in the way, and how long it has been open. Its
// bar is the worst of those, so a red one reads from across the room.

import { createMemo } from "solid-js";
import { ageLabel, sourceMark } from "@riker/core/rail";
import { lensWords, type LensTone } from "@riker/core/my-prs";
import { nerdFont } from "@riker/core/glyphs";
import { taskRef } from "@riker/core/rows";
import { useRiker } from "../context/riker";
import {
  blankView,
  RailRowShell,
  type RowProps,
  type RowView,
} from "./rail-row-shell";
import { toneColor } from "./ui";

const WORST: LensTone[] = ["error", "warning", "info", "success", "muted"];

export function MinePrRailRow(props: RowProps) {
  const riker = useRiker();
  const view = createMemo((): RowView => {
    const item = props.item;
    const theme = props.theme;
    const pr = item.type === "task" || item.type === "pr" ? item.mine : null;
    if (!pr) {
      return blankView(theme);
    }
    const words = lensWords(pr.status);
    const worst = WORST.find((t) => words.some((w) => w.tone === t)) ?? "muted";
    const color = toneColor(theme, worst);
    const now = riker.now();
    return {
      bar: color,
      bar2: theme.borderSubtle ?? theme.textMuted,
      mark: sourceMark("github", nerdFont(riker.desk.config())),
      markColor: color,
      title: pr.title,
      titleColor: theme.text,
      ref: pr.task ? taskRef(pr.task.id) : "no task",
      words: [
        { text: `#${pr.number}`, color: theme.textMuted },
        ...words.map((w) => ({
          text: w.text,
          color: toneColor(theme, w.tone),
        })),
      ],
      // The rail's clock ticks by the minute: a PR newer than it is now.
      sub: ageLabel([pr.createdAt, now.toISOString()].sort()[0], now),
    };
  });
  return <RailRowShell {...props} view={view()} indent={0} />;
}
