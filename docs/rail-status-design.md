# Rail status model (AUG-0106)

One model for what a task's row says, before adding blocked-on-task
(AUG-0018), pending PR (AUG-0056), merged (AUG-0099), stopped vs saved
(AUG-0100), working / idle / waiting (AUG-0101) and Wins (AUG-0050). The
filter bar (AUG-0060) is already built; every lane below gets a pill or a
deliberate omission.

Four axes, each with one owner in the code:

| axis | what it answers | stored as | owner |
| --- | --- | --- | --- |
| 1. task lifecycle | where is the work in its life | `tasks.status` + facts (`pr_status`, `merged_at`, `task_blockers`) | `store` / `lifecycle.ts` |
| 2. agent state | what is its agent doing right now | `tasks.agent_state`, `sessions.state` | `lifecycle.ts` only |
| 3. rail grouping | where the row sits and what mark it wears | derived, never stored | `lanes.ts`, `rail.ts` |
| 4. task tagging | marks on a row that move nothing else | `priority`, `wins`, project, goal | `desk.ts` |

Agent state lives inside the lifecycle: only a task that is open (or
later) has a live agent state worth showing. Done and dropped tasks keep
the last one as history (the Canvas shows it), and the rail ignores it,
except an agent-closed task whose result is unread.

## Today

- `status`: open, later, done, dropped.
- `agent_state`: none, queued, working, blocked, saved, stopped, agentdone.
- `blocked` means "agent waiting on you", and the Stop hook sets it at the
  end of every turn ("is waiting at its prompt"), so every idle coding
  agent reads as asking you something. Claude's own idle notification
  ("Claude is waiting for your input") also lands as blocked.
- Esc in a coding agent fires no Stop hook, so the row stays `working`
  until the window goes. Nothing checks.
- `saved` is the owner's Stop (and close while live, and an adopted stray);
  `stopped` is everything else (crash, window gone, `/exit`, Riker restart).
  Both resume the same way with `s`. `/exit` typed by the owner reads as
  stopped, so the split does not even track intent.
- `waiting_on` is free text ("waiting on them"); one task waiting on
  another is typed by hand and nothing links them.
- `pr_status` exists (checks, review, mergeable, state) and shows as a chip
  on the row, but no lane reads it.

## 1. Task lifecycle

`tasks.status` keeps its four values. An open task gets a **phase**,
derived from facts already stored, so nothing can go stale and no status
check elsewhere changes:

| phase | when | means |
| --- | --- | --- |
| open | open, none of the below | being worked, or on you |
| blocked | open, one or more rows in `task_blockers` | waits for other tasks to finish |
| feedback | open, a PR it works on has a review not handled, and GitHub does not call that PR ready to merge | a reviewer answered; on you |
| review | open, its PR's last read is open or draft | in the PR loop: checks, review, merge |
| merged | open, `merged_at` set | landed; ready to clean up, not done |
| later | `status = later` | put away until `remind_at` |
| done | `status = done` | closed by you, or by its agent |
| dropped | `status = dropped` | not a task |

`phaseOf(task, facts)` in `lanes.ts`, first match: merged, feedback,
review, blocked, open.

### Feedback on your PR

A review submitted on a PR the task works on is a Subject of its own
(`core/reviews.ts`, docs/subjects-design.md, Code review nodes): who, the
verdict, the body and its inline threads. It waits on the owner until it
is handled: its threads all resolved; with none, an approval at once,
changes asked or a comment once a commit lands after it; dismissed, or
replaced by the same reviewer's later review. While one waits on an open
PR that GitHub's `mergeStateStatus` does not call ready (`clean`,
`has_hooks`), the task is in phase feedback, its lane's word the most
pressing review: `changes requested`, `review submitted`, or `approved,
with notes`. Each review waiting is a one-line row under its PR's
(`t<id>/<review key>`, a copy): `✗ @octo changes · 2 open · 3h`. Enter
shows it on the Canvas; `o` opens it on GitHub, `P` its PR in ghdash.

### Blocked on another task (AUG-0018)

- Table `task_blockers(task_id, blocker_id, by, created_at)`, primary key
  both ids. A task may wait on several.
- Moves `block_on --on AUG-0012` and `unblock --on AUG-0012` (empty: all),
  in `AGENT_MOVES` so an agent can say it is stuck on another task. A task
  cannot block on itself or on a task that (transitively) waits on it.
