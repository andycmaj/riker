# Subjects, people and PRs

How Riker records things outside itself (PRs, threads, pages, people) and how a
task's PRs and reviews reach the rail. `core/x.ts` means
`packages/core/src/x.ts`.

- **Things outside Riker are Subjects** (docs/subjects-design.md): one
  key each from `core/subjects.ts` `subjectKey()` (a thread key is its
  own key; every spelling of a PR, Slack thread or Notion page folds into
  one). The `edges` table ties a task or project to them: `came_from`,
  `follows`, `works_on`, `reviews` (these four route a thread's
  messages), `self_reviews` (a Code Review of the owner's own PR: routes
  and holds nothing), `refs` (a link), `plans` (a project to every task
  node and Subject its plan links, `store.setPlanEdges` with each
  version); `mentions` goes Subject to Subject, what a
  message's text links, written by `store.insertMessage` with the messages
  that said it, and neither routes nor holds; so does `submitted_for`,
  a review on the owner's PR to that PR. Everything reads the edges:
  a link is a `refs` edge (`store.linksForTask`/`linksForProject`, one per
  Subject, at its address), a message matches a task by
  `messages.subject_key`. Every write goes through `store.addEdge()`/
  `removeEdge()`/`unlinkSubject()` (a task) or `addProjectEdge()`/
  `removeProjectEdge()`; a task's own `thread_key` and `url` columns write
  their `came_from`/`works_on` edge with the row. `addEdge()` is how a
  task takes a PR: `works_on`
  and `reviews` hold it for one open task, and another is refused with
  the holder; `move link --as` reaches it. Two triggers in `core/db.ts`
  refuse a second open holder from any writer (docs/pr-hold-design.md):
  a task whose own `url` is a held PR, or that comes back open beside a
  new holder, links it instead, and a caller that decided before an
  `await` uses `takeOver(..., sawHolder)`. Briefs carry a
  task's Subjects as one section (`lookup.subjectsBlock`), and
  `riker-tools subjects`/`related` (`store.related`, two edges either way)
  read the graph.
- **People are `core/people.ts`** (docs/subjects-design.md, stage 4a): an
  account (`github:@login`, `slack:@U…`, a team `github:@org/slug`) is an
  identity Subject, written with `authored_by`/`review_requested`/
  `reviewed_by`/`member_of` edges by `core/identities.ts` at ingest and
  from each PR read. A person (`people`, `person:<id>`, the owner's row
  `me`) holds identities through `identity_of`, which only fixed rules
  (the gh login, the Slack self id, one email on both) and the owner's `y`
  on a "Same person?" System task write: never a model, a move verb, an
  agent or the Assistant. Triage asks the graph whether a review is the
  owner's (`askedMe`, `watchedTeams`). `related` walks no people edge.
