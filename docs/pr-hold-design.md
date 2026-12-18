# A PR held by one open task

This page is the design for the rule "a PR is held by one open task" in
the store. It says where the rule breaks today, which guard keeps it, and
what each writer and caller must do. The raw results behind it are in
`docs/proof/riker-0441-pr-hold.md`.

## The rule

A task with a `works_on` or `reviews` edge to a PR's Subject holds that
PR (`HOLDING` in `core/edges.ts`). An open task is one with status
`open` or `later`. At most one open task holds a PR. Messages, CI and
reviews on the PR go to that task, and the rail shows the PR under it.

`store.addEdge()` keeps the rule today. It reads `holderOf()` and writes
the edge inside one `batch()`, which is a `BEGIN IMMEDIATE` transaction.
A second task that asks for the PR gets `{ heldBy }` back.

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
the PR, no version on the task being written moves. So a caller
that reads "nobody holds it", awaits, and then writes, cannot find out
from its own row that the answer changed.

## Where it breaks today

A test on this branch's base wrote each path and then counted the PRs
that more than one open task holds. Three paths leave two holders. The
proof page has the test and its output.

| Path | What it writes | Checks the holder? | Two holders? |
| --- | --- | --- | --- |
| `addEdge` (`move link`, `linkPr`, `linkByBranch`, triage, review from PR) | `works_on` or `reviews` | yes, in one transaction | no |
| `createTask` with a PR as `url` | `works_on` by `writeOwnEdges` | no | yes |
| `updateTask` that sets `url` to a PR | `works_on` by `writeOwnEdges` | no | yes |
| `reopen` (the owner's `d`, a session start on a closed task) | none: the closed task's edges hold again | no | yes |
| `unlinkSubject` on a reviewed PR that is the task's own URL | `works_on` back | no, but the same task held it | no |

`addEdge` holds across processes too. Two connections on one file both
read "nobody holds it", await, and then call `addEdge`: the second gets
`{ heldBy }`.

These callers write a PR as a task's `url`, so they reach the
unchecked path:

- Triage's new task (`triage.ts`, the path after the model's verdict) sets
  `url: message.url`. The model call is an `await` between the routing
  gates and the write. A hold that another process wrote during the call
  is not seen.
- Triage's `createReview` makes the task with `url: pr.url`, and then
  calls `addEdge(reviews)`. If another open task holds the PR, the
  `works_on` edge is already written and the `{ heldBy }` answer is
  ignored.
- `desk.taskForPr` and `desk.fyiToTask` read `openTaskWith()` (or
  nothing) and then make the task with the URL.
- `reviewFromPr` reads `holderOf()` outside its `batch()`. No `await` is
  between them, but another process can write between the two.

The owner's home has no PR with two hold edges today (3 PRs held by open
tasks, 161 `works_on` edges on done tasks).

## Options

| Guard | Holds for every writer and process? | Cost |
| --- | --- | --- |
| One synchronous call that every caller keeps (today) | No: `writeOwnEdges` and `reopen` already skip it, and a new writer can too | none |
| Partial unique index on `edges(to_key)` for hold kinds | No. An index cannot read `tasks.status`, so closed tasks must lose their hold edges | 161 edges on done tasks lost, and the merge sweep, reopen and routing of closed tasks read them |
| A `holds` table, `pr_key` as its primary key | Yes, but every writer and every status change must keep it in step | a second copy of the rule's data, kept by triggers or by hand |
| A trigger that refuses a write that makes a second holder | Yes: SQLite runs it inside the write | one indexed lookup per hold write and per reopen |

## Decision

The database holds the rule, and the store answers it.

1. Two triggers refuse any write that makes a second open holder. They
   are the guard. They run in the writer's own transaction, in any
   process, after any `await`, so no caller can skip them.
2. The store checks first, so a caller gets an answer and not an error:
   `addEdge` keeps `{ heldBy }`, and the paths that skip it today learn
   to check.
3. A caller that decided before an `await` sends its intent to one store
   call, which reads the holder again inside its transaction. The holder
   the caller saw is the version it checks.

A trigger error from the store is a bug: some path missed the check. The
error names it, and nothing is written.

### The triggers

They are created in `openDb` after `migrate()`, beside `recordEvents()`,
so a migration never runs into them.