- When a blocker is done or dropped (`lifecycle.taskClosed`,
  `workFinished` that closes, `ignore`, a dropped stray), one function
  `blockerResolved(id)` removes its rows and adds a turn on each dependent:
  "AUG-0012 done: <title>; nothing else blocks this" (or "still waits on
  AUG-0013"). That turn is the notification; the row leaving the blocked
  lane is the signal on the rail.
- Never slipped: the blocker's own row says how it is doing.
- `waiting_on` stays for people (theirs). The two are different lanes.

### Pending PR (AUG-0056)

- Derived from `pr_status` (already refreshed on the GitHub clock by
  `core/pr.ts`). Phase review while the last read of the task's PR is open
  or draft. A PR you were asked to review (Code Reviews) is on you, so it
  has no review phase. Its PR's row keeps the chip (what is in the way:
  conflict, ci, changes, review, ready), so the lane need not repeat it.
- A closed, unmerged PR is no phase: the task is open again.

### The PR chip's ladder and the merge queue (AUG-0158)

The chip is one rung of: draft, in review, changes, approved, checks
failing or pending, in the merge queue, merged, closed. First match:

| chip | tone | when |
| --- | --- | --- |
| `merged` | accent (purple, as the merged lane) | PR merged |
| `✗ closed` | muted | closed without merging |
| `✗ MQ` | error | in the queue, its entry `UNMERGEABLE` (about to be kicked) |
| `↠ MQ 3` | info | in the queue; the number is its place when GitHub gives one |
| `✗ out of MQ` | error | removed from the queue since its last commit |
| `✗ conflict`, `✗ ci`, `✗ changes` | error | what is in the way |
| `● ci` | warning | checks running |
| `draft` | muted | draft |
| `✓ approved` | success | approved |
| `● in review` | warning | review required |
| `✓ ci` | success | the rest |

The queue is read in the same batch query as the rest (`isInMergeQueue`,
`mergeQueueEntry { position state }`, the last
`ADDED/REMOVED_FROM_MERGE_QUEUE_EVENT`, the head commit's date), so a batch
of 25 still costs one GraphQL point. A removal is news until the next
commit: a push after it means the owner has answered it. Stored as
`pr_status.queue` (none, queued, failing, removed), `queue_position` and
`queue_reason`. The queue is still the review phase (no lane of its own);
the review lane's word says `in merge queue` or `out of merge queue`
instead of `PR in review`, and the Canvas's header says the place or why
it was removed.

### Ready for review vs merged (AUG-0113)

Ready is the agent's state, merged the task's phase. Merged outranks
ready: once the work landed, review is over and only closing is left
("merged, ready to close"), whatever the agent said. Ready outranks the
review and blocked phases: the agent is finished and the PR or blocker
is yours to look at. The two never show at once, and share one pill. Feedback outranks ready: a reviewer's answer
came after the agent said it was done.

### Merged (AUG-0099)

- New column `tasks.merged_at`. One lifecycle transition sets it,
  `workMerged(taskId, how)`, with a turn "merged (PR #12 / into main); ready
  to clean up". `mergeUndone(taskId)` clears it.
- Detection runs on the GitHub clock, and at an agent's turn end, for open
  tasks with a linked PR or a merged mark. Merged means the task's linked PR
  is merged on GitHub (squash and rebase merges included: GitHub says so),
  and nothing else. Git alone never says merged: a branch made from base
  with no commits is level with it, and reading that as landed once offered
  to clean up a worktree whose only copy of the work was uncommitted. No PR
  linked, or one open, a draft or closed unmerged: not merged.
- A mark with no merged PR behind it (no PR linked any more, or its task now
  points at a new open PR): `mergeUndone`, the task is open (or review)
  again. A PR linked but not read yet changes nothing. A revert in base is
  not detected; the owner reopens it with new work.
- Clean-up is the existing mark done (`d`): for a coding task it already
  kills the window and removes the worktree (`wt` keeps an unmerged branch,
  so a squash-merged one stays, and refuses a dirty worktree, which done
  reports as "worktree kept"). Nothing is cleaned without the
  owner's key; the merged turn says so.
- Done stays the owner's (or the agent's `done`). Merged never closes.

## 2. Agent state

Only meaningful while the task is open or later. Seven values (same count
as today):

