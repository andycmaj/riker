# A PR held by one open task

This page explains how the store keeps the rule "a PR is held by one open
task". It says which guard keeps it, and what each writer and caller
does. The raw results behind it are in `docs/proof/riker-0441-pr-hold.md`.

## The rule

A task with a `works_on` or `reviews` edge to a PR's Subject holds that
PR (`HOLDING` in `core/edges.ts`). An open task is one with status
`open` or `later`. At most one open task holds a PR. Messages, CI and
reviews on the PR go to that task, and the rail shows the PR under it.

Two layers keep the rule:

1. The store reads the holder before it writes, and answers the caller.
   `addEdge` and `takeOver` return `{ heldBy }`. The other writers turn
   the hold into a `refs` link and tell the task.
2. Two triggers in the database refuse any write that gets past the
   store. They run inside the writer's own transaction, in any process,
   so no caller can skip them.

A trigger error is a bug: some path missed the store's check. Nothing is
written, and the error says `riker: PR held by another open task`.

## Why a version check cannot hold it

The Effect design (`docs/effect-architecture.md`, "Why the store stays
synchronous") gives two ways to keep a store rule:

- Read, decide and write inside one synchronous call, with no `await`
  between the read and the write.
- When a write must follow a long `await` (a model call, the owner's
  input), check the row's version in the write. If the version moved,
  refuse the write.

The second way guards one row. The hold rule is about other rows: the
edges of every other open task, and their status. If another task takes
the PR, no version on the task being written moves. So a caller that
reads "nobody holds it", awaits, and then writes, cannot find out from
its own row that the answer changed. The holder itself is the version:
`takeOver` takes the holder the caller saw. If the holder changed, it
refuses.

## The triggers

`HOLD_TRIGGERS` in `core/db.ts` holds two triggers. `openDb` creates
them after `migrate()`, so a migration never runs into them.

- `edges_hold_one`, before an insert on `edges`: if another open task
  holds the same Subject, a hold edge from an open task is refused. It also
  fires on `putEdge`'s upsert. A task that writes its own hold again
  passes, because the check leaves out its own `from_key`.
- `tasks_hold_one`, before a status update on `tasks`: if another open
  task holds a PR that this task holds, the task cannot come back to
  `open` or `later`.

No code updates an edge's `kind`, `from_key` or `to_key`, so no `UPDATE`
trigger on `edges` is needed. A closed task keeps its hold edges: the
merge sweep, a reopen and the routing of closed tasks read them.

SQLite starts a write statement's transaction before the trigger body
runs, so the trigger reads the newest data under the write lock. A
deferred transaction that read before another process wrote cannot write
over it. SQLite refuses that write with "database is locked" (a stale
snapshot), and nothing changes.

## Every path that writes a hold

| Path | How the rule holds |
| --- | --- |
| `addEdge` (`move link`, `linkPr`, `linkByBranch`, triage) | reads `holderOf()` and writes in one transaction, else `{ heldBy }` |
| `createTask` or `updateTask` with a PR as `url` (`writeOwnEdges`) | a PR another open task holds becomes a `refs` link, and the task gets one trigger turn: "repo#N is held by RIKER-N, so this task links it and does not hold it." |
| A status change back to `open` or `later` (`reopen`, `remindAt`, a session start on a closed task) | `updateTask` turns each hold that another open task took into a `refs` link first, with a trigger turn: "repo#N stayed with RIKER-N, so this task links it now." A reopen is never refused. |
| `takeOver(taskId, kind, pr, sawHolder, by)` | reads the holder again in one transaction. If a task other than `sawHolder` holds it now, or the holder's own URL is the PR, it refuses with `{ heldBy }`. Else the old holder's hold becomes a link. |
| `unlinkSubject` on a reviewed PR that is the task's own URL | puts `works_on` back on the same task, which held it already |

A hold turned into a link keeps the edge's time and who made it, and
carries no note, since a link's note is its title.

## Callers after an await

- Triage reads the thread's open task before the model call. The `new
  task` rule reads it again after the call. If an open task took the
  thread or its PR meanwhile, the message joins that task. A DM is left
  out, since each ask in a DM is judged on its own.
- Triage's `createReview` reads the task for the PR (`reviewTaskFor`:
  the holder first) and makes the review task in one transaction. A
  review asked on a PR that another open task holds joins that task.
- `reviewFromPr` (`t,c`, the `review` move) reads the holder and makes
  the review in one transaction, through `takeOver`. The review takes the
  PR over, and the old holder keeps a link.
- In Effect code, if the database refuses a second holder, `Db.batch`
  fails with the tag `PrHeld`, beside `DbLocked`. A store call that
  answers `{ heldBy }` is not an error: the caller reads the holder.

## Existing data

A file from before the triggers can hold a PR by two open tasks. Before
`openDb` creates the triggers for the first time, it repairs them. For
each such PR, the newest open holder keeps it. That is the task that
`holderOf()` has always returned (`ORDER BY id DESC`). Every other open
holder's edge becomes `refs`. Nothing the owner sees changes, since
routing and the rail already read the newest holder.

## Options considered

| Guard | Holds for every writer and process? | Cost |
| --- | --- | --- |
| One synchronous call that every caller keeps | No: `writeOwnEdges` and `reopen` skipped it, and a new writer can too | none |
| Partial unique index on `edges(to_key)` for hold kinds | No. An index cannot read `tasks.status`, so closed tasks must lose their hold edges | the hold edges on done tasks, which the merge sweep, reopen and routing read |
| A `holds` table, `pr_key` as its primary key | Yes, but every writer and every status change must keep it in step | a second copy of the rule's data |
| Triggers that refuse a write that makes a second holder | Yes: SQLite runs them inside the write | one indexed lookup per hold write and per reopen |

## Cost

Most edge writes are not holds (mentions, people, links), and the
trigger's `WHEN` leaves them on the first test. A hold write does one
lookup on `edges_to (to_key, kind)` and one on the `tasks` primary key. A
reopen does the same for each PR the task holds.

## Tests

`packages/core/test/pr-hold.test.ts` holds the store's answers and the
repair of an old file. It also holds the triggers: a raw write, a raw
reopen, a second connection and `Db.batch`'s `PrHeld`. `packages/triage/test/
triage.test.ts` holds the route read after the model call, on a fake
brain that links the thread before it answers.
