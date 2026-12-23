# Task actions and code review

Skills that Riker runs on one task, and the guided code review flow. `core/x.ts`
means `packages/core/src/x.ts`.

- **Task actions are skills Riker runs on one task** (`core/task-actions.ts`,
  `docs/task-actions-design.md`). Built-ins (`summarize`) are registered
  there and their skills ship in Riker's own plugin (`packages/core/plugin`,
  written under `RIKER_HOME/plugin`); config `actions` changes, turns off or
  adds one. `desk.runAction` runs it headless or on a fork of the agent's
  session (`core/run-action.ts`), and its answer is a `TurnRole.action` turn,
  never the agent's; where a live agent hides the chat (`chatHidden`), it
  opens over the Canvas and `.` reads it again (`ActionAnswerModal`); `pane` (the quiz) runs interactive claude in a split
  of the agent's window. `guide` saves its answer into Plannotator
  (`@riker/code-review-plannotator`; Riker's words for its turn are
  `core/guide-turn.ts`). Before its batches the guide reads the tickets
  the change names (`core/tickets.ts`: PR description links, the branch
  name, the task's Subjects) in one headless call with gh's reads and the
  general role's connector reads, and adds them to every batch's prompt;
  a ticket nothing grants is named as not read, and no read stops it.
  `.` opens the picker; the palette lists each one;
  `actions.<name>.key` binds one at start, in the footer on the rows it
  applies to. What is offered (`actionsFor`, `whyNotOffered`) counts a
  worktree the task's repo can make; what runs (`whyNot`, and every
  trigger) needs it on disk. `desk.prepareAction` makes it in between, on
  the task's branch with no agent (`projects.ensureCheckout`), so a review
  triage files offers its guide on arrival and never runs it by itself.
  A worktree stays where it was made (wt makes it from the refs on disk
  and fetches nothing), so before the guide reads one, before its review
  opens again, and before an agent starts on a PR asked of the owner
  (`readyReview`), `core/pr-head.ts` fetches the PR's head and base and
  fast-forwards a clean worktree on its branch; anything it cannot move is
  reviewed as is, said to be possibly out of date, and a start whose
  worktree still shows no change says so. The findings
  keep the commit they were written against, and a review reopened after
  the PR moved past it leaves them out.
  Triage marks that PR as one to review (`reviewedPr`, `core/pr.ts`): its
  guide's review opens in Plannotator's PR mode, whose Post to GitHub
  sends the owner's review and closes the task (but Request Changes,
  below), and nothing goes to the agent. On the owner's own work, notes go to the agent, resuming one
  whose session ended; a bare Approve sends nothing. Plannotator runs with
  `--json` so `desk.finishReview` reads how it ended (`reviewExit`).
  Start on that task runs its agent instead, which does the review itself
  (`riker:code-review`, from `ensureReviewPlugin`, loaded with
  `--plugin-dir`): its own guide (`plannotator guide import --pr`), the
  review on the PR with its findings posted through Plannotator's live
  annotation API, and what Plannotator printed handed back by the
  `review_closed` move, where only a Post to GitHub closes the task. A
  Post as Request Changes, from either, keeps the task and its agent open,
  waiting on the PR's author (`core/review-wait.ts`): their reply or a
  re-request reaches it as any message on the PR does, and a push (the
  PR read's `head_oid` moving) wakes the agent to continue the review.
  Riker's guide never runs for it.