- **A task's PRs are `core/pr.ts`**: the ones it works on (several, across
  repos), else the one it reviews, came from or links. The engine reads
  every PR an open task holds (checks, reviews, merge queue) into
  `pr_status` by its Subject key on the GitHub clock, 25 PRs to one
  GraphQL query; a task is merged once every work PR not closed is. On
  the rail each PR is a child row under its task's, one step in, one
  line: `repo#N (chip)` (copies keyed `t<id>/<PR key>`), so the task's
  row keeps its width for its title; no blank line parts a task's
  row from its children. A Slack thread the task `follows` is a
  child row the same way (`core/followed.ts`). Each child row leads with
  its source's devicon (`SOURCE_MARK`, a plain mark without a Nerd Font).
  A child is `fresh` when it changed since the owner last looked at the
  task (`changedSince`: `tasks.seen_at`, set by `markTaskSeen` once a
  task's Canvas has been open `SEEN_AFTER_MS`, and again on leaving it;
  `pr_status.changed_at`, set when a read says something new; a Slack
  reply not the owner's after it): its mark in the warning color, and
  "(new reply)" on a thread. Nested means it can change under the owner: `came_from`, `refs` and
  Notion pages stay in the task's detail. Past `MAX_NESTED` children only
  the fresh ones show, then one `t<id>/+` row counts the rest. A Code Review task (`reviews` in
  `buildRail`) with one PR wears it on its own row instead (`reviewPr`,
  no child row), drawn by `components/review-rail-row.tsx`: titled
  `repo#N: subject` (`reviewTitle`, at render time; the stored title is
  kept), the PR's chip first on the sub line, no task ref. Once a PR it
  reviews merges, the merge sweep (`core/review-merge.ts`, before
  `checkMerges`) closes the task as done by `riker` when nothing else it
  holds is open, else drops that `reviews` edge; a PR closed unmerged is
  left alone, and the PRs it settled are kept in kv so the owner's
  `reopen` or relink stays. A Code Review whose PR merged or closed has
  no row in Code Reviews (`buildRail`), open or done; Wins still lists
  it, and the Board and go-to reach it as a task. Rows under
  Wins are `components/win-rail-row.tsx`: no project or channel on the
  sub line. A task row's sub line is its ref, age and source
  (`taskSub`): the lane is its bar and mark, never a word there. The line
  under the title, above the sub line, is what the mark cannot say
  (blocked by, the guide's stage), else the task's next step, else the
  lane's stock words ("ready: yours to close"), only when there is one
  (`useTaskWord`, counted by `rowsOf`). Next steps are
  `core/next-step.ts`: the last write-up's first Next item, a newer note's
  "Next: ...", then the agent's last turn, all in one read the rows share
  (`riker.nextSteps`). Where none says, `NextStepAsker` asks
  `digests.watcherModel` once per new write-up, note or turn and keeps the
  answer on the task (`tasks.next_step`, `next_step_from`). A coding
  task's Canvas header shows the same line (`TaskHeader`). Every row draws through `components/rail-row-shell.tsx`. The Canvas's header shows them (marked
  stale when the last read failed). `P` opens ghdash in the Canvas
  (`components/use-pr-dash.tsx`) on the PR row under the cursor, else
  the task's one PR, else asks which.
- **The rail's PR lens is `core/my-prs.ts`**: `f,p` swaps the rail for
  the owner's open PRs, a heading per repo, oldest first. `@riker/github`
  `my-prs.ts` lists them with one GraphQL search a poll (`is:pr is:open
  author:@me`), writes each read to `pr_status` and the list whole to
  kv, and links a PR no open task has to the open task on its head
  branch (`store.openTaskForBranch`), so one an agent never linked is
  still its task's within a poll. A PR an open task has (`store.openTaskWith`) is a copy of that
  task's row (`t<id>@mine/<PR key>`, `pr` set, so its keys and Canvas are
  the task's); any other is a `pr` row (`m/<PR key>`). Enter goes back to
  the tasks on the task's PR row, or offers a coding task on the PR
  (`desk.taskForPr`); `o,p` shows it in ghdash on the Canvas either way
  (a PR no task has gets its own, `lensDashId`). Under its repos, and
  under Code Reviews in `f,r`, `withPrTasks` lists every other task on
  the rail that works on or reviews a PR (`RailPrs.onPr`) as Tasks on
  PRs: its own row and nested rows, once; `f,r` only while one of those
  PRs is not merged or closed (`RailPrs.livePr`). Another lens is one more
  `RailLens`: `f,r` is Code Reviews (`lensSections`), which the tasks
  lens leaves out, its filter bar counting them; going to a task the
  lens leaves out switches lens.
  `t,c` on a PR row (nested under a task, or a PR lens row) makes a Code
  Review task for that PR (`core/review-from-pr.ts`, the `review` move):
  one per PR, made from the task, which stays. Someone else's PR is held
  by the review (a task that worked on it keeps a link); the owner's own
  is read through `self_reviews`, which holds nothing, so the task that
  works on it keeps it, and the review's agent reviews on the worktree
  and its notes go to that task (`selfReviewTarget`), closing the review.
- **Reviews on the owner's PRs are `core/reviews.ts`** (docs/subjects-
  design.md, Code review nodes): each review submitted on a PR an open
  task works on, after Riker first read it, is a `review` Subject
  `submitted_for` the PR, written by the PR read (`store.setPrReviews`),
  but the owner's own and CI bots' (`github.reviewBotsIgnore`). One not
  handled (its threads resolved; else an approval, or a commit after it)
  on an open PR GitHub does not call ready (`pr_status.merge_state`) puts
  the task in phase and lane feedback (`prsByTask().feedback`), and is a
  one-line row under its PR's (`prReview`, `childDepth` 2); Enter shows
  it on the Canvas (`components/review-view.tsx`). Its agent reads them
  in the brief and `riker-tools feedback`.
- **Sending one to the task's agent is `core/review-forward.ts`**: `a,f`
  on a review (its row or the Canvas) and `a,f` on an Inbox comment
  (`desk.sendFeedback`), or by itself after each PR read
  (`incomingFeedback`, called by `engine.checkMerges`) when config
  `forwardReviews.enabled` or the project's `forward_reviews` (`p,f`, the
  `forward_reviews` move) is on. Both resume a stopped agent. The PR read
  also keeps comments and thread replies (`pr_comments`), but the owner's
  and the PR author's own, which an agent may have posted.
  `review_sends` holds one row per review or comment, sent or skipped, so
  none goes twice and turning the switch on sends only what comes after.
  By itself, only text from someone with a role in the repo, or a bot,
  goes, and only a review with something left to address.
  The agent's window gets one line in Riker's words: typing flattens
  newlines, and others' text must never read as the owner's. The text
  waits in `review_sends` for `riker-tools feedback`, every line quoted.