```sql
CREATE TRIGGER IF NOT EXISTS edges_hold_one BEFORE INSERT ON edges
WHEN NEW.kind IN ('works_on', 'reviews') AND NEW.from_key LIKE 'task:%'
  AND EXISTS (SELECT 1 FROM tasks
    WHERE id = CAST(substr(NEW.from_key, 6) AS INTEGER)
      AND status IN ('open', 'later'))
  AND EXISTS (SELECT 1 FROM edges e
    JOIN tasks t ON t.id = CAST(substr(e.from_key, 6) AS INTEGER)
    WHERE e.to_key = NEW.to_key AND e.kind IN ('works_on', 'reviews')
      AND e.from_key LIKE 'task:%' AND e.from_key != NEW.from_key
      AND t.status IN ('open', 'later'))
BEGIN SELECT RAISE(ABORT, 'riker: PR held by another open task'); END;

CREATE TRIGGER IF NOT EXISTS tasks_hold_one BEFORE UPDATE OF status ON tasks
WHEN NEW.status IN ('open', 'later') AND OLD.status NOT IN ('open', 'later')
  AND EXISTS (SELECT 1 FROM edges m
    JOIN edges e ON e.to_key = m.to_key
    JOIN tasks t ON t.id = CAST(substr(e.from_key, 6) AS INTEGER)
    WHERE m.from_key = 'task:' || NEW.id
      AND m.kind IN ('works_on', 'reviews')
      AND e.kind IN ('works_on', 'reviews') AND e.from_key LIKE 'task:%'
      AND e.from_key != m.from_key AND t.status IN ('open', 'later'))
BEGIN SELECT RAISE(ABORT, 'riker: PR held by another open task'); END;
```

The kind lists come from `HOLDING`, written into the SQL the way `HOLDS`
is in `store.ts`. The edge trigger also fires on `putEdge`'s upsert. A
task that writes its own hold again passes, because the check leaves out
its own `from_key`. No code updates an edge's `kind`, `from_key` or
`to_key`, so no `UPDATE` trigger on `edges` is needed.

SQLite starts a write statement's transaction before the trigger body
runs, so the trigger reads the newest data under the write lock. A
deferred transaction that read before another process wrote cannot
write over it: SQLite refuses its write with "database is locked" (a
stale snapshot), and nothing changes. The proof page shows both cases.

### Store changes

- `writeOwnEdges`: before it writes `works_on` for the task's own URL, it
  reads `holderOf(key, task.id)`. When another open task holds the PR,
  it writes a `refs` edge instead. The task keeps its URL and a link to
  the PR, and the holder keeps the PR. This covers `createTask`,
  `updateTask` and every caller above that sets a URL.
- `reopen`: inside its batch and before the status changes, it reads
  each PR the task holds. If another open task now holds one, the task's
  hold on it becomes a `refs` edge, with the note "held by RIKER-N at
  reopen". A trigger turn on the task says so. A reopen is never refused, so the owner's `d` and a session
  start on a closed task still work.
- `takeOver(prKey, toTaskId, sawHolder)`: one call for "this task takes
  the PR from its holder". Inside one batch it reads `holderOf()` again.
  If the holder is not `sawHolder` (a task id, or null for none), it
  refuses with the holder it found now. Else the old holder's hold
  becomes a `refs` edge and the new task's hold is written. This is the
  version check across rows: the holder is the version.
  `reviewFromPr` moves its holder read and its write into this call.

### Callers after an await

- Triage's new task, after the model's verdict, reads the thread's route
  again inside its write batch (`openTaskForThread`, `holderOf`). If an
  open task took the thread or the PR during the model call, the message
  goes to that task instead of a new one.
- `createReview` acts on the `{ heldBy }` that `addEdge(reviews)` gives.
  What it does with it is the owner's question below.
- In Effect code, a store call that returns `{ heldBy }` becomes a typed
  failure, `PrHeld { pr, holder }`. A `SQLiteError` that starts with
  `riker: PR held` is a missed check. The `Db` service maps it to the
  same tag, beside `DbLocked`, so callers can read it.

### Existing data

A home can already have PRs with two open holders, from the three paths
above. Before the triggers are created, `migrate()` repairs them once.
For each such PR, the newest open holder keeps it. That is the task
that `holderOf()` returns today (`ORDER BY id DESC`). Every other open
holder's edge becomes `refs`. Nothing the owner sees changes, since
routing and the rail already read the newest holder. The owner's home
has none.

### Cost

Most edge writes are not holds (mentions, people, links), and the
trigger's `WHEN` leaves them on the first test. A hold write does one
lookup on `edges_to (to_key, kind)` and one on the `tasks` primary key. A
reopen does the same for each PR the task holds.

## Tests to build

- The three gap tests on the proof page, with their answer turned: one
  holder after each path, and the URL kept as a link.
- A raw `INSERT` of a second hold is refused with
  `riker: PR held by another open task`, from a second connection too.
- A raw status change that reopens a second holder is refused.
- `reopen` beside a new holder: the reopened task links the PR, and its
  trigger turn names the holder.
- `takeOver` with the holder it saw moves the PR. With a stale holder it
  refuses and names the holder it found.
- Triage: a hold written during the model call sends the message to the
  holder, on a fake brain that writes the hold before it answers.
- `migrate()` on a home with two holders leaves the newest one.
- `merge.test.ts` "an open, draft or closed PR is never merged" gives
  one PR to three open tasks. It needs one PR number per state.

With the triggers on and no store change, the full suite has 2082 passes
and 4 failures: the three gap tests and that `merge.test.ts` fixture.

## Questions for the owner

- A review is asked (`createReview`) on a PR that another open task
  already holds, not as its own URL. Does the review take it over, as
  `t,c` does (the old task keeps a link), or does the ask join the
  holder?
- Must a task made with a held PR as its URL tell the owner that it only
  links the PR (a trigger turn), or is the link on its detail enough?
