// A System task's proposals in revdiff, on the Canvas: your doc against the
// proposed one. Notes left in revdiff go back to be redrafted when it quits.
// Without revdiff, the diff in a pager.

import { existsSync, readFileSync } from "node:fs";
import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { writeReview } from "@riker/core/proposals";
import { taskRef } from "@riker/core/rows";
import { Kind, type TaskRow } from "@riker/core/types";
import { Commands } from "../commands";
import { useKeyFor } from "./ui";

export const docReviewId = (taskId: number) => `review-${taskId}`;

// What revdiff shows over the diff, with the keys as bound now.
export function reviewDescription(
  title: string,
  stale: string[],
  key: (cmd: string) => string,
): string {
  const accept = key(Commands.DOC_ACCEPT);
  const reject = key(Commands.DOC_REJECT);
  return stale.length
    ? `${title}. ${stale.join(", ")} changed since where the proposal edits it, so this is the proposal against the text it was drafted on; ${accept} keeps it waiting, ${reject} rejects.`
    : `${title}. Left: your doc. Right: the proposal. Notes you leave are sent back to redraft it; ${accept} accepts, ${reject} rejects.`;
}

export function useDocReview() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();
  const key = useKeyFor();

  function argv(diff: string, out: string, title: string): string[] {
    const revdiff = Bun.which("revdiff");
    if (revdiff) {
      return [
        "sh",
        "-c",
        `exec "$0" --stdin --stdin-name=proposal.diff --wrap --description="$3" -o "$2" < "$1"`,
        revdiff,
        diff,
        out,
        title,
      ];
    }
    return ["sh", "-c", `exec "\${PAGER:-less}" "$0"`, diff];
  }

  function reviewDocs(task: TaskRow): false | void {
    if (task.kind !== Kind.system) {
      return false;
    }
    const files = writeReview(riker.store, task.id);
    if (!files) {
      showToast(
        `nothing to review here: ${key(Commands.DOC_ACCEPT)} accepts, ${key(Commands.DOC_REJECT)} rejects`,
        3000,
      );
      return;
    }
    if (files.empty) {
      showToast("the proposal is the same as your doc", 3000);
      return;
    }
    const id = docReviewId(task.id);
    terminals.close(id);
    riker.setMode(ViewMode.chat);
    riker.selectTask(task.id);
    terminals.open({
      id,
      title: `${taskRef(task.id)} ${task.title}`,
      kind: "review",
      taskId: task.id,
      argv: argv(
        files.diff,
        files.out,
        reviewDescription(task.title, files.stale, key),
      ),
      cwd: files.dir,
      onExit: () => {
        const state = terminals.get(id);
        if (!state || state.running) {
          return;
        }
        terminals.close(id);
        if (riker.selectedKey() === `t${task.id}`) {
          setActivePane("canvas");
        }
        const notes = existsSync(files.out)
          ? readFileSync(files.out, "utf8").trim()
          : "";
        if (!notes) {
          return;
        }
        showToast("redrafting from your notes…", 3000);
        riker.spawn("redraftDocs", () =>
          riker.run(riker.desk.redraftDocs(task.id, notes)).then((line) => {
            showToast(line, 4000);
          }),
        );
      },
    });
    setTimeout(() => setActivePane("canvas"), 0);
  }

  return { reviewDocs };
}