| state | mark | word | means | from |
| --- | --- | --- | --- | --- |
| none | | | no agent was ever asked | |
| queued | ◌ | waiting to start | held for Start, or behind the pool limit | `holdForStart`, `queued` |
| working | spinner | agent working | a turn is running | `prompt` hook, a chat turn starts |
| idle | ◇ | agent idle | turn over, at its prompt, not asking | `stop` hook, no question |
| waiting | ◆ | waiting on you | needs your answer: a question, a permission, a choice | AskUserQuestion, permission notification, a turn that ends asking |
| stopped | ■ | agent stopped | not running; `s` resumes it | any session end |
| ready | ◈ | ready for review | finished; the result waits on you to review, push or close (or, if it closed the task, to read) | `riker-tools done`, a chat turn that answered |

A start in flight is not a state: it is the desk's (`desk.isStarting`), in
memory, from `s`, `move start` or a timer's resume until the start
answers. Meanwhile the row's mark is the spinner, its detail line
"starting agent…", and the Canvas
header says "starting the agent…". A second start in that time is refused
("already starting"); a timer due then hands its line to the window that
start makes. A failed start clears it, so `s` tries again, and one that
has not answered in two minutes lets go of the task.

### Changes

- **agentdone is renamed ready** (AUG-0113, value `ready`, migrated). An
  agent that ran `done` and left a statement ("committed 5199e4c, not
  pushed; yours to close") was neither waiting (it asked nothing) nor
  something to ignore: it is on you. Ready is that state, with its own
  mark, lane and pill. There is no separate "finished, nothing left"
  state: an agent that closes its own task leaves it done and ready until
  you read the result (`unread_result`), then the row leaves the rail.

- **blocked is renamed waiting** (`AgentState.waiting`, value `waiting`,
  migrated). The word "blocked" now means only blocked on another task.
- **saved merges into stopped** (AUG-0100). Both resume the same way, and
  the split was not reliable (`/exit` read as a crash). Why it ended goes in
  a new `sessions.end_reason` ("you stopped it", "you closed the task",
  "its window closed", "claude exited", "Riker restarted", "failed: ...");
  the Canvas and the row's sub line show it. Migrated: `saved` -> `stopped`.
- **idle is new** (AUG-0101). Turns are bracketed by explicit signals:
  - start: `prompt` hook (UserPromptSubmit; typed by you or delivered by
    Riker), any `tool` hook while not finished.
  - end: `stop` hook. It reads the last assistant message
    (`last_assistant_message` in the payload, else the transcript's tail):
    ending in a question is **waiting**, otherwise **idle**.
  - waiting: AskUserQuestion, a permission notification. Claude's idle
    notification ("waiting for your input", `notification_type:
    idle_prompt`) changes nothing: it is idle already.
- **Stale working is checked** (`core/turn-check.ts`, on the engine's
  reconcile clock): a tmux session working with no hook for 2 minutes is
  settled idle when claude's own `~/.claude/sessions/<pid>.json` says
  `idle` (an Esc interrupt fires no Stop). `busy` (a long test run) stays
  working. A window that is gone is stopped (reconcile, as today); at boot,
  `recoverAtBoot` as today.
- Chat agents (`claude -p`) have no idle: a turn ends finished or waiting.
- **Idle waiting on background** (RIKER-1050) is not a state: the agent
  is idle, and its task's `agent_background` counts the background shells
  (a build, a test run, a watcher started with `run_in_background`) its
  claude still has running. Claude runs each shell as its own child,
  `zsh -c source ~/.claude/shell-snapshots/...`; once a turn is over the
  only ones left are background ones, and claude wakes the agent when one
  ends. `core/background.ts` counts them from the process table at the
  `stop` hook and on the reconcile clock; any non-idle activity sets it
  back to 0. Background subagents run inside claude and are not counted.

### Transitions

```
none ──Start──> queued ──runs──> working <──prompt/tool── idle
                  │                │  │                    ^
                Stop               │  └──stop hook──────────┘ (no question)
                  v                │  └──stop hook / ask / permission──> waiting
               stopped <──end──────┤                                     │
                  │   (any session end, from any live state)   answer ───┘─> working
                  └──s (resume)──> working
working/idle/waiting ──riker-tools done──> ready (stays while it winds down:
                                          idle, waiting and the window closing
                                          leave it ready)
ready ──prompt (your new input) / s (restart)──> working
ready ──new work lands (triage)──> none   ready ──task closed (d)──> leaves the rail
any live ──task closed──> stopped
```

## 3. Rail grouping

### Lanes

A row's lane comes from both axes, first match wins. The order is the
rule: what needs you now, then what is moving, then where the work is,
then the agent at rest, then whose it is.

| # | lane | mark | tone | word | when |
| --- | --- | --- | --- | --- | --- |
| 1 | ready (done) | ◈ | success | ready: its agent closed it | done, closed by its agent, unread |
| 2 | later | ◷ | muted | for later | status later |
| 3 | waiting | ◆ | warning | agent waiting on you | agent waiting |
| 4 | approve | ↑ | success | ready to send | a draft waits for Send |
| 5 | working | spinner ◐ | info | agent working | agent working |
| 6 | queued | ◌ | muted | waiting to start | agent queued |
| 6b | background | ◔ | info | agent waiting on background | agent idle, `agent_background` > 0 |
| 7 | merged | `U+F419` (nf-oct-git_merge) or » | accent (purple) | merged, ready to close | phase merged |
| 8 | feedback | ✎ | warning | changes requested, review submitted, approved, with notes | phase feedback |
| 9 | ready | ◈ | success | ready: yours to close | agent ready, task open |
| 10 | review | ◎ | secondary | PR in review | phase review |
| 11 | blocked | ⊘ | muted | blocked by a task | phase blocked |
| 12 | idle | ◇ | secondary | agent idle | agent idle |
| 13 | stopped | ■ | muted | agent stopped | agent stopped |
| 14 | theirs | → | muted | waiting on them | `waiting_on` set |
| 15 | yours / asked | • / ? | text / primary | on you / asked you | the rest |

`saved` and the old `blocked` lane go. The legend reads `LANE_META`, so it
follows. A lane with a `nerdMark` shows it only where the font is a Nerd
Font (`laneMeta`, `core/glyphs.ts`: config `nerdFont`, else one installed),
and its plain `mark` elsewhere. A task's sub line reads its ref (the owner
names tasks by it, so it comes first and is never cut), its age and where
it came from (its project for a row out of its project): `RIKER-0123 3h
slack`. The lane is the row's bar and mark, never a word on the sub line.
What the mark cannot say is a line between the title and the sub line,
the detail (`useTaskWord`), in the lane's color with the title line's
bar beside it (the ref line keeps the priority's), drawn only when there
is one: a lane's plain word (`agent idle`,
`on you`) draws none, so most rows stay two lines. The rail's scroll
counts it (`rowsOf`). A Code Review row has no ref, ends its sub line
with the lane's word and draws no detail line.
A task's PRs are rows of their own under it, one step in, one line each
(`repo#N (chip)`), so the task's row wears none. A blocked row's detail
names its blockers (`blocked by AUG-0012`); a stopped one's says why it
ended when it failed or no next step is known; an action running on it says its stage (`guide: batches 3/5 done,
2 running`), a start in flight `starting agent…`, a slipped one
`slipped`; a waiting row's says its agent's question; a row at rest
(ready, in review, idle, stopped, or on someone) says the task's next step
(`next: merge PR 7`, `core/next-step.ts`), and with none known a ready row
says `yours to close` or `its agent closed it`; a working row whose task is
already merged says `merged, agent working` (working outranks merged: an
agent that landed its branch is often still writing its note). The selected
row carries its `▸` in the gutter left of the bar, never in place of
its mark, so the task you are on shows its lane move (AUG-0123).
The filter pills, the rail's only header, count ready rows (◈) next to
asks (◆), and so does a folded project row. The done
hook's "next" line on the task says "Ready for review: yours to close"
whenever the task stays open.

### Sections

Home, **Due**, **Wins**, System, Tasks, Code Reviews, For later. Code
Reviews lists only reviews whose PR is still open or a draft: once the PR
merges or closes, the task leaves the rail, open or done, and the Board
and go-to still reach it. Due lists each open task a timer fired on that the owner has not
opened since (`core/timers.ts`; its timer message is unread,
`store.ringingTimers`): a follow-up or schedule the owner or the Assistant
set, and every reminder. An agent's own follow-up wakes the agent and does
not ring (`ringsForOwner`). Opening the task on the Canvas
(or `x` on its Inbox row) reads it, and the row goes. Due sits right under
Home so a timer coming due is never below the fold. Due, then Wins, are
walked first (`WALKED`). The rail holds tasks and projects only:
messages and Advisor ideas are on the Board's Inbox tab (4), and `✉ N`
(open ideas plus messages triage could not place) says when one needs
you, at the right end of the rail's foot beside the connections. It is
not rail work, so it stays out of the pills. There is no other header:
the pills already count the work (AUG-0139).

### Filters

Nine pills, digits 1-9, `f` cycles, `0` clears. Lanes the owner reads as
one thing share a pill:

| key | pill | lanes |
| --- | --- | --- |
| 1 | asks ◆ | waiting |
| 2 | ready ◈ | ready, merged (on you: review it, or close it) |
| 3 | send ↑ | approve |
| 4 | working ◐ | working |
| 5 | idle ◇ | idle, background |
| 6 | stopped ■ | stopped, queued (not running: needs Start or Continue) |
| 7 | review ◎ | feedback, review (the PR loop) |
| 8 | open • | yours, asked |
| 9 | waiting → | blocked, theirs, later |

Omitted on purpose: done (never on the rail, except as an unread
ready (done), which is under ready). To fit nine pills in the rail's 46
columns, a pill is `mark+count` with one space between pills. While a
filter is on, a line under the pills names it in words (each lit pill's
`word`, then `0 all`), so a lit mark never has to be recalled.

A filter applies inside every section, Wins included. Project rows stay
when a task under them stays.

`F` turns the started filter on and off: only tasks whose agent has ever
been started stay. Started is an agent in a state only a run reaches
(working, idle, waiting, ready, stopped), or any session on record (a
task whose result was read is back at none, but it ran). A queued task
that never ran, and a task nobody's agent works, go. It has no pill: the
pills count, and filter within, what it leaves, and the line under them
says `started only (F)`.

## 4. Task tagging

Marks that change neither lifecycle nor agent state:

- **priority** (urgent, important): the lower bar's color, and a mark
  after the lane's, `!!` urgent or `!` important, in the same color, so
  priority never rests on color alone; urgent reddens the title. `!!`
  rather than `‼`, which some terminals draw as a wide emoji.
- **slipped** (derived): a theirs row quiet 3 days; red bar. Never for
  blocked.
- **project, goal**: the project chip, nesting under the project row.
- **a project's manager** (`core/manager.ts`, `managerMark` in
  `core/rail.ts`): a project row wears `✦` beside its name while its
  manager's session would resume (a turn ended within `chat.idleMinutes`),
  in the warning color when the manager asked something, the spinner while
  it works, and a muted `✧` once it sleeps past that (or was just made or
  promoted and has not run). Its sub line leads with `manager on`,
  `manager asks` or `manager working`. No manager, no mark: a project
  starts without one, and the owner's first line on its row makes it.
