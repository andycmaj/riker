# Plans: a project steered by one document

Status: phase 1 built (core/plan.ts), with the Plan tab and the journal
line per version. Of phase 2, the wakes, `plans` edges and `plan_revert`
are built; the mtime watch is not (a file edited outside Riker becomes a
version when it is next read). Phase 3 is built but the Docs tab
listing plans; the goal tables and `projects.brief` stay until a
migration drops them. Phase 4 is a plan. Phase 5 is built; a mirror's
expanded plan is `mirrorPlan`, for phase 4 to write out.
Plans that progress themselves (the last section) are a design.

## Problem

A project's manager works from its brief, goals and standing. A project
doc is a link with a title: Riker never reads it, so a plan written in a
doc steers nothing. Tasks point at goals, which are one-line titles, and
nothing says which part of the plan a task carries out or whether the
plan still matches the work.

## Decisions

From the owner's answers:

1. **Two kinds of project.** A plan-driven project has one living plan,
   and what it is for is the plan's opening. A bucket (misc, support,
   triage, bugs) has no plan: it holds tasks, and a brief never said much
   about one anyway. Projects lose their brief. A project is plan-driven
   exactly when its plan file is there and not empty; no column says so.
2. **One living plan per plan-driven project.** Its canonical copy is a
   Riker file, `RIKER_HOME/projects/<slug>/plan.md`, beside the journal. A
   project may later bind its plan to a repo file or an external doc
   (Notion, Claude Docs); that copy is a mirror Riker writes out. The
   manager only ever edits the local file.
3. **The plan replaces goals.** No migration: a plan starts empty, and
   goals stay read-only where they show until they are removed.
4. **The manager edits the plan freely.** Every write is versioned, so a
   rewrite can be read as a diff and put back.
5. **Refs are links, not Riker refs.** A step names its work with a
   Markdown link: `[work](task:412)` for a Riker task (the spelling edges
   already use, `taskNode`), or a URL that already lives outside Riker (a
   PR, an issue, a Notion page). The plan holds addresses, never
   `RIKER-0412`; each space translates them (Addresses across spaces).
6. **Who reads what.** The manager: the whole plan on a new session, the
   changed lines on a resumed one. A coding task: its own section and the
   plan's outline in its brief. Home: each plan's outline and counts.
7. **Status is derived, prose is the manager's.** A step's state is read
   from the work it links when shown, never stored. A linked task closing,
   merging or getting blocked wakes the manager for a short turn, on the
   manager's own model, to revise the plan.
8. **The owner sees it on the project's Canvas**, as a Plan tab beside the
   manager's chat.

## The plan file

Markdown, read by `core/plan.ts` (`parsePlan(text)`, pure):

```markdown
# riker-misc
What this project is for, and how we get there.

## Ingest
- [ ] Poll issues [work](task:412)
- [x] Parse labels [work](https://github.com/andycmaj/riker/pull/88)
- [ ] Decide on Linear

## Triage
Prose about the approach.
```

- The text before the first `##` is the opening: what the project is for.
  It takes the brief's place.
- A heading is a section; its path (`Ingest`) names it.
- A checklist line is a step. Its links are its work, any number, any
  space. A step with no link is work not yet made a task.
- The checkbox is the writer's word. Riker never rewrites it: it shows
  the derived state beside it, and tells the manager where they disagree.
- Everything else is prose, read as written.

`parsePlan` returns the opening, sections (path, lines, body) and steps
(line, text, checked, addresses). Small file, parsed on every read: no
table of steps.

## Addresses across spaces

The plan's own space is Riker's: `task:N` and outside URLs. Every other
copy (a Notion page, a repo file) is written out from it, and each
address is translated on the way.

- **Writing out.** `task:N` becomes that task's item in the target: its
  Notion ticket's URL from RIKER-0346's `sync_items`, or for GitHub and a
  repo copy, the PR it works on (`core/pr.ts`).
- **No item in the target.** The step keeps its text and drops the link,
  or shows `RIKER-0412` as plain text. Never a link that goes nowhere.
- **Outside URLs** pass through unchanged, unless one is a task's own
  item in the target, which it already is.
- **Reading back** an edited copy (a later phase): each URL folds to its
  `subjectKey`, and becomes `task:N` when a task holds that Subject.
- **A task tied to two pages** in one target: the `sync_items` ticket
  wins.

## Writes

- **The manager** drafts in its drafts dir and writes with a new move,
  `plan <project> --file <path>` (whole text), naming the version it
  drafted against. Its Write grant stays where it is.
