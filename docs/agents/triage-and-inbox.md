# Triage and the Inbox

How a message goes from a poller to a task or the Inbox. `core/x.ts` means
`packages/core/src/x.ts`.

- **`messages` is the inbox** (`@riker/triage` `worker.ts`): each row has a
  `state` (`new | triaging | done | failed`), `attempts` and `next_at`.
  Pollers only insert and then save their cursor; the engine's one worker
  (`triageInbox`, calling the plugin's `Triage.next`) claims due rows oldest first, resets stale claims at
  start, retries a failed model call on `TRIAGE_RETRY` (a `Schedule`) up
  to `TRIAGE_MAX_ATTEMPTS`, then leaves it on the Inbox tab. A burst on one
  thread (rows within `BATCH_WINDOW_MS`) is one chain run on the latest,
  carrying all their text; the earlier rows follow it (rule `batch`).
  Ask a row's state, never its `reason` string.
- **Triage is a chain of rules** (`TRIAGE_RULES` in `@riker/triage` `triage.ts`): each
  returns `ok(outcome)` to claim a message or `pass(why)` to hand it on
  (`core/result.ts`), in the order listed, and `runChain` runs them. Gates
  come first; the rules after them read the model's verdict, asked at most
  once. Only a message `triage.escalate` names (the `escalation` rule)
  reaches `new task`; other work is held in the Inbox for the owner's `m`.
  A new rule is one entry in that list. Rules get config as a value
  (`TriageDeps`, from the engine per message). Noise patterns live in
  `config.triage.noise`; the `noise` move (the owner's and the Assistant's)
  appends one through the desk, and the next message reads it. Every run
  is recorded (`triage_runs`, one `triage_steps` row per rule tried, and
  a `project` step when a new task is filed under a project: its repo's
  one project, else the one the model named). A pull request review is
  coding, on the PR's repo and `pr:N`, with a guided Plannotator review as
  its brief: the `review ask` rule always makes one when a PR requests a
  review of, or tags, the owner or a team they watch (`watchedTeams`: the ones
  their account is `member_of` but `triage.ignoreTeams`, and
  `triage.reviewTeams`; who was asked is read at ingest, a tagged team
  from the comment); the
  `slack review ask` rule always makes one when a Slack DM, or a message
  tagging the owner, mentions exactly one PR (`store.mentionedBy` over it
  and the messages it carries; whatever the model says); and a
  review the model finds elsewhere (`review_pr`) becomes one too. One task per PR: a later ask
  from either side joins it. A PR that asks or tags only teams they do
  not watch is filed FYI with no model (`others' review`). An
  unmapped repo is said on the task, never guessed; Start asks.
- **The Inbox is the Board's tab 4** (`core/inbox.ts`,
  `components/inbox-tab.tsx`): every message triage saw and every Advisor
  idea, newest first, with the chain that routed it. Every inbox and
  triage action lives there; the rail holds tasks and projects only. A row
  older than config `inbox.expireDays` is archived (`archived_at` on
  `messages` and `ideas`, by the engine's sweep at start and hourly):
  only the `archived` filter shows it, and nothing is deleted, since
  tasks, turns, triage runs and edges read those rows.
