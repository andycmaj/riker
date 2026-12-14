# Plans: a project steered by one document

Status: phase 1 built (core/plan.ts), with the Plan tab and the journal
line per version. Of phase 2, the wakes, `plans` edges and `plan_revert`
are built; the mtime watch is not (a file edited outside Riker becomes a
version when it is next read). Phase 3 is built but the Docs tab
listing plans; the goal tables and `projects.brief` stay until a
migration drops them. Phase 4 is a plan. Phase 5 is built; a mirror's
expanded plan is `mirrorPlan`, for phase 4 to write out.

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