- **The owner** edits with `e` on the Plan tab ($EDITOR, `use-editor`),
  or with any editor on the file: the engine notices a changed mtime.
- **A write against an older version** (the owner edited the file while
  the manager drafted) does not land. Riker makes a `kind: task` task in
  the project holding the manager's text, the base it drafted from and
  the current plan; accepting it lays the manager's changes over the
  current text (`mergeText`, as doc proposals do), and the owner
  reconciles what overlaps.
- Each write goes through `desk.writePlan`: a `plan_versions` row
  (project, n, text, by, at), a journal line ("plan rewritten by manager,
  +6 -2"), and the edges below. Undo is putting a version back
  (`move plan_revert <project> --to <n>`), not ctrl+z.
- **Edges**: each write sets `plans` edges from the project to every
  address the plan links (one kind, removed when the line goes), so
  `related`, the Docs tab and RIKER-0346's sync see what the plan covers
  without parsing it. A `task:N` address is an edge to the task's node; a
  URL, to its Subject; a `task:N` naming no task gets none.

## What each reader gets

- **Manager** (`projectPicture`): a Plan block, the text with each linked
  step marked by its work's state (`task:412 open, agent working`), then
  what needs its eye: steps whose checkbox disagrees with their work,
  links to closed or missing tasks, and open tasks no step links
  ("unplanned"). A resumed session gets the changed lines, as the rest of
  the picture does. `managerSystem`'s goal lines become: the plan is the
  source of truth; before making a task, find or write its step, then
  link the task in it; rewrite the plan when work finishes, changes, or
  the owner decides something. A bucket's manager reads its open tasks,
  as now, with no plan block.
- **Coding task** (`projectContext`): the plan's opening, the section
  that links it (heading path and body), the plan's outline (headings
  only), and the file's path to read the rest. A task no step links gets
  the opening and the outline. A task in a bucket gets nothing from its
  project but its name.
- **Home** (`whereSection`): one line a plan-driven project, `riker-misc:
  plan 4/9 steps done, 2 unplanned tasks`.

## Waking the manager

A `task_events` row for a task a plan links (closed, merged, blocked,
unblocked) queues a manager turn, by `riker`, reason "RIKER-0412 merged:
revise the plan". Several events within a few minutes are one turn. Only a
project with a manager and a plan. No cap of its own; project budgets are
a later feature.

The turn runs on `managerModel(config)`, never a cheaper model: it resumes
the manager's own session, and the prompt cache is per model, so another
model would read the whole session uncached and cost more.

## TUI

A Plan tab on the project's Canvas, beside the manager's chat
(`components/plan-tab.tsx`): the plan rendered, each step a row with its
work's chip (the rail's), a step whose checkbox disagrees with its work
saying so, and the open tasks no step links under it. `p,p` goes to it
(again: the chat), j/k walk the steps, Enter on a step selects its task,
`p,E` edits the plan in $EDITOR (on a bucket, writes its first). Every
command off the rail is a sequence (docs/keyboard-leader-design.md), so
editing is `p,E`, not a bare `e`. A bucket has no tabs, and `p,p` there
says how to write a plan.

## Phases

1. **Plan file and the manager.** `core/plan.ts` and its tests; the path;
   `plan_versions`; the `plan` move and the stale-base reconcile task;
   `desk.writePlan`; the plan in `projectPicture`, `managerSystem`,
   `projectContext`, Home's line; the Plan tab, read-only with `e`. Goals
   and briefs untouched.
2. **Wake on task events**, at once; `plans` edges; the mtime watch;
   `plan revert`.
3. **Goals and briefs retired**: the `goal` and `project_brief` moves,
   `goal_id`, `projects.brief` (a non-empty one becomes the plan's opening,
   or stays readable on a bucket until the owner drops it), the project
   doc's brief and Goals section, `--goal` on `new`; the Docs tab lists
   plans.
4. **Plan bound to a repo file or external doc**, written out on each
   version with addresses translated; RIKER-0346's `SyncTarget` gains
   `putPlan(markdown)`. A repo copy goes out on a branch of its own per
   project (`riker/plan-<slug>`, in a worktree Riker keeps): each version
   is a commit there, and an open PR carries them, merged when the owner
   likes. Task PRs never carry plan churn, and the owner's checkout is
   never touched. To look into: a write grant for the manager on exactly
   the plan docs the owner okayed, instead of Riker writing the copy.
5. **Steps and their briefs** (below): the fenced Steps section, step
   files, `new --step` and `step`, the Steps-only `plan` write, briefs
   expanded in every reader and folded on the Plan tab.

