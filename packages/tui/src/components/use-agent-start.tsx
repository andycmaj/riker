// Start (or continue) a task's agent. The desk says what a coding start
// still needs (a repo, where it is checked out, a branch); each need is one
// dialog here, and the answer starts again. Nothing here decides the order.

import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { inTmux, type StartOptions } from "@riker/core/driver";
import { errorMessage } from "@riker/core/log";
import { describeProblem, type PathNeed } from "@riker/core/repos";
import { taskRef } from "@riker/core/rows";
import { type TaskRow } from "@riker/core/types";
import type { Dialogs } from "./actions";
import { ChoiceModal, PromptModal } from "./modals";
import { showAgent } from "./task-tabs";
import { useRepos } from "./use-repos";

// attach rides the dialogs' restarts with the rest of the options, and so
// does pickedRepo: the repo was chosen in these dialogs, so dismissing a
// later one forgets it and the next start asks again.
type Start = Partial<StartOptions> & { attach?: boolean; pickedRepo?: boolean };

export function useAgentStart(
  dialogs: Dialogs,
  attachViewer: (taskId: number) => Promise<boolean>,
) {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();
  const desk = riker.desk;
  const { pathChoices } = useRepos(dialogs);

  // A focused Canvas with a live terminal is attached, so a plain start
  // leaves the keys with the rail and only start+attach focuses the Canvas.
  // Start+attach also takes a tab off the agent: attached means the agent
  // shows, whichever tab the Canvas was on.
  function showTask(taskId: number, attach: boolean) {
    if (riker.mode() === ViewMode.chat) {
      riker.selectTask(taskId);
      if (attach) {
        showAgent(taskId);
      }
      setActivePane(attach ? "canvas" : "rail");
    }
  }

  // Where the owner is: the mode and the task the Canvas shows. A start
  // can take a while; if they moved on meanwhile, its answer must not pull
  // them back to the task (RIKER-0934).
  function here() {
    return `${riker.mode()}:${riker.selectedKey() ?? ""}`;
  }

  async function startAgent(taskId: number, opts: Start = {}) {
    const { attach = false, pickedRepo: _picked, ...start } = opts;
    const began = here();
    const task = riker.task(taskId);
    if (!task) {
      return;
    }
    const coding = inTmux(desk.store, task);
    if (coding && terminals.forTask(taskId)?.running) {
      return showTask(taskId, attach);
    }
    if (desk.isStarting(taskId)) {
      showToast(`${taskRef(taskId)} is already starting`);
      return;
    }
    if (coding) {
      showToast(`Starting ${taskRef(taskId)}...`);
    }
    const result = await riker.run(desk.startAgent(taskId, start));
    switch (result.type) {
      case "needs":
        switch (result.need.what) {
          case "repo":
            return askRepo(task, result.need.choices, opts);
          case "path":
            return askRepoPath(task, result.need, opts);
          case "branch":
            return askBranch(task, result.need, opts);
        }
      // falls through: every need returned above
      case "failed":
        showToast(`Could not start: ${result.error}`, 4000, "error");
        return;
      case "queued":
        showToast(`${taskRef(taskId)}: ${result.reason}`);
        return;
      case "starting":
        showToast(`${taskRef(taskId)} is already starting`);
        return;
      case "started":
        if (result.warning) {
          showToast(`${taskRef(taskId)}: ${result.warning}`, 6000, "error");
        }
        if (!coding) {
          showToast(`${taskRef(taskId)}: agent started`);
          return;
        }
        // Moved on while it started: stay put. Selecting the task later
        // attaches its viewer (useViewer's effect).
        if (here() !== began) {
          showToast(`${taskRef(taskId)}: agent started`);
          return;
        }
        // Shown first: a viewer of a task that is not shown is closed.
        showTask(taskId, attach);
        await attachViewer(taskId);
    }
  }

  // A coding task you made has no repo: pick one, then the usual questions
  // (where it is checked out, which branch) follow.
  function askRepo(task: TaskRow, choices: string[], opts: Start) {
    const use = (repo: string) => {
      try {
        desk.setTaskRepo(task.id, repo);
      } catch (err) {
        showToast(errorMessage(err), 4000, "error");
        return;
      }
      riker.spawn("startAgent", () =>
        startAgent(task.id, { ...opts, pickedRepo: true }),
      );
    };
    dialogs.show(() => (
      <ChoiceModal
        title={`Which repo is ${taskRef(task.id)} in?`}
        hint="It gets a worktree and a branch there."
        choices={[
          ...choices.map((repo) => ({ label: repo, run: () => use(repo) })),
          {
            label: "Another repo (owner/repo)...",
            run: () =>
              dialogs.show(() => (
                <PromptModal
                  title="Which repo?"
                  hint="As GitHub names it: owner/repo."
                  placeholder="andycmaj/aug"
                  onSubmit={use}
                  onClose={dialogs.close}
                />
              )),
          },
          {
            label: "No repo: a scratch folder",
            run: () =>
              riker.spawn("startAgent", () =>
                startAgent(task.id, { ...opts, noWorktree: true }),
              ),
          },
        ]}
        onClose={dialogs.close}
      />
    ));
  }

  // The repo's checkout will not do (none yet, gone, a worktree, another
  // repo's): say why and offer what was found on disk, a clone, a typed
  // path or scratch. Start asks again if what was picked still will not do.
  function askRepoPath(task: TaskRow, need: PathNeed, opts: Start) {
    const { repo, problem } = need;
    const cancel = () => forgetPickedRepo(task, opts);
    const choices = pathChoices(
      { ...need, mapped: false },
      () => riker.spawn("startAgent", () => startAgent(task.id, opts)),
      cancel,
    );
    choices.push({
      label: "No worktree: a scratch folder",
      run: () =>
        riker.spawn("startAgent", () =>
          startAgent(task.id, { ...opts, noWorktree: true }),
        ),
    });
    dialogs.show(() => (
      <ChoiceModal
        title={
          problem.kind === "unmapped"
            ? `Where is ${repo} checked out?`
            : `${repo}: ${describeProblem(repo, problem)}`
        }
        hint="Its worktrees are made from this checkout."
        choices={choices}
        wide
        onClose={dialogs.close}
        onCancel={cancel}
      />
    ));
  }

  function askBranch(
    task: TaskRow,
    { repo, suggested }: { repo: string; suggested: string },
    opts: Start,
  ) {
    dialogs.show(() => (
      <PromptModal
        title={`Branch for ${taskRef(task.id)} in ${repo}`}
        hint="A new branch gets a worktree of its own. An existing branch or pr:N works too."
        initial={suggested}
        onSubmit={(branch) =>
          riker.spawn("startAgent", () =>
            startAgent(task.id, {
              ...opts,
              branch: branch.trim() || suggested,
            }),
          )
        }
        onClose={dialogs.close}
        onCancel={() => forgetPickedRepo(task, opts)}
      />
    ));
  }

  function forgetPickedRepo(task: TaskRow, opts: Start) {
    if (opts.pickedRepo) {
      desk.clearTaskRepo(task.id);
    }
  }

  return { startAgent };
}
