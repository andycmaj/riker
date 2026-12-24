# Talking to the Assistant from Slack

AUG-0102. The owner drives Riker away from the terminal by writing in a Slack
conversation only they are in. Riker hears each line as if it was typed in
Home, and posts the Assistant's answer back in that message's thread.

Code: `packages/slack/src/remote.ts` (what is heard, what is answered),
`packages/slack/src/remote-links.ts` (token and claude-mcp reads and posts),
`Engine.startRemote` / `pollRemote`.

## Which conversation

Either of these works:

- **Your self-DM** (the "you" DM in Slack). With a token, Riker finds it on its
  own (`conversations.open` with your own id). Under claude-mcp, put its id
  (`D...`) in `remote.channel`.
- **A private channel with only you in it.** Make it, leave it with one
  member, and put its id in `remote.channel`. It is easier to find on a phone
  than the self-DM, and it keeps Riker's answers apart from notes to self.

Riker checks the members on every read. If anyone else is in it, or it is a
public channel (anyone can join), it hears nothing and the status line says
why. Adding someone turns the remote off until they leave.

## Transport

Polling, the same as the triage poller, and on the same `slack.transport`:

- **token** (`SLACK_TOKEN`, a user token): `conversations.history` on the one
  conversation, `conversations.replies` on threads live in the last 24 hours
  (at most 10), every 15 s. Cheap: a few Web API calls per tick. Replies are
  `chat.postMessage` with `thread_ts`. Scopes: `im:history`, `im:read` (or
  `groups:history`, `groups:read` for a private channel), `chat:write`.
- **claude-mcp** (the claude.ai Slack connector): a second long-lived
  read-only `claude -p` session for this conversation alone, every 60 s
  (each read is a model turn). Replies go through the existing one-shot send
  call, whose only tool is the send tool.

Socket Mode and the Events API were set aside: both need a Slack app with a
bot and a public or tunnelled endpoint or an app-level token, and a bot is not
told about your self-DM. Polling one conversation is cheap and needs nothing
new.

Both links post as the owner, so a read sees Riker's answers under the owner's
own id. Every answer starts with `[riker]`, and Riker remembers the ts of what it
posted (token), so it never hears itself.

## What is heard

Only lines that pass every gate:

- the conversation is the owner's alone (above);
- written by the owner's own user id;
- not a bot or app message, no subtype (joins, edits, file shares), except
  a thread reply also sent to the channel;
- not empty, not starting with `[riker]`;
- newer than the moment the remote first listened: turning it on never
  replays an old "yes".

What is not heard is logged by ts and reason only; message text never reaches
the log.

## Routing

A heard line goes through `desk.say` to Home, author `you via Slack`, so it is
the owner talking to the Assistant: the same `claude -p` session, the same
tools (riker-tools and gh reads), the same rules (it never sends anything to
anyone, asks before anything that ends work). The transcript tells the
Assistant the line came from Slack, so it answers in a few short lines.

Home is one conversation, so a reply in a thread continues it, and so does a
new top-level message. The thread only says where the answer goes. The first
finished Assistant turn after the line is its answer; it is posted in the
line's thread (`**bold**` and headings turned into Slack's `*bold*`, cut at
3500 characters with a pointer to Home). A line heard while a turn was
running gets a turn of its own on the next tick. A line with no answer after
an hour gets a short "no answer" note.

## Confirmations

Code: `packages/slack/src/confirm.ts`, held through the Slack plugin's move guard (`confirmGuard`, which `runMove` in `core/moves.ts` asks).

An Assistant turn that answers a Slack line asks for moves as
`assistant via Slack` (`RIKER_ASKED_BY`), not `assistant`. From that asker,
`start`, `stop`, `done`, `ignore` and `project_archive` do not run: the
move answers "held for the owner's yes in Slack", and the hold is kept (kv
`slack.remote.confirm`) with the turn that asked for it. Every other move
runs as from the terminal.

When that turn's answer is posted, its holds are tied to the thread, and the
answer ends with "Reply *yes* in this thread to stop the agent on AUG-0012
(fix the flaky test). It lapses in 10 minutes."

The owner's next line in that thread answers it:

- **yes** (y, yes, ok, sure, do it, go ahead, the whole line): the move
  runs as the owner's (`you via Slack`), its result is posted in the thread,
  and Home gets a note. The Assistant does not get a turn.