## Related work

- **RIKER-0346** (sync to Notion) waits on this: its "plan" field (goals
  with their tasks) becomes this file with `task:` addresses rewritten to
  its tickets, which answers its open question 2.
- **RIKER-0062** (botany): a `tasks.work` axis; no overlap.
- **The project doc** (`core/project-doc.ts`): keeps repos and docs. Its
  brief and Goals section go in phase 3.

## Open questions

1. Phase 4: does a manager write grant on okayed plan docs replace
   Riker writing the repo copy?

## Steps and their briefs

Decided with the owner and built (phase 5 above). It changes "The plan
file", "What each reader gets" and the TUI above where they differ.

A step used to be one checklist line and a link, its what, where and why
in its task's brief (`tasks.summary`), so the plan alone said what was
planned, not what it meant. Now the plan composes the steps' briefs: each
step's description lives in one place of its own, and every reader of
the plan shows it under its step.

### The plan file

- `plan.md` holds any text the owner or the manager wants: the opening,
  notes, links to the design. Design lives in its own doc, which the plan
  links, decoupled from the steps.
- One **Steps section**, between `<!-- riker:steps -->` and
  `<!-- /riker:steps -->` (invisible when rendered, like the journal's
  markers), holds the checklist. Riker reads steps only inside it;
  headings inside it (slices, phases) are its sections. A plan without
  the markers has no steps: at start Riker fences an older plan's
  checklist into one (from the heading over its first checklist line to
  the last one's body, a version by Riker) and wakes its manager to give
  each linked task its step file with `step`. A first plan opened on
  `p,E` starts with an empty Steps section.
- A made step's title links its brief, other links are outside work:

  ```markdown
  <!-- riker:steps -->
  ## Slice 1: ingest

  - [ ] [Poll issues](steps/412.md) [pr](https://github.com/o/r/pull/9)
  - [ ] Decide on Linear

    What to change
    Read Linear's API and say whether it replaces issue polling.

  <!-- /riker:steps -->
  ```

  `steps/N.md` is task N: Riker reads it where it read `task:N` (still
  read, for older plans), and `gf` in vim opens it from the plan.
- A step with no task yet, or whose work is only a URL outside Riker,
  keeps its description as an indented body under its line, inside the
  fence.

### Step files

- A planned task's brief is `RIKER_HOME/projects/<slug>/steps/N.md`, the
  source of truth for its step. Only planned steps have one: a bucket's
  task, and an open task no step links, keep `tasks.summary` as their
  brief. A planned task's summary keeps only where it came from (the
  thread, triage's words).
- `new --step "<step text>"` makes the task and moves the step's indented
  body out of the plan into its file, leaving the title's link.
- `step <ref> --step "<step text>"` links an existing task into a step:
  its file is written once from the step's body, else from the task's
  summary.
- A step file has no history: the file as it stands is the record, kept
  after its work is done and after its step leaves the plan. The last
  write wins.

### Writes

- The manager's `plan` move replaces the Steps section only, spliced
  between the markers of the file as it is now, and a draft crosses only
  when the Steps section changed since its base: the owner's edits to
  prose never cross it. `plan --whole` writes the whole file and checks
  the whole version, as before.
- A planned task's brief file is written by the `brief` move, the owner's
  edit-brief key ($EDITOR on the file) and the task's own agent (its own
  file only, and that wakes the manager).