- **PR chip**: what is in the way on a PR, on that PR's row under its task.
  Shown in any lane.
- **Win** (AUG-0050), new:
  - Table `wins(day, task_id, pinned_at)`, primary key `(day, task_id)`;
    `day` is the owner's local date. At most 5 per day hold a slot,
    enforced in `desk.setWin`. One rule, `holdsWinSlot` in `core/rail.ts`,
    says which pins hold one: a done Win does, a dropped or system task
    does not. The rail, `setWin`, undo and the Wins tab's "more can be
    pinned" all count by it. A dropped Win keeps its row for the Wins
    tab. A dropped or system task cannot be pinned.
  - A dropped Win reopened after its slot was taken counts again, so the
    day can hold six. All six show, and a new pin is refused until the
    owner unpins enough to come back under five.
  - Key `w` on a task row toggles it: a Win already is unpinned, and a
    sixth is refused with "Today has 5 Wins: unpin one first". Move `win`
    (`--off yes` to unpin) for the Assistant. Not an agent move: Wins are
    the owner's focus.
  - A Win is listed under Wins and stays where it sits (its project, Code
    Reviews, For later): see **Listed twice** below. Under Wins it is not
    nested, and its sub line is only its ref and age (no project chip
    or channel: the row stays short), with its detail line as anywhere; in its project it wears
    `★`. It keeps
    its lane mark. A Win done today stays under Wins so the day's box shows
    progress (its only row: a done task has no other); the heading says
    `Wins (2/5)`, done of pinned.
  - Tomorrow the box is empty and yesterday's open Wins are back in their
    sections. Nothing carries over by itself: `t,w` on an earlier day's Win
    on the Board's Wins tab pins it for today again (`desk.carryWin`),
    when its task is still open and not pinned today; a done or dropped
    one is left as it came out, and with five today it says so.
  - The Board's Wins tab (1, the Board's first, AUG-0156, `core/wins-board.ts`,
    `components/wins-tab.tsx`) reads a day back: today on top, then
    yesterday; `h`/`l` a day earlier or later, `0` back to today.
    Everything reads newest first: days, rows (by their latest event or
    turn that day; quiet Wins last, latest pinned first) and each row's
    events, turns and moves. Each day
    lists its Wins with how they came out at the day's end (done, merged,
    dropped, for later, still open; today a still-open Win says its lane),
    then **Also done**: every other task closed, merged or finished by its
    agent that day, or talked over (your turns or its agent's), with the
    count of tasks made and moves asked. Enter opens a row in place (the
    day's events, last turns, moves naming it, PR and branch, agent time
    clipped to the day, spend); `t` goes to the task.
  - History is `task_events(task_id, kind, detail, at)`, written by SQLite
    triggers on `tasks` (made, done, dropped, later, reopened, merged,
    unmerged) and on `sessions.result` (finished), so every writer in every
    process is heard and a reopen no longer erases a close. A database from
    before it is backfilled once from `created_at`, `closed_at`, `merged_at`
    and session results. A day is its local midnights as an ISO range.

### Listed twice (AUG-0175)

A Win and a task a timer fired on show in two places: where the task
sits (its project's group in Tasks, Code Reviews, For later) and under
the Due or Wins heading; one that is both shows in each. The rows are one task:

- **Keys.** The task's own row keeps `t<id>`; a row under a heading is a
  copy (`copy: true`), keyed `t<id>@wins` or `t<id>@due`, so the
  cursor tells them apart. A task with no row of its own (a done Win) has
  its Wins row as its own, keyed `t<id>`. `baseKey` strips the `@`;
  `rowFor` finds a key's row (exact, else the task's own, else a copy).
- **Selection.** `selectedKey` is always the task's key, so the Canvas
  never changes when the cursor moves between its rows. `selectedRowKey`
  is the row standing for it: the cursor's, when it is on one of the
  task's rows, else its own row. That row gets `▸`; its other rows a dim
  `▹`. When a row goes (unpinned, opened, folded), the selection falls
  to the task's remaining row.
- **Counts.** Each heading counts its own members, copies included
  (Tasks counts the task in its project; Wins `done/pinned`). The filter pills, the Canvas's overview and the
  project's `open` count each task once (copies left out).
- **Look.** A copy is not nested and names its project (`◫ name`), with
  no PR rows under it; a row wears `★` (Win) only where its heading
  does not already say it. One line: the title is cut
  by the tags' width.
- **Walking.** Up, down, top and bottom pass every shown row, copies
  included. Next and back (`n`, `b`) stop at each task once, at its first
  row in walk order (a Win under Wins), and never on the selected task's
  other row (`walkableKeys`). Folding a project hides its rows, not the
  copies. Folds outlive a restart (`rail.folded` in `kv`, through the
  desk): a project archived or deleted since drops out, and a new one
  opens unfolded. Search, Go to and the Board list each task once, at its own row
  (the Board reads tasks, not the rail).
- The Wins tab (AUG-0156) reads `task_events` and `wins`, not the rail,
  so nothing there changes. Lanes are unchanged: a copy has its task's
  lane.

## Implementation order

Each step lands with tests (`freshHome()`, `fakeBrain()`) and keeps the
filter bar's contract (every lane has a pill or is listed as omitted).

1. **Agent states** (AUG-0100, AUG-0101): migrate blocked -> waiting and
   saved -> stopped, `sessions.end_reason`, idle from the stop hook,
   question check, idle notification ignored, stale-working check. Board:
   idle gets a column.
2. **Lanes and filters**: new lane order, nine pills, legend, sub lines.
3. **Pending PR** (AUG-0056): phase review from `pr_status`.
4. **Merged** (AUG-0099): `merged_at`, `workMerged` / `mergeUndone`, PR and
   local detection through the Mux.
5. **Blocked on task** (AUG-0018): `task_blockers`, `block_on` / `unblock`,
   `blockerResolved`.
6. **Wins** (AUG-0050): `wins`, `w`, `win` move, the Wins section.