- **no** (n, no, cancel, never mind): nothing runs; "Left as is" is posted.
- **anything else**: the hold is dropped, and the line goes to the Assistant
  as usual.

A top-level yes or no counts when exactly one hold waits, since threads are
easy to miss on a phone. A hold lapses 10 minutes after it was asked for; a
yes after that is an ordinary line. The model cannot confirm for the owner:
only a line the remote hears from the owner's own id in their own
conversation runs a held move.

## Notifications

`remote.notify` (none by default) lists the news to post: `"finished"`,
`"waiting"`, `"feedback"`, `"checks"`. Each tick compares every task with
the last look and posts what changed. The first look only takes stock, and
so does the first look after a PR kind is turned on. Nothing here calls a
model: a tick reads Riker's own rows.

- **finished**: a coding agent's work is ready for review, or an agent
  closed its task. A chat task is ready after every turn, which is no news
  when the owner is the one talking to it, so it is not posted.
- **waiting**: any agent is waiting for the owner, with what it asked.
- **feedback**: a review that is not handled waits on a PR the task works
  on (the rail's "feedback on your PR").
- **checks**: the checks of an open PR the task works on began to fail.

Work the owner closed is never posted.

### One thread per task

A task's first notification is a top-level post. Each later one goes in
that post's thread and is also sent to the conversation, so it shows at
the top level too. A task keeps its thread while it is open. A notification
brings the thread back to life, and its replies are read again.

### Replies in a task's thread

A reply in a task's thread goes to that task's own agent, as the owner's
line (`you via Slack`), not to Home:

- In a chat task, the line runs a turn, and the turn's answer is posted in
  the thread.
- In a coding task with a live window, the line is typed into the agent.
  Its answer is the last thing it said, posted once a hook fired after the
  line and its turn is over (it rests, asks, finished or ended).
- In a coding task with no window, the line waits in its chat until the
  agent starts, and the thread says so.

While a line waits for its answer, the task's finished and waiting
notifications are not posted: the answer says what the agent did. A line
with no answer after an hour gets a short note.

The Assistant's holds (start, stop, done, ignore, project_archive) do not
apply in a task's thread, because the line goes to the agent, not to the
Assistant. A reply in the thread of a task that is closed goes to Home as
`(About RIKER-12) <line>`, so the Assistant reads that task in.

Notification threads are read for replies like answer threads (24 hours
since the last line, at most 10 live threads). Under claude-mcp, a thread
needs the send call to report the posted ts, and a reply in a thread is not
also sent to the conversation.

Posts that must go out (confirmation results, notifications) sit in an
outbox in the remote's state until Slack takes them.

## Setup

`~/.riker/config.json`:

```json
{
  "remote": {
    "enabled": true,
    "channel": "D0123ABCD",
    "notify": ["finished", "waiting", "feedback", "checks"]
  }
}
```

- `enabled`: off by default. Turning it on needs a restart of Riker; turning
  it off takes effect on the next tick.
- `channel`: the self-DM or private channel. Optional with a token.
- `pollSeconds`: 15 with a token, 60 under claude-mcp.
- `notify`: which notifications to post (`finished`, `waiting`, `feedback`,
  `checks`); none by default.

It is separate from `slack.enabled`: the triage poller can stay off (the
owner's JOB doc keeps it off for now) while the remote runs. When both run,
the triage poller drops anything from the remote's conversation.

Status shows as `remote` on the connector line once it is turned on, and in
the status dialog. When Slack cannot be reached, or the conversation is not
private, the status is an error with the reason, nothing is lost (the cursor
does not move, an unposted answer waits), and the next tick tries again.

## Tokens

- `slackApi` logs only the method and status.
- `claudeEnv` drops `SLACK_TOKEN`, so no agent's shell (coding, chat, the
  Assistant) sees it. A token kept in `config.json` is still a file an agent
  could read: keep it in `SLACK_TOKEN`.
- Nothing about the token goes into a prompt.

## Limits under claude-mcp

The members and the author ids come from the reader model's answer, not from
the API, so the per-message gates are a second line there; the first is that
the owner picked a conversation only they can write in. The send call is told
the channel and the exact text; an answer that quotes hostile text from a task
could in principle try to talk that call into posting elsewhere. The token
link has neither limit.