- When anyone but its agent changes a step's brief after the agent
  started, Riker leaves the agent a note with the new text (the record,
  in the task's data) and types it into the live session, so the agent
  steers now.
- A task finishing wakes the manager with its `done` write-up (did,
  decisions, learned, next), not one line. The manager adds an Outcome
  paragraph under the step, keeps the brief, and makes `--next` items
  steps or edits to later steps.

### What each reader gets

- **A task's brief**: its own step file whole, the other steps in its
  section one line each with their state, the plan's opening and
  outline, and where the plan and its step file are.
- **The manager**: the plan with each open step's brief under its line;
  a done step folded to its line and Outcome (the file holds the rest).
- **A mirror** (phase 4): the plan with every brief expanded under its
  step, addresses translated.
- **The Plan tab**: each brief or indented body under its step,
  collapsed to a `…` mark. Space toggles the step under the cursor,
  `p,z` toggles all; done steps start collapsed; what is open is
  remembered per project for the session.
- **A planned task's own view** (its detail, `riker-tools task`): "From
  the plan" (its step file) first, then "Came from".

### Order

Built after goals and briefs are retired (phase 3): both change
`projectContext` and `managerSystem`. Phase 4 needs only the expanded
briefs. Once built, the manager backfills each plan: it fences the Steps
section and links each task with `step`, moving its summary to its file.

## Plans that progress themselves

A design, not built. An option, off by default, for a plan to start its
next ready step's agent when the step before it is done, without the
owner's yes each time. Asking first stays the default: agents cost money,
and the owner decides what runs.

### Today

`managerSystem` tells the manager to "start a task's agent when you judge
it ready", and `start` is not in `MANAGER_DENIED`, so a wake turn can
start an agent nobody asked for. Ask-first is only a line of prose. The
first build task makes it a rule, whatever this option becomes.

### Decisions

1. **The switch is the project's, and only the owner's.** A project has
   one plan, so per project and per plan are the same thing; the
   difference is where it lives. It lives in a projects column
   (`auto_start`: `off`, `on`, `paused`, with `auto_why` and `auto_at`),
   never in the plan text, which the manager writes: a manager must not be
   able to turn on its own autonomy. The owner sets it with `p,a` on the
   project's row or Plan tab, the project doc's `Auto-start:` line, or an
   owner-only move `auto <project> on|off|pause|resume`, which
   `MANAGER_DENIED` and `AGENT_MOVES` leave out. Home's Assistant may set
   it when the owner asks.
2. **A step can opt out, never in.** A step line marked
   `<!-- riker:hold -->` (invisible when rendered; the Plan tab shows
   `hold`) never starts by itself. The owner and the manager may add one;
   only the owner removes one: a manager's `plan` write that drops a hold
   the version before had is refused ("a hold is the owner's to lift"),
   like a stale base. There is no per-step "auto" mark: the default for a
   step under an `on` project is to go, and the exceptions are explicit.
3. **Riker starts the agent, not the manager.** The readiness check is
   code (`core/auto-start.ts`, pure over the plan reading and the store),
   run by the engine. The manager's judgment comes before it: the event
   that would advance the plan wakes the manager first (it writes the
   Outcome, folds `--next` into later steps' briefs, adds a hold where a
   step needs the owner), and the check runs when that wake turn ends, on
   the plan as the manager left it. The manager can always stop a start by
   holding the step; it can never cause one.
4. **Ask first stays the rule outside the option.** On a wake turn (asked
   by `riker`), a manager's `start` is refused with "ask the owner first";
   on a turn answering the owner's own line it runs, since the owner was
   there to say so. With the option on the manager still never starts on a
   wake: the engine does, by the rule below.

### What counts as ready

A step is ready to start by itself when all of these hold:

- The project's `auto_start` is `on`.
- It is made (its title links `steps/N.md`), and task N is open, not
  `later`, coding, with no agent session yet (agent state `none` and no
  session row). A step that ran before and was stopped is the owner's to
  resume.
- Nothing blocks task N (`task_blockers` empty) and it waits on no person
  (`waiting_on` null).
- Every step before it in its own section is done (`stepWork().done`:
  done or merged). Order across sections is what blockers say; within a
  section, plan order is the order.
- Its brief is complete: the step file is there and has What to change,
  Where and Why under their labels (`BRIEF_STYLE`), Where naming at least
  one path or repo.
- No `riker:hold` on its line.
- None of the never-auto rules below catches it.

Of the steps ready, the first in plan order starts. One per check.

### Never by itself

- **A held step**: the owner's or the manager's call. The manager is told
  to hold any step whose work is a decision for the owner: a brainstorm,
  a grilling, a "decide" or "choose" step, one whose brief asks the owner
  questions. An interactive agent there would sit at its first question.
- **A step waiting on a person** (`waiting_on`), or not coding (a general
  or FYI task has no agent to start).
- **One touching code a live agent is changing.** Where's paths (and its
  repo) against every live coding agent's worktree in the same repo, any
  project: the files it changed since its merge base (`git diff
  --name-only`, through the Mux's checkouts). A path in both, or a
  directory holding a changed file, holds the start, with the other task
  named. Where naming a repo but no path counts as touching every file in
  it.
- **Outside the project's own tasks**: a step linking a task in another
  project, or only an outside URL, is never started.

### One agent at a time

Under `on`, a plan runs at most one agent of its own at a time: the check
passes only when no task the plan links has a live agent that is working
or idle at its prompt. A step agent that said `done` (state `ready`,
waiting for the owner to read it, its PR in review) does not count; the
next step still waits on it being done or merged by the step-order rule,
so the two never overlap on one branch of work.

Riker's own limit (`maxActiveAgents`) still holds: an auto-start never
queues. With no slot free it does not start, and the check runs again
when a slot frees (a plan task's `ended` event, any agent's end). A
queued start would run later with nobody looking.

### When the check runs

Only after something that moves the plan forward: a manager wake turn
ending (the events in `wakeLines`), a plan task's session ending, the
owner's `resume` or turning the option on, and Riker's start (a missed
check). Never on a timer: a plan that does not move starts nothing.

### The cost guard

Coding agents in tmux are not in `spend`, so the guard is in counts and
in the cap Riker already has:

- **A run**: at most `autoStart.run` (config, default 2) starts in a row
  with no owner touch between them. The owner's touch is anything that
  says they looked: a key on one of the plan's tasks, a line to its
  manager, `resume`. Reaching it pauses the project ("run of 2 reached:
  p,a resumes").
- **The day's cap**: past `spend.dailyUsd` (with `capEnabled`), nothing
  starts by itself, as Riker's own chat turns wait; the project pauses
  with that reason.
- **The owner stopping** an agent Riker started by itself pauses the
  project: a stop reads as "not this one".
- **A start that fails** (needs a repo, a path, a branch) pauses it with
  the need; the owner answers it as any start's.

Later, an auto-started session's cost could be read from its jsonl's
`cost-state` (`core/session-log.ts`) and counted against the run; not in
the first build.

### Seeing it and stopping it

- **The Plan tab** opens with one line about it: `auto-start on · next:
  Poll issues when RIKER-0426 is done`, or `auto-start paused: run of 2
  reached · p,a resumes`, or nothing when off. A step that would be next
  but is held says why on its row (`held: touches core/plan.ts, RIKER-0430
  is changing it`).
- **The journal** gets a line per auto-start, per pause and its reason,
  and per owner switch. A start is a new `task_events` kind, `started`,
  its detail who started it (`owner`, `manager RIKER-N`, `auto`), so the
  Wins history and every reader see it too.
- **The project's row** wears a small mark while `on` (and the warning
  color while `paused`), so it shows without opening the project.
- **Stopping**: `p,a` toggles (on: pause; paused or off: on, after a
  confirm naming the run limit). Pausing never stops a running agent;
  stopping one is its own key. `off` forgets the run count.
- **ctrl+z** undoes the owner's switch (`onTask`-style on the project);
  an auto-start is `cannot` (outside effects), named in the undo list.

### What the manager says

Riker writes the start into the manager's chat as a trigger line, the
same place a wake shows, and the manager's next turn reads it:

> Started RIKER-0427 (Poll issues) by itself: RIKER-0426 done, nothing
> blocks it, its brief has what, where and why. Auto-start 1 of 2 in this
> run; p,a pauses.

The pause line is the same shape: what stopped it and what resumes it.
The manager's system prompt gains, when the option is on, one line: Riker
starts the next ready step after your wake turn; hold a step that needs
the owner's decision, and never start one yourself on a wake.

### Build tasks

1. **Ask first, enforced.** A manager's `start` on a wake turn is
   refused ("ask the owner first"); the turn's asker carries whether it
   answers the owner. `managerSystem`'s start line says to name the ready
   step and ask. A `started` task event with who started it, and its
   journal line. Needed with the option off.
2. **The switch and holds.** `projects.auto_start|auto_why|auto_at`, the
   owner-only `auto` move, the project doc line, `p,a`; `riker:hold`
   parsed onto `PlanStep.hold`, shown on the Plan tab; a manager plan
   write that drops a hold refused.
3. **The readiness check.** `core/auto-start.ts`: `readyStep(project)`
   with each reason a step is not ready, the brief-completeness and
   overlap rules (the worktree diff through the Mux), unit tests over a
   plan and the store.
4. **The engine runs it.** After a manager wake turn, a plan task's
   session end, a resume; one start per check, through the desk as
   `auto`; no queueing past `maxActiveAgents`; the trigger line in the
   manager's chat; the run count, the spend cap and owner stops pausing
   it.
5. **Seeing it.** The Plan tab's line and held reasons, the journal's
   pause and switch lines, the project row's mark.

1 stands alone and comes first. 2 and 3 can go side by side; 4 needs
both; 5 needs 2 and reads what 4 writes.

### Open questions

1. Should the run limit count per day as well as per run, for a plan of
   many small steps started overnight?
2. When the step before is `ready` (its agent done, PR in review), should
   an owner be able to choose "start the next on finished" rather than
   on done or merged, for stacked work?
