# GitHub issues: in, and both ways

## What comes in now

Two feeds, one thread per issue (`github:<owner/repo>#<n>`):

- **Notifications** (`@riker/github` `ingest.ts`, participating only): an
  issue assigned to you (`assign`), one that mentions you (`mention`,
  `team_mention`), one you opened (`author`) or commented on (`comment`),
  and its state changes. `assign` and `mention` escalate to a task by
  default (`triage.escalate.github`); the rest wait in the Inbox.
- **Watched repos** (`issues.ts`, config `github.watch: ["owner/repo"]`):
  every new issue and new issue comment in those repos that the
  notifications would not bring. Two REST calls a repo a poll, each repo
  with its own cursor in `kv` (`github.watch.since.<repo>`), starting a day
  back. An issue you take part in (author, assignee, an `@you` in it or in
  the comment, or a notification already on its thread) is skipped, so an
  event is never in the Inbox twice. Pull requests, edits and closes make
  no message. They reach triage as reason `watched`: the model judges each
  (one call per new issue or comment, unless an open task on the thread
  takes it first, which costs nothing), and work waits in the Inbox unless
  `triage.escalate.github` lists `watched`.

A task made from an issue owns its thread, so every later comment on it
attaches to the task (rule `same thread`) with no model call.

## Both ways: a proposal

What exists already does half of it: an issue becomes a task, and the
task hears the issue's comments. What is missing is a task becoming an
issue, and closing on either side.

### Task to issue

A new draft kind, `github_issue` (`@riker/github` `draft.ts` beside
`github_comment`): built from a task, its title and a body the model
words from the task's summary and brief, sent with `gh issue create`
through the client (so the gate covers it). It is a draft because it
publishes: the owner reads and edits it, and nothing is filed without
their Send. On send, the task gets the issue's thread
(`store.linkThread(task, "github:<repo>#<n>")`) and a link, so the
issue's comments come back to the task like any other thread.

Asked for by the owner (a key and palette entry on a task, and a move,
`issue <ref> [--repo owner/repo]`, for the Assistant) on any task. The
repo is the task's repo, else its project's one repo, else the move asks
(`needs repo`), like a coding Start. The desk method wraps itself in
`cannot` (it writes outside Riker).

GitHub does not notify you of your own issue, and the watched poll skips
issues you opened, so filing one makes no second task. Anything that did
come back would be `from_me`, which the `own message` rule files without
a model; on an open task it also tells the agent the owner wrote, which
the send would rather skip for the issue's own body.

### Closing

- **The issue closes on GitHub.** The notifications carry a
  `state_change` for an issue you take part in; the watched poll would
  read `closed_at` the same way. Proposal: a message on the task's thread
  that says so (it attaches with no model), and the task stays as it is.
  Closing the task is the owner's say, as a project goal is.
- **The task is done in Riker.** Proposal: when a task with a linked
  issue closes, a draft offers to close the issue too (a comment and
  `gh issue close`), sent only on the owner's word.

### Mirroring a whole project

Later, and only if on-demand filing is not enough: a project names a
repo it mirrors (`projects.issue_repo`), and every task made in it gets a
`github_issue` draft on creation. Still a draft each, never filed by
itself.

### Open questions for the owner

1. On demand only (a key and a move), or a project that mirrors every
   task as above?
2. An issue closed on GitHub: a note on the task (proposed), or close the
   task too?
3. A task done in Riker: a draft that closes its issue (proposed), close
   it without asking, or leave the issue alone?
