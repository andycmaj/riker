# Plans: a project steered by one document

Status: plan, grilled 2026-12-11. Nothing built.

## Problem

A project's manager works from its brief, goals and standing. A project
doc is a link with a title: Riker never reads it, so a plan written in a
doc steers nothing. Tasks point at goals, which are one-line titles, and
nothing says which part of the plan a task carries out or whether the
plan still matches the work.

## Decisions

From the owner's answers:

1. **One living plan per project.** Its canonical copy is a Riker file,
   `RIKER_HOME/projects/<slug>/plan.md`, beside the journal. A project may
   later bind its plan to a repo file or an external doc (Notion, Claude
   Docs); that copy is a mirror Riker writes out. The manager only ever
   edits the local file.
2. **The plan replaces goals.** No migration: a plan starts empty, and
   goals stay read-only where they show until they are removed.
3. **The manager edits the plan freely.** Every write is versioned, so a
   rewrite can be read as a diff and put back.
4. **Refs are links, not Riker refs.** A step names its work with a
   Markdown link to an address: `task:412` for a Riker task (the spelling
   edges already use, `taskNode`), or any Subject URL (a PR, an issue, a
   Notion page). The plan holds addresses; each space translates them
   (a sync target writes `task:412` as its ticket's URL and reads its own
   URLs back through `subjectKey`).
5. **Who reads what.** The manager: the whole plan on a new session, the
   changed lines on a resumed one. A coding task: its own section and the
   plan's outline in its brief. Home: each plan's outline and counts.
6. **Status is derived, prose is the manager's.** A step's state is read
   from the work it links when shown, never stored. A linked task closing,
   merging or getting blocked wakes the manager for a short turn to revise
   the plan.
7. **The owner sees it on the project's Canvas**, as a Plan tab beside the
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

- A heading is a section; its path (`Ingest`) names it.
- A checklist line is a step. Its links are its work, any number, any
  space. A step with no link is work not yet made a task.
- The checkbox is the writer's word. Riker never rewrites it: it shows
  the derived state beside it, and tells the manager where they disagree.
- Everything else is prose, read as written.

`parsePlan` returns sections (path, lines, body) and steps (line, text,
checked, addresses). Small file, parsed on every read: no table of steps.

## Writes

- **The manager** drafts in its drafts dir and writes with a new move,
  `plan <project> --file <path>` (whole text), like `project_brief`.
  Its Write grant stays where it is.
- **The owner** edits with `e` on the Plan tab ($EDITOR, `use-editor`),
  or with any editor on the file: the engine notices a changed mtime.
- Each write goes through `desk.writePlan`: a `plan_versions` row
  (project, n, text, by, at), a journal line ("plan rewritten by manager,
  +6 -2"), and the edges below. Undo is putting a version back
  (`plan revert <project> <n>`), not ctrl+z.
- **Edges**: each write sets `plans` edges from the project to every
  address the plan links (one kind, removed when the line goes), so
  `related`, the Docs tab and RIKER-0346's sync see what the plan covers
  without parsing it.

## What each reader gets

- **Manager** (`projectPicture`): a Plan block, the text with each linked
  step marked by its work's state (`task:412 open, agent working`), then
  what needs its eye: steps whose checkbox disagrees with their work,
  links to closed or missing tasks, and open tasks no step links
  ("unplanned"). A resumed session gets the changed lines, as the rest of
  the picture does. `managerSystem`'s goal lines become: the plan is the
  source of truth; before making a task, find or write its step, then
  link the task in it; rewrite the plan when work finishes, changes, or
  the owner decides something.
- **Coding task** (`projectContext`): the section that links it (heading
  path and body), the plan's outline (headings only), and the file's path
  to read the rest. A task no step links gets the outline only.
- **Home** (`whereSection`): one line a project, `riker-misc: plan 4/9
  steps done, 2 unplanned tasks`.

## Waking the manager

A `task_events` row for a task a plan links (closed, merged, blocked,
unblocked) queues a manager turn, by `riker`, reason "RIKER-0412 merged:
revise the plan". Several events within a few minutes are one turn. Only a
project with a manager and a plan; the spend cap holds these like any
`by: riker` turn.

## TUI

A Plan tab on the project's Canvas: the plan rendered, each step with its
work's chip (the rail's), Enter on a step selects its task, `e` edits. A
key in the project group (`docs:keys`), a place in `keys-doc.ts`.

## Slices

1. **Plan file and the manager.** `core/plan.ts` and its tests; the path;
   `plan_versions`; the `plan` move; `desk.writePlan`; the plan in
   `projectPicture`, `managerSystem`, `projectContext`, Home's line; the
   Plan tab, read-only with `e`. Goals untouched.
2. **Wake on task events**, batched and capped; `plans` edges; the mtime
   watch; `plan revert`.
3. **Goals retired**: the `goal` move, `goal_id`, the project doc's Goals
   section and `--goal` on `new`; the Docs tab lists plans.
4. **Plan bound to a repo file or external doc**, written out on each
   version; RIKER-0346's `SyncTarget` gains `putPlan(markdown)` with
   addresses translated to its items.

## Related work

- **RIKER-0346** (sync to Notion): its "plan" field (goals with their
  tasks) becomes this file with `task:` addresses rewritten to its
  tickets; that answers its open question 2.
- **RIKER-0062** (botany): a `tasks.work` axis; no overlap.
- **The project doc** (`core/project-doc.ts`): keeps the brief, repos and
  docs. Its Goals section goes in slice 3.

## Open questions

1. The brief: keep it as the one paragraph saying what a project is, or
   fold it into the plan's top?
2. A plan edited outside Riker while the manager drafts: the manager's
   write lands on the newer text with `mergeText` (as doc proposals do),
   or is refused?
3. The wake: how many turns a project a day at most?
4. A repo-bound plan: written out how (a commit on a task's branch, a
   file left for the owner to commit, read-only)?
