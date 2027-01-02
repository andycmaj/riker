# Projects, plans and write-ups

Project docs and plans, the project manager, session write-ups and the brain
docs. `core/x.ts` means `packages/core/src/x.ts`.

- **A project carries docs and a plan** (its `refs` edges; `core/plan.ts`
  below). `lookup.projectContext` puts the docs and the plan's opening,
  outline and the task's own section in every brief of a task in the
  project, so a task's own brief need not repeat them;
  `core/project-doc.ts` is the one file the owner edits its name, repos and
  docs in. What a project is for is its plan's opening. `projects.brief` is
  from before plans: a plan's write takes it into the opening and clears it
  (`withBrief`; the engine does so at start for every plan-driven project),
  and a bucket's stays readable (its tasks, the project doc, `project
  <name>`) until the owner deletes it in the project doc. Nothing writes a
  new one. `project_goals` and `tasks.goal_id` are no longer read or
  written.
- **A project's plan is `core/plan.ts`** (docs/plans-design.md): one
  Markdown file beside its journal; a project with one not empty is
  plan-driven, else a bucket. Steps are read only in its Steps section
  (between `<!-- riker:steps -->` markers): a checklist line there is a
  step and its links are its work, never a `RIKER-` ref. At start the
  engine fences a plan with checklist lines and no markers
  (`fenceSteps`, `desk.fencePlans`) and wakes its manager to link each
  task with `step`; `p,E` seeds a first plan with empty markers. A made step's
  title links its brief, `steps/N.md` (task N; `task:N` reads the same),
  which is that task's brief (`taskBrief`, no history) and is expanded
  under its step for every reader (`expandSteps`); an unmade step keeps an
  indented body, which `new --step` moves into the file and `step` links.
  A brief rewritten by anyone but the task's agent reaches a running agent
  as a note and a typed line; its own agent's rewrite wakes the manager.
  The `plan` move replaces only the Steps section (`writeSteps`; `--whole`
  the file). A step's state is read from its work, never written back. Each write names
  the `plan_versions` row it was drafted from (`plan` move,
  `desk.writePlan`), and one drafted from an older version becomes a task
  for the owner to reconcile. Every version (an edit outside Riker, read
  as one by `currentPlan`, too) goes through `addVersion`, which sets the
  project's `plans` edges; `plan_revert` puts one back as a new version
  (`reverts`), never ctrl+z; the journal tick writes a line per version
  (`planLine`, on its own cursor). The manager reads it whole, a task its own
  section and the outline, Home the counts and top sections. The owner
  sees it on the project's Canvas, a Plan tab beside the manager's chat
  (`components/plan-tab.tsx`, `p,p`; a bucket has no tabs): each step a
  row with the rail's chip for its work (`planLines`), Enter selects its
  task, `p,E` edits it. The Canvas's project header, over both tabs, draws
  the bar of steps done (`PlanProgress`, from `riker.plan`). A step marked `<!-- riker:hold -->` waits for the
  owner; a manager's write that drops a hold is refused.
- **A plan can start its next step by itself** (`core/auto-start.ts`):
  the owner's `projects.auto_start` (`auto` move, `p,a`, the project
  doc's `Auto-start:` line; `store.setAutoStart` writes it with a
  `project_events` row). `readyStep` says why each step is not ready;
  the engine's `autoStartTick` starts the first ready one as `auto` after
  the manager's wake turn, a plan task's session end, or the switch
  turning on: one per check, never queued past `maxActiveAgents` or the
  spend cap, a failed start skipped until the owner starts it. A manager
  on a wake turn (asker `manager RIKER-N woken`) may never `start`.
- **A project can be mirrored to a tracker outside Riker** (`core/sync.ts`),
  one way, only once the owner binds it. A plugin brings the tracker as a
  `SyncTarget` in `PluginContributions.syncTargets` (`core/sync-target.ts`, which
  imports nothing). Binding is a proposal the owner approves: `sync_setup`
  (`p,s`, or `p,c` to edit a binding; `desk.setupSync`) starts an interview in a System task's window
  (`core/sync-setup.ts`, its brief picked in `codingLaunch`), whose agent
  reads the target with `sync_describe` and hands in JSON with
  `sync_propose`. Core and the target check it, it waits on that task, and
  the owner's `y` (`acceptDocs`) binds it into `sync_bindings`; `x`
  rejects it. The approval is a standing one for what the project syncs.
  The binding's `taskStates` and `projectStates` map every Riker state to
  a target state, to a list a haiku call picks from (kept on the item
  until the state moves), or to `ignored`. A task's state is `phaseOf`, or
  `started` for an open or blocked coding task whose agent ever ran
  (`store.startedTaskIds`), never its agent state now. A project's `done` is only the owner's
  `project_done` (`p,d`, `project_reopen` `p,o`; `projects.done_at`). The engine's 15-second
  `engine.sync` tick (`Job.sync`, off the fixture day) writes the project
  first, then its tasks in scope (`tasksInScope`), sending only fields
  whose hash in `sync_items` changed. A failed write backs off on its
  item, a `SyncPaused` holds the whole target, and `writesPerTick` caps a
  pass. An item keeps the place it was written to (`SyncTarget.place`, a
  repo); under a binding to another place it is written anew there, and
  the old one is left. The one target is GitHub
  ([github-and-slack.md](github-and-slack.md)). The plan goes out rendered (`renderPlan`): each step's brief under
  it, `task:N` and `steps/N.md` links turned into item URLs. The status
  shows on the project's detail and header (`syncStatus` read) and in
  `riker-tools sync`. Every sync move but `sync_describe` is refused to a
  manager, and the ones that change it wait for a yes from Slack.
- **A project's manager is `core/manager.ts`**: a `kind: manager` task
  (`store.managerOf`, one per project), made by the owner's first line on
  the project's row (`desk.sayToProject`) or promoted from a task in it
  (`manager` move, `desk.promoteManager`; `overseerCandidates` names the
  ones that read as an overview). Like Home it is a conversation, not
  work: `store.ts`'s `WORK` filter keeps it out of every list, its kind out
  of `task_events`, and `runMove` refuses moves on it but `tell` and
  `stop`. Its turn is the pool's, Assistant-shaped (`managerCall`, on `brain.projectManagerModel`, else `assistantModel`): the
  project whole each turn (`projectPicture`, the changed lines on a
  resumed session), asking as `manager RIKER-0000`, which `runMove` scopes
  to its project's tasks and the ones it made (`managerRefuses`,
  `MANAGER_DENIED`). It writes `projects.standing` (`project_standing`),
  which the project's detail, Canvas and journal status show. A task its
  plan links (`stepFor`) done, dropped, merged, blocked or unblocked wakes
  it by `riker` (`engine.wakeOnEvents`, `wakeLines`) as soon as the
  250ms watch sees `task_events` move: events in one look are one turn;
  a manager mid-turn or waiting for a slot gets no second, its events
  held in kv until that turn ends and the reason saying how long; and
  one the manager made itself (its asker in the event's detail) wakes
  nothing. A task's agent asks it for a plan change with
  `request_plan_changes` (`desk.requestPlanChange`): a queued wake naming
  the task, its step and its words, which the manager may accept, adjust
  or decline; the move never writes the plan. A done task whose agent never called done waits, up to
  `WRITE_UP_WAIT_MS`, for the watcher's say on the session its close
  ended (`noteWatched` in `core/digests.ts`: a digest, or why none), so
  the wake carries the write-up or says why there is none; a session
  still running is never waited on. The rail's
  project row wears its mark (`managerMark`, from the task's state and
  `updated_at`, never sessions, which every step bumps).
- **A finished session is written up once** (`core/digests.ts`,
  docs/session-digests-design.md): a `digests` row from `riker-tools done`'s
  flags, or from the haiku watcher (`core/digest-watcher.ts`) for a coding
  session that ended without `done` but changed something (and for a
  plan's step whatever the switches say: the journal tick runs while any
  project has an open manager). Each Stop counts commits since the last
  write-up (`sessions.unwritten_commits`); an idle agent with some says
  "finished? no done yet" on the rail. Two readers,
  both off by default: the project journal (`core/journal.ts`, a file
  under `RIKER_HOME/projects/<slug>/`; the engine is its only writer, from
  `task_events`, and writes only between its markers) and the task's story
  (`core/story.ts`, versioned rows beside the brief, owner pins). Config
  holds the defaults; `projects.journal|story` and `tasks.story` override
  them (`move story|journal`). Digests are redacted and never logged.
- **The brain docs are `core/docs.ts`** (files under `~/.riker/docs`, budgets,
  the trash, LEARNED.md's header and sections), kept at start by
  `core/doc-sync.ts` (the SOUL rename, notify-only shipped updates by one
  hash per doc in `kv`, the onboarding offer). Every Riker edit to a doc the
  owner has not asked for is a proposal on a `kind: system` task
  (`core/proposals.ts`, `doc_proposals`): the Advisor's daily
  `core/doc-pass.ts`, the onboarding interview (`core/onboard.ts`, the
  `propose_doc` move) and shipped versions. A proposal is a whole text
  drafted against `base`; review and accept lay only its own changes over
  the doc as it is now (`rebased`, git merge-file), so lines written since
  are kept, and one whose lines changed since stays open. A shipped version
  replaces yours. No history. The pass also reads Knowledge (`core/knowledge.ts`,
  with facts it checks: an entry's task gone, files it cites gone from the
  repo) and may propose merging and retiring entries, on a System task of
  their own (`doc: Knowledge`); accept retires the old rows (`hub.retired_at`,
  `superseded_by`), which `listKnowledge` then leaves out.
  The interview is interactive claude in its System task's own window
  (`inTmux` in `core/driver.ts`), shown in that task's Canvas; it writes
  drafts to `drafts/docs` and hands them in with `propose_doc --file`.
