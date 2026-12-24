# Riker

Your first officer, in a terminal. It triages GitHub and Slack and drafts your
replies, but that is only part of the job: it also runs your crew of Claude
agents, starting and stopping them, tracking tasks, projects and worktrees, and
keeping the work moving.

Docs: [how Riker is built](https://andycmaj.github.io/riker/architecture.html)
(the architecture walkthrough) and [every key](https://andycmaj.github.io/riker/keyboard.html).

## Try it

```sh
mise use -g github:andycmaj/riker   # the binary from the latest release
riker --demo        # a fictional morning: no network, no AI, nothing sends
```

From a checkout, run `bun install`, then `bun run demo`.

The demo runs the real interface on sample GitHub and Slack work. The brain
(the model that Riker asks) answers with canned lines. Send says that it is
the demo. A coding agent is a small fake that fires the same hooks as real
Claude Code. Each run starts from a new scratch home.

## What it looks like

All of these screenshots show the demo's fictional morning (`bun run demo`).

### Home

![Riker's Home: the rail of tasks grouped as Home, Wins and Tasks on the left, the Assistant's chat box on the right](docs/screenshots/home.png)

Home is the Assistant. The rail on the left holds everything that waits on
you, grouped by what it needs. You can ask the Assistant about any work. You
can also tell it to make, move, start or close things.

### A task

![A coding task on the Canvas: its source GitHub issue, the PR's failing checks, the coding agent's report and a drafted close-out comment](docs/screenshots/task.png)

The selected row opens on the Canvas. The Canvas is the main pane. It shows
where the task came from, its PR's checks and reviews, and the reply that
Riker drafted. It has three tabs (`1` to `3`):

- The brief tab holds the task's brief.
- The notes tab holds what its agent posted on the handoff board, and what
  other agents left for it.
- The updates tab holds what came in and what the agent did.

`o s` reads the task's story and every link that it holds. `t i` lists its
fields.

### Send

![The send dialog: it shows the exact comment that Riker posts to the GitHub issue](docs/screenshots/send.png)

Nothing goes out until you approve it. `d y` shows the exact words and where
they go. `n` or `esc` cancels.

### A review request

![A pull request review task: the brief for a guided Plannotator review and the review request it came from](docs/screenshots/review.png)

A PR that asks for your review becomes a coding task. Its brief is a guided
Plannotator review. Riker holds the task until you press Start.

### A project

![A project on the Canvas: its repo, its tmux session and its two open tasks](docs/screenshots/project.png)

Tasks on one repo sit under their project. The project carries a brief, goals
and its own tmux session for the agents.

### The Board

![The Board's Columns tab: tasks sorted into agent working, waiting on you, agent idle, not running and ready for review](docs/screenshots/board-columns.png)

`g v` switches to the Board, Riker's second view. Its Columns tab sorts every
task by what its agent is doing.

### The Inbox

![The Board's Inbox tab: every GitHub and Slack message triage saw and every Advisor idea, with what each became](docs/screenshots/board-inbox.png)

The Inbox lists every message that triage saw. The newest message is first.
Each row says what the message became: a task, an FYI, or held for you. After
`inbox.expireDays`, a row moves to the archived filter.

## Run it for real

You need these tools:

- [bun](https://bun.sh), from a checkout only
- the [`claude`](https://docs.claude.com/en/docs/claude-code) CLI, logged in
- [`gh`](https://cli.github.com/), logged in
- [tmux](https://github.com/tmux/tmux) 3.3a or newer (3.7 for live updates)
- [worktrunk](https://worktrunk.dev) (`wt`), for coding tasks

```sh
export SLACK_TOKEN=xoxp-...   # optional: a Slack *user* token
riker                         # the release binary; from a checkout: bun dev
```

- GitHub uses your `gh` login. The inbox is your participating
  notifications: review requests, mentions, assignments, and comments on
  threads that you are part of. Riker never marks a notification as read.
- Slack has three transports (ways to reach Slack). `slack.transport` picks
  one:
  - `token` (the default) uses a Slack _user_ token in `SLACK_TOKEN`, so
    replies go back as you. It needs these scopes:
    `im:read mpim:read im:history mpim:history channels:history groups:history users:read chat:write`,
    plus `search:read` for mentions outside DMs.
    - To get a token:
      1. At <https://api.slack.com/apps>, click *Create New App*, then *From
         a manifest*.
      2. Pick the workspace and paste
         [`docs/slack-app-manifest.json`](docs/slack-app-manifest.json).
         The manifest holds the scopes above, and the Slack remote's
         `im:write`, `groups:read` and `channels:read` (see below). Some
         workspaces need an admin to approve the app.
      3. Click *Install to Workspace*. Then copy the *User OAuth Token*
         (`xoxp-...`) from *OAuth & Permissions*.
      4. Export it as `SLACK_TOKEN` where riker starts, for example in your
         shell profile. Riker keeps it out of every agent's environment.
         `slack.token` in `config.json` also works, but agents can read
         that file.
    - To move from `claude-mcp` to `token`:
      1. Run `bun packages/slack/script/compare-transports.ts [--hours 6]`.
         It polls both ways over the same window. It lists each message
         that only one way found, or that the two ways read differently. It
         writes nothing.
      2. Set `slack.transport` to `token`.
      3. Remove the `slack.pollSeconds` and `remote.pollSeconds` values
         that you set for claude-mcp. A value that you write wins over the
         token defaults (60s and 15s). A more frequent token poll costs
         nothing.
      4. Restart riker.
    - With `token`, polling costs no model calls. Under `claude-mcp`, every
      poll and every remote read is one model call. That is about 1,900
      haiku turns a day with the remote on.
  - `claude-mcp` is for use without a token. Riker runs a long-lived
    `claude -p` with a Slack MCP server, such as the Slack connector that
    you added on claude.ai. At each poll, Riker asks it for new messages as
    JSON.
    - That reading session gets the Slack _read_ tools only. Every write tool is
      denied, so text inside a message has nothing to post with.
    - Each Send is a separate one-shot call whose only tool is the send tool
      and whose only input is your approved words.
    - Every poll is a model turn, on haiku by default. `slack.model` sets the
      model. Riker also reads `brain.slackModel` from an older file. For
      this reason, it polls every 180s. `slack.pollSeconds` changes that.
    - If the server's name does not contain "slack", set `slack.mcpServer`
      to pick it.
  - `mcp` (Riker as a direct MCP client of a local Slack MCP server) is
    reserved and not built. If you select it, the status line says so.

Riker keeps its state in `~/.riker` (`RIKER_HOME` overrides it): `riker.db`
(SQLite), `config.json`, `docs/`, and each general agent's scratch folder
under `work/`.

`docs/` holds the brain docs: the files that shape the prompts. Riker seeds
them from this repo's `packages/core/defaults/`. There are three groups:

- Your docs are `PERSONA.md` (red lines, and how Riker speaks to you),
  `JOB.md` and `STYLE.md`. They start as templates. A short interview with
  the Assistant drafts them. Riker offers the interview once, as a System
  task (a task where Riker asks you to decide). You can ask the Assistant to
  onboard you at any time.
- The shipped docs are `TRIAGE.md`, `ASSISTANT.md` and `CODING.md`. Riker
  updates them while you leave them alone. After you edit one, Riker never
  writes it again. Instead, a new shipped version becomes a System task.
  There, `y d` shows the diff in revdiff, `y y` takes it, and `y n` keeps
  yours.
- `LEARNED.md` writes itself (see below). Lessons that leave it go to
  `LEARNED.archive.md`, which no prompt reads.

Riker merges nothing and keeps no history. Before Riker writes over a doc, it
copies the old file to `docs/.trash/` and keeps it there for 30 days. Each
doc has a character budget. `r d` shows the sizes, and `docBudgets` in
`config.json` overrides the budgets. If a doc is over its budget, the Advisor
(a daily model pass over your work) proposes a shorter one. If a doc is over
twice its budget, prompts cut it with a note.

`docs/examples/` holds filled-in docs to copy from.

### Configuration

The configuration file is `~/.riker/config.json`. To edit it from any view,
open the palette (`:`), press `tab` for All, and pick _Edit config_. The file
opens in `$EDITOR` on the Canvas. When the editor closes, Riker goes back to
Home and uses the new values. It names the changed keys that need a restart.
If the file is not valid JSON, Riker says so and keeps the last configuration
that it read.

Every key is optional. The
`github`, `slack` and `remote` keys belong to their plugins (`@riker/github`,
`@riker/slack`). Each plugin reads its own defaults under what you write:

```json
{
  "repos": { "northwind/ledger": "/Users/me/src/ledger" },
  "github": {
    "pollSeconds": 120,
    "mergeMethod": "squash"
  },
  "slack": {
    "transport": "token",
    "pollSeconds": 60,
    "channels": ["C0123ABC"],
    "model": "haiku"
  },
  "brain": {
    "triageModel": "haiku",
    "agentModel": "sonnet",
    "assistantModel": "sonnet",
    "assistantSimpleModel": "haiku",
    "assistantEffort": "",
    "projectManagerModel": "sonnet",
    "schedulerModel": "haiku"
  },
  "opener": "open",
  "maxActiveAgents": 4,
  "spend": { "capEnabled": true, "dailyUsd": 25 },
  "chat": { "idleMinutes": 55, "homeMaxTokens": 60000 },
  "runtime": { "general": "claude", "models": { "codex": "" } },
  "inbox": { "expireDays": 14 },
  "forwardReviews": { "enabled": false },
  "worktreeCommand": "wt -C {repo_path} switch {create} {branch} --no-cd --format json -y",
  "autostart": true,
  "learning": true,
  "triage": {
    "escalate": {
      "github": ["assign", "mention", "review_requested"],
      "slack": ["dm", "mention"]
    },
    "reviewTeams": ["northwind/payments"]
  },
  "theme": "default",
  "log": { "enabled": false, "level": "info" },
  "capabilities": {
    "grants": { "general": ["slack.read", "docs.read", "notion.read"], "assistant": ["slack.read", "notion.read"], "manager": ["slack.read", "notion.read"] }
  }
}
```

`repos` maps a repository to its local checkout. Riker also reads
`github.repos` from an older file. A coding task gets a worktree of that
checkout. If a repo is not mapped, Riker asks for its path the first time.

A pull request can ask for a review of you, or of a team that you watch. It
can also tag you or one of those teams in a comment. Either way, it always
becomes a coding task on the PR's branch (`pr:N`). The task's brief is a
guided Plannotator review. Other review asks that the triage model finds also
become coding tasks.

The teams that you watch are the ones that GitHub says you are in, read once
a run, plus any in `triage.reviewTeams`. An entry there is `org/team-slug`,
or a bare slug for any org. Riker also reads `github.reviewTeams` from an
older file. `triage.ignoreTeams` leaves out teams that you are in whose asks
are not yours, such as an org-wide team that every PR asks.

`worktreeCommand` makes the worktree. Riker fills in `{repo_path}`,
`{create}` (`-c` for a new branch) and `{branch}`. The command must print
wt's JSON or a path on its last line. You can swap in your own alias, or add
`--no-hooks`.

Some worktrees are made only to be read: a review start, or the checkout that
an action like the guide makes. For these, Riker adds `--no-hooks` to a
`wt ... switch` command, or sets `RIKER_SKIP_HOOKS=1` for a command of your
own. Installing dependencies is most of the minute that a worktree can take.
If a coding start later works in that worktree, it runs `wt hook pre-start`
there first.

`tmuxSocket` puts agents on a private tmux server (`-L`). If it is unset,
agents use your default server. `slack.channels` lists channels where Riker
triages every message. Anywhere else, Riker triages only DMs and mentions of
you.

`opener` opens links and the files that an agent made. It is a command or an
argv array, and Riker appends the target. It defaults to `open` on macOS,
`wslview` on WSL and `xdg-open` on Linux.

`spend` caps what Riker's own model calls cost in a day. That covers triage,
the Assistant, general agents, the Advisor and the Slack reader. It does not
count coding agents in tmux. After today's total reaches `dailyUsd`, chat
turns that Riker starts by itself wait, with the reason on the task. The
Advisor also skips its run. A turn that you start, or type to, still runs.

`capEnabled: false` turns the cap off. Riker records spend either way. The
sidebar's status line shows today's total. The Board's Cost tab (`6`) and
`riker-tools spend` break it down by role, task and day.

`chat` limits the sessions that chat turns resume. The prompt cache lasts an
hour. If a session last answered more than `idleMinutes` ago, the next turn
starts a new session that reads the conversation back. That costs less than
writing the whole old session to the cache again. Home also starts over after
its context passes `homeMaxTokens`. `0` turns either limit off.

`forwardReviews` hands new reviews and comments on a task's PR to that task's
agent without a key from you. It is off by default. A project can differ:
`p f` turns it on or off, and `move forward_reviews web --to default` goes
back to this value. If the agent stopped, Riker resumes it, and that costs
money. An agent that never ran keeps the text until you start it.

Reviews, PR comments, thread replies and bot reviews all go, each one once.
Bots in `github.reviewBotsIgnore` are left out. Riker does not forward an
approval, a review whose threads are all resolved, or text from a person with
no role in the repository. You can still send those with a key.

`runtime` picks what a general task's chat turns run on. `general` is the
default for every general task: `claude`, or `codex` once you have run
`riker configure codex` (Riker's own Codex home, signed in once). One task
can differ: `move runtime RIKER-0012 --to codex`, and `--to default` puts it
back. `models` names the model per runtime, since `brain.agentModel` is a
claude model; empty lets that runtime pick its own. A task stays on claude
when the general role is granted a connector or a plugin, which only claude
loads, and its turn says so. Home, project managers and coding agents always
run on claude.

`inbox.expireDays` is how long a message or Advisor idea stays in the Inbox.
Riker counts from its arrival, whatever it led to. After that, Riker archives
the row, and the Inbox's `archived` filter still shows it. Riker deletes
nothing, so a task keeps its thread and messages. Riker sweeps at start and
every hour. `0` keeps everything in the Inbox.

`brain.assistantSimpleModel` answers some Home lines on a cheaper model: a
line that is one short move or lookup. Examples are "start RIKER-0012",
"what is waiting?" and "make a task called ...". It is haiku by default, and
`""` turns it off. A session keeps the model that it started on, because the
prompt cache is per model. So the cheaper model starts only with a new
session. After it, a line that needs `assistantModel` starts another session.

`brain.assistantEffort` is claude's `--effort` (`low`, `medium`, `high`,
`xhigh`, `max`) for Home turns on `assistantModel`. Empty means claude's
default. A lower effort answers sooner, because it thinks less before each
step. The effort level is part of the cached prefix. A change costs one cache
miss on the session that it reaches.

`brain.projectManagerModel` is the model that a project's manager (an agent
that oversees one project) runs on. If it is unset, the manager uses
`assistantModel`. A manager's session also keeps its model. If you change it,
each manager starts a new session at its next turn.

`brain.schedulerModel` (haiku by default) reads a timer's new time from your
own words on the Board's Timers tab (`T,n` sets a new one, `T,e` changes
one: "tomorrow after lunch", "every weekday at 9") and from
`move retime --when`. Words Riker reads itself
("3h", "weekdays 09:00") never reach it, and the tab says what it read back
for your yes before anything moves.

`triage.escalate` says what else can become a task without you. On GitHub,
that is the listed notification reasons (by default, assigned to you, a
mention of you, and a review requested of you). A review requested only of a
team, or an `@org/team` tag, counts only for a team that you watch. On Slack,
it is a DM to you or a message that mentions you. Riker holds any other work
that the model finds in the Inbox as "needs you". There, `i m` makes the task
that the model's verdict describes.

Riker keeps a record of the people that it sees. Each GitHub login, team and
Slack user that a message or a PR names is an account. One person can have
several accounts. Your own accounts (your gh login and Slack user) are you
from the start.

Riker links a Slack account and a GitHub account with the same email by
itself. That needs the Slack token's `users:read.email` scope. Without that
scope, Riker reads no emails. If two accounts only share a name, Riker asks
you on a System task ("Same person? ..."). There, `y y` links them, and
`y n` keeps them apart for good. No model and no agent links anyone.

`@jane` in search finds what any of Jane's accounts wrote on. Briefs name the
people on a task's PRs and threads. `riker-tools people` and
`riker-tools person <who>` show them. All of it stays in `riker.db`.

### Talk to the Assistant from Slack

You can write to Riker from your phone, or from any Slack client. Your
messages in one Slack conversation go to Home, the same as lines that you
type there. The Assistant answers in the message's thread. This feature, the
Slack remote, is off until you turn it on. It is separate from the Slack
inbox, so `slack.enabled` can stay off.

1. Pick the conversation. It must have only you in it. Use your self-DM (the
   DM with yourself), or a private channel that you make and leave with one
   member. A private channel is easier to find on a phone. It also keeps
   Riker apart from your notes to self.

   Riker checks the members on every read. If anyone joins, or the channel is
   public, Riker hears nothing and the status line says why.
2. Get its id. In Slack, right-click the conversation in the sidebar, then
   click *Copy link*. The id is the last part of the link (`D…` for the
   self-DM, `C…` for a channel). With a token, you can skip this step for the
   self-DM, because Riker finds it.
3. Make sure that Riker can reach Slack through the transport that
   `slack.transport` names:
   - `claude-mcp`: make sure that the Slack connector on claude.ai works in
     `claude`. You must have the id from step 2. Each read is a short model
     turn, so Riker checks every 60s.
   - `token`: `SLACK_TOKEN` also needs `im:write` (to find the self-DM) and
     `groups:read` (for a private channel). Riker checks every 15s.
4. Turn it on in `~/.riker/config.json`, then restart riker:

   ```json
   {
     "remote": {
       "enabled": true,
       "channel": "D0123ABCD",
       "notify": ["finished", "waiting"]
     }
   }
   ```

   `notify` is optional. With `finished`, Riker posts after a coding agent's
   work is ready, or after an agent closes its task. With `waiting`, Riker
   posts each time an agent waits on you, with its question. A reply under a
   notification is about that task. `pollSeconds` overrides how often Riker
   checks.
5. Check it. `remote` shows on the connector line, and in `r c`
   (connections). Write "what is running?" in the conversation. The answer
   comes back in its thread within a check or two. It starts with `[riker]`.

What to expect:

- The Assistant has the same tools and limits as in Home. It never sends
  anything to anyone. Its answers are short. Riker cuts a long answer and
  puts the rest in Home.
- `start`, `stop`, `done`, `ignore` and `project_archive` wait for you.
  The answer ends with "Reply *yes* in this thread to …". `yes` runs it,
  `no` leaves it, and anything else drops it and goes to the Assistant. The
  request lapses after 10 minutes.
- Riker hears only your own messages, written after you turned it on. It
  never hears bots or its own `[riker]` answers. Riker never logs message
  text.
- When Slack is unreachable, nothing is lost: answers wait and go out on a
  later check.
- To turn it off, set `"enabled": false`. That takes effect on the next
  check.

The design and its limits are in [`docs/slack-remote.md`](docs/slack-remote.md).

### Capabilities

Agents and the Home assistant get no connector tools (tools from claude.ai
connectors) unless you grant them. `capabilities.grants` lists, per role
(`general` for agents, `assistant` for Home, `manager` for a project's
manager), the capabilities that the role can use.
No role inherits another's: a manager gets only what `manager` lists, so list
there every capability managers need (reads too):

- `slack.read`: read and search Slack through the claude.ai Slack connector
  (threads, channels, canvases, files, lists, profiles, search)
- `docs.read`: read, export and query Claude Docs (`read`, `query`,
  `export`, `guide`)
- `docs.write`: make and edit Claude Docs (`batch`, `create`, `update`, plus
  the reads above). Off unless you grant it. `delete` is left out. To allow
  it, list it in `capabilities.tools["docs.write"]` with the other tools.
- `notion.read`: fetch and search Notion pages and read their comments, through
  the claude.ai Notion connector
- `notion.write`: make and edit Notion pages and comment on them
  (`notion-create-pages`, `notion-update-page`, `notion-create-comment`, plus
  the reads above). Off unless you grant it. Riker never allows deleting,
  moving, duplicating or restoring pages. You can add `notion-update-comment`
  in `capabilities.tools["notion.write"]`.
- `linear.read`: read Linear issues, their comments and documents
  (`get_issue`, `list_issues`, `list_comments`, `get_document`), through
  a Linear connector on server `claude_ai_Linear`. If your connector has
  other names, set `capabilities.servers["linear.read"]` and
  `capabilities.tools["linear.read"]`.

So to let task agents make docs (an artifact linked to the task) and the
Assistant read them:

```json
"capabilities": {
  "grants": { "general": ["docs.write"], "assistant": ["docs.read"] }
}
```

To let project managers push notes, specs and status into Notion, and no
one else (`notion.write` brings the Notion reads with it):

```json
"capabilities": {
  "grants": {
    "assistant": ["slack.read", "notion.read"],
    "manager": ["slack.read", "notion.write"]
  }
}
```

The change applies on the next turn, with no restart. With `docs.write`, an
agent makes the doc's skeleton first, then fills its sections. Riker links the
doc to the task by itself. The Assistant links one with `move link`. A doc's
contents stay in the doc and the task's thread.

Sessions run with `--permission-mode dontAsk`, so Riker denies any tool that
is not granted, without a prompt. A denied connector call shows under the
turn, with the grant that allows it:

```
to allow mcp__claude_ai_Claude_Docs__batch: add "docs.write" to capabilities.grants.general in ~/.riker/config.json
```

Riker tells every agent where grants live, so an agent that you ask how to
enable one gives this answer.

`docs.write` and `notion.write` are the only write capabilities. No
capability sends, drafts, schedules or reacts in Slack, and none deletes or
moves Notion pages. A send is only ever your press.

`capabilities.servers` maps a capability to an MCP server name, for example
`"slack.read": "slack"`. `capabilities.tools` maps a capability to bare tool
names. Both override the built-in mapping, for example to point at a
different Slack server. These overrides still fail closed: they deny what is
not clear. An unknown capability grants nothing. Riker drops a tool name that
looks like a write (send, post, update, delete, add, …). It also drops a name
that is not a plain name, such as a glob. Each drop puts a warning in the
log.

There are two exceptions. `docs.write` keeps its own Docs writes, only on the
Claude Docs connector, and an override can narrow them or add `delete`.
`notion.write` keeps its own page and comment writes, only on the Notion
connector, and an override can narrow them or add `notion-update-comment`.
Neither can add another write. The mapping lives in
`packages/core/src/capabilities.ts`.

A capability can also be a Claude Code plugin, which gives a headless role
(one that runs `claude -p`, with no terminal) that plugin's skills. Coding
agents load your own Claude Code configuration, so they already have every
plugin you enabled. `capabilities.plugins` names a capability and
the plugin it loads: `name@marketplace`, a bare plugin name, or an absolute
folder. Then you grant that capability to roles in `capabilities.grants`, as
with a connector. So to give the Assistant and task agents the skills of the
simple-english plugin:

```json
"capabilities": {
  "plugins": { "writing": "simple-english@simple-english" },
  "grants": {
    "general": ["docs.write", "writing"],
    "assistant": ["slack.read", "docs.read", "writing"]
  }
}
```

The role gets the Skill tool, and the plugin loads with `--plugin-dir` and
its hooks off. A skill can add to what a role can run: once the skill runs,
its `allowed-tools` join the session. So if a rule that its skills ask for is
not granted, Riker does not load the plugin. If a skill asks
for a command, grant that command to the same capability in
`capabilities.commands`. For example, take a plugin whose skill declares
`allowed-tools: Bash(plannotator annotate:*)`:

```json
"capabilities": {
  "plugins": { "annotate": "my-review@my-market" },
  "commands": { "annotate": ["plannotator annotate"] },
  "grants": { "general": ["annotate"] }
}
```

A command is the program's words only, with no globs, quotes or paths.
Riker refuses a wrapper that runs other commands (`sh`, `env`, `xargs`,
`sudo` and the like). A capability can also name commands and no plugin:
then it lets the role run those commands on Bash. If a plugin is not
installed, or its skills ask for more than its capability grants, nothing
loads and `riker.log` says why.

A task action can load a capability for its own run only, with no grant to
any role. Its `capability` field names it (see Task actions below):

```json
"capabilities": {
  "plugins": { "writing": "simple-english@simple-english" }
},
"actions": {
  "plain": {
    "skill": "simple-english:simple-english",
    "capability": "writing",
    "via": "headless",
    "args": "Rewrite the brief of {ref} in plain English",
    "title": "Plain-English brief"
  }
}
```

`capabilities.styles` gives a role a writing style. Coding agents load your
own Claude Code configuration, so they already use your `outputStyle`.
Headless agents skip that configuration, and a plugin loaded there runs no
hooks. A style
names a Claude Code output style: `plugin:style`, an absolute path to a `.md`
file, or a bare plugin name. A bare name works only for a plugin with one
style. Riker reads that file and puts its text at the end of the role's
system prompt. Each role takes its own style, and a role with none keeps its
prompt as it is. So to give the Assistant and the project managers the
simple-english plugin's style:

```json
"capabilities": {
  "styles": {
    "assistant": "simple-english:simple-english",
    "manager": "simple-english:simple-english"
  }
}
```

A style that is not installed is logged in `riker.log` and changes nothing.
The skills that a role can run stay in `capabilities.grants`, as above.

All of it together: task agents read Slack and Notion, make Claude Docs and
have the simple-english skills. The Assistant reads Slack, Claude Docs and
Notion. Managers read Slack, make Claude Docs and make Notion pages. All three
roles write in the simple-english style:

```json
"capabilities": {
  "plugins": { "writing": "simple-english@simple-english" },
  "grants": {
    "general": ["slack.read", "docs.write", "notion.read", "writing"],
    "assistant": ["slack.read", "docs.read", "notion.read"],
    "manager": ["slack.read", "docs.write", "notion.write"]
  },
  "styles": {
    "general": "simple-english:simple-english",
    "assistant": "simple-english:simple-english",
    "manager": "simple-english:simple-english"
  }
}
```

### Task actions

An action is a skill that Riker runs on one task, at your request. `a a` on a
row picks one, and the palette lists them. `riker-tools move action AUG-0012
summarize` runs one. The Assistant can run one too. From Slack, it waits for
your yes. The answer is an entry of its own in the task's chat, never the
agent's.

A coding task's agent can be live, with its terminal on the Canvas instead of
the chat. Then the answer opens over the terminal after the action finishes.
`a a` also lists `Read: <action>`, which shows each action's last answer
again with no run.

Three actions ship with Riker, as skills in Riker's own plugin. Riker writes
the plugin under `~/.riker/plugin`, so you install nothing:

- `summarize`: the work so far (goal, done, decisions, left, blocked), on a
  copy of the agent's session, so the agent is not disturbed.
- `guide` (coding, with a checkout or a repo to make one): a guided review
  of the branch in chapters, with review findings. Riker saves it into
  Plannotator and opens it in `plannotator review`. Each finding is a comment
  on its lines, from "Riker guide". After you send feedback, the comments
  that you keep, and your own, go to the agent. It needs `plannotator` on
  your PATH.

  Riker keeps the findings with the guide. After a task has a guide,
  _Open the guide's review_ shows in `a a` and the palette. It opens that
  review again with no model run, and fits each finding to the change as it
  is now.

  If `origin/main` is ahead of your `main`, the change is taken against
  `origin/main`. Lock files are left out. A big change is reviewed in batches
  of related files, so the guide reads every file's diff. Related files share
  a commit, are a test and its code, or one names what another defines.

  Before the batches, the guide reads the tickets that the change is for, in
  one headless call on haiku. It finds them in the PR's description, the
  branch name (`123-title`, `eng-42-title`) and the task's links. It reads
  GitHub issues with `gh`. To read Notion pages or Linear issues, it needs
  `notion.read` or `linear.read` in `capabilities.grants.general`. What it
  copies out goes in every batch's prompt. The guide names each ticket that
  it cannot read, and a failed read never stops the review.

  A review that just arrived offers the guide before any agent starts, and
  its task says so. Running the guide makes the `pr:N` worktree first, with
  no agent. If the repo is not mapped, it asks where the repo is, as Start
  does. That review opens on the pull request itself
  (`plannotator review <PR URL>`), with the findings as comments.
  Plannotator's Post to GitHub sends your review there: approve, comment or
  request changes, on the lines. Nothing goes to the agent.

  A review of your own work opens on its worktree. What you send goes to its
  agent, never to GitHub. A branch that does not exist yet has nothing to
  review, so start the agent first.
- `quiz` (coding, with a checkout): quizzes you on the change, one question
  at a time, in interactive claude beside the agent. If the agent has no
  window, the quiz runs on the Canvas.

`actions` in `config.json` changes an action field by field, turns one off,
or adds one:

```json
"actions": {
  "summarize": { "model": "haiku", "key": "shift+u" },
  "quiz": { "skill": "quiz-me", "args": "10 questions" },
  "guide": false,
  "recap": { "skill": "recap", "via": "headless", "title": "Recap for standup" }
}
```

| field        | meaning                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `skill`      | `plugin:name` (Riker's own are `riker:summarize`, `riker:guide`, `riker:quiz`) or a skill of yours in `~/.claude/skills` |
| `args`       | text after the skill, with `{ref}` `{title}` `{worktree}` `{branch}` `{base}` `{pr}` filled in |
| `via`        | `fork` (a copy of the agent's session, else headless), `headless`, `agent` (typed to the agent) or `pane` (interactive, beside the agent) |
| `output`     | `turn`, `file` (also under What it made), `none`, or `guide`                                     |
| `kinds`, `needs` | the rows it applies to: kinds of task, and `worktree`, `session` or `pr`                     |
| `capability` | a capability loaded for this run only, for example a plugin that holds the skill                |
| `key`        | a key of its own on the rail and the Canvas, read at start. The footer lists it on rows that it applies to. Riker refuses a key that it already uses. |
| `model`, `title` | the model (default `brain.agentModel`) and the picker's label                                |
| `on`         | events that run it by itself, once per task (below)                                             |

`on` lists events. Each event has plain rules, and all of them must match.
The events are:

- `triaged`: triage made a task or added a message to one
- `ready`: the agent said that its work is done
- `merged`
- `done`

The rules are `kind`, `channel`, `githubReason`, `author`, `title`, `body`
(case-blind regexes, as in `triage.noise`) and `project`.

Runs that `on` starts wait for each other and stop at the day's spend cap.
They never open anything. Riker saves a guide for you to open with
_Open the guide's review_, and its turn says so. They also make no worktree.
A review that just arrived has none, so its guide waits for you.

```json
"guide": { "on": [{ "event": "ready" }] },
"summarize": { "on": [{ "event": "ready" }] }
```

For a skill of yours to run headless, its `allowed-tools` must stay within
read-only tools and what its `capability` grants. If they do not, Riker
refuses the run and names the tools that it asked for. In a pane, interactive
claude loads your skills as usual. Changes apply on the next run, and keys on
the next start.
The design is [`docs/task-actions-design.md`](docs/task-actions-design.md).

### Logging

Riker can write a log file to `~/.riker/riker.log`. It holds connector status
changes (Slack, GitHub, the Advisor), errors, a trace of every model call,
agent turns, sends, and timings for polls and calls. It is off unless one of
these turns it on. The first match wins:

- `RIKER_LOG=trace|debug|info|warn|error` (or `on`, which means debug, or `off`)
- `"log": { "enabled": true, "level": "info" }` in `config.json` (`log.file`
  and `log.maxBytes` are optional)
- dev mode: `bun run dev` sets `RIKER_DEV=1`, which logs at debug

The file rolls over to `riker.log.1` at 10 MB. Read it live with
`tail -f ~/.riker/riker.log`.

## How it works

The loop: something arrives, triage gives it a verdict, the verdict decides who
does the work, and whatever comes out waits for you.

- Triage runs gates (fixed rules before the model) first: dedupe, your own
  message, greetings, bots and CI noise, and threading. Threading attaches a
  GitHub issue or Slack thread to its open task. Then one
  `claude -p --json-schema` call reads `TRIAGE.md`, `PERSONA.md`, `JOB.md`
  and `LEARNED.md`. It returns `fyi`, `reply`, `general`, `coding`, `task` or
  `watch`.

  Only a message that `triage.escalate` names becomes a task on its own (see
  [Configuration](#configuration)). Riker holds other work in the Inbox for
  you. If triage fails, Riker files the message as FYI. It never assumes that
  a message is work.
- A general or reply task is one chat. Each agent turn is a headless
  `claude -p` call, resumed by session id. Its tool steps stream onto the turn
  live. It answers in three sections: _What this is about_, _What I did_ and
  _Next steps_. If a reply is owed, it sets one up for you to send.

  Its tools are read-only look-ups, plus writes in its own scratch folder.
  Riker denies anything else without asking. Files that it writes there show
  under _What it made_. Riker renders markdown, shows CSV/TSV as a small
  table, and lists anything else.
- A coding task runs interactive Claude Code in tmux. It works in its own
  worktree, in a window of its project's session (see
  [Projects](#projects)). The Canvas embeds a view of that window. Hooks
  passed with `--settings` (`riker-tools hook ...`) move it through the agent
  states. Its brief tells it to finish with `riker-tools done`, leave handoff
  notes and use Knowledge (Riker's shared notes). It also tells the agent to
  link the PR that it opens (`riker-tools pr`) and read what came back
  (`riker-tools feedback`).
- Nothing sends itself. A draft is a Slack reply, or a GitHub comment that
  can carry a merge, close or approve. It goes out only after `d y` and your
  yes in the dialog. Sending never closes a task. Mark done (`t d`) does.
- Correcting it teaches it. Riker records a changed kind or priority, an
  edited draft and a redraft. It does not record _Ignore_ (`x i`). Ignore
  drops the task and files its messages as FYI. If an agent worked on the
  task, Ignore marks it done instead. The task says who ignored it. ctrl+z
  takes it back.

  `t o` on a done or dropped task (from go-to or the Board's Wins) reopens it
  without starting its agent. A small model call turns each recorded
  correction into a line in `LEARNED.md`. New lines start at strength 2 under
  _Watching_, where nothing reads them. They move into use at strength 3. A
  _Watching_ line not seen again in 30 days goes to the archive.
- The docs change by proposal. Once a day, the Advisor reads what went into
  use and what you corrected. It can then propose an edit to `PERSONA.md`,
  `JOB.md` or `STYLE.md`, or a shorter `LEARNED.md`, as a System task. Notes
  that you leave in revdiff, or type on the task, redraft it. `y` writes it
  and archives the lessons that it took in. A lesson about how Riker itself
  works becomes an Advisor idea instead.
- The Advisor reads your open work every few hours and leaves at most three
  ideas on the rail. It also marks a thread _slipped_ after too long a wait on
  someone.
- Home is the Assistant, first on the rail. `g h` jumps there. It is one long
  chat about all your work. `@` names a task or a project, and offers matches
  as you type. The Assistant reads that task or project before it answers.

  The Assistant runs Riker for you through `riker-tools`. It looks up tasks
  and projects, and makes tasks (`move new`, a coding task in a named project
  with a brief). It moves tasks, starts and stops agents, and archives
  projects after you say yes. It never sends.
- Moves go through the engine (the running Riker process).
  `riker-tools move <verb>` writes the move to the `moves` table and waits.
  The running Riker makes the move and prints one line back. If the move
  fails, the line says why (`no project X; projects: ...`). A task's own agent
  can make tasks (`--from` its task, which then hears about it) and edit its
  own task. Starting, stopping and closing stay with you and the Assistant.

## Projects

A project is one tmux session. Each coding task in it is one window, one
worktree and one claude. tmux owns the claudes, so they outlive Riker. You can
work with them from any tmux client.

- To make or adopt a project, use the Board. It makes a project, or adopts a
  session that you already have (`p A` on Columns). Riker tags the session
  with `@riker_project` and each window with `@riker_task`. Names are only
  names, so you can rename freely. A coding task started outside a project
  gets a project of its own.
- To start a task, press `a s`. It asks for the branch (a new one, an
  existing one, or `pr:N`), runs `worktreeCommand`, and opens the window. Esc
  on the checkout question works in a scratch folder instead.
- To watch and jump, use the Canvas and `g a`. The Canvas shows the window
  through a grouped tmux session of Riker's own, so it never moves your real
  client. `g a` moves your real client to the window. On the Board, `enter`
  on a project jumps to its session.
- To stop, press `a S`. It closes the window and keeps the worktree, so `a s`
  resumes the same claude. `t d` closes the window and runs `wt remove`.
  Riker keeps a dirty worktree and says so. After its one task is done, a
  project made for that task is archived. `x a` archives a project, and `t m`
  moves a task (its window moves with it).
- For the brief, goals and docs, press `p e` on a project. It opens one
  Markdown file in `$EDITOR`, with three parts:
  - the brief: what the project is for
  - its goals, as a checklist: `[x]` is met and `[-]` is dropped. A line
    without a `G3` ref is a new goal.
  - its docs, one URL a line, such as a Notion page or a spec

  Every task in the project reads all three in its agent's brief. A task
  names the goal that it works toward (`move new --goal G3`,
  `move goal AUG-0012 G3`). The Board shows each goal with its tasks and how
  many are done. A goal is met only after you say so. The Assistant also
  writes them (`move project_brief`, `goal_new`, `goal_set`, `project_link`).
  `riker-tools project <name>` prints the whole project.
- On the rail, each active project is a row in Tasks, with its tasks under
  it. The row shows open and working counts, and repos. Tasks in no project
  come after. `space` folds a project's tasks away, and unfolds them. A folded
  row still shows what its tasks ask of you. Next skips folded tasks and
  project rows.

  `enter` selects a project and shows its open tasks with their lanes. `g a`
  jumps to its session, `x a` archives it, and `t i` shows everything.
- A PR whose head branch is a task's branch belongs to that task, so its
  reviews and CI land there. `a u` types one line into the agent's window,
  which tells it to run `riker-tools feedback`. `a f` on a review, or on
  a comment in the Inbox, sends it to the agent and resumes a stopped one.
  Nothing else is pasted or sent.
- For claudes that you start by hand, `riker install hooks` adds hooks to
  `~/.claude/settings.json`. Riker backs that file up once, to
  `settings.json.before-riker`. A small `sh` guard exits at once, unless the
  claude is in a project's session and Riker did not start it. Then the
  claude's first prompt makes it a task in that project.
  `riker uninstall hooks` removes the hooks.

### Setting up a machine

`riker install` sets up everything that Riker adds to your other tools. It is
safe to run again. `riker install <name>` does one, and
`riker install --check` says what is in. `riker uninstall [name]` takes it
back out. Each touches only what it marked as its own, and first moves
anything of yours aside.

- `hooks`: the hand-started claude hooks above.
- `statusline`: the task (`AUG-0059 <title>`, plus its priority) in Claude
  Code's status line. A `[custom.riker_task]` block in `starship.toml` (or
  `$STARSHIP_CONFIG`), put in front of your `claude-code` profile, runs
  `riker-tools statusline`. If you have no `statusLine` in Claude, Riker sets
  it to `starship statusline claude-code`. It needs starship.
- `revdiff`: the revdiff plugin's user-layer launcher, so a review that an
  agent opens shows in a split of its own window in Riker's viewer. It needs
  the plugin.

When Riker starts, it rewrites any of these that no longer match it, such as
after a moved checkout or a new hook. It rewrites only the ones installed for
its own `RIKER_HOME`.

### Env contract

Every command that Riker runs for a task gets these variables. That covers the
worktree command, the tmux window and the claude in it. With them, your own
wt and tmux hooks can skip what Riker already does, with
`[ -n "$RIKER" ] && exit 0`:

| Variable         | Value                               |
| ---------------- | ----------------------------------- |
| `RIKER`            | `1`                                 |
| `RIKER_HOME`       | Riker's home directory                |
| `RIKER_PROJECT`    | the project id                      |
| `RIKER_TASK_ID`    | the task id                         |
| `RIKER_BRANCH`     | the branch                          |
| `RIKER_SESSION_ID` | the claude session id (claude only) |
| `RIKER_SKIP_HOOKS` | `1` on a worktree made only to be read |

If one of your hooks opens a tmux window for every new worktree, guard it with
`$RIKER`. If you do not, riker-made worktrees get two windows.

## Keys

Every command has one key, the same in every place where it works. Movement
uses single keys. Everything else is a short sequence under a group. If you
pause after the group key, a popup shows what can follow. The footer shows
what works where you are, and `?` lists it all.
[docs/keyboard.html](https://andycmaj.github.io/riker/keyboard.html) has
every binding, by place and by scope, with the old keys beside the new.

| Kind                | Keys                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Single keys         | `j`/`k` move · `G` bottom · `h`/`l` left/right on the Board · `n`/`N` walk the rail · `[`/`]` back/forward · `enter` · `space` · `esc` · `/` search (go to anything) · `:` palette · `?` help · `tab` pane |
| `g` go to           | `g g` top · `g r` rail · `g c` Canvas · `g h` Home · `g v` Chat/Board · `g b`/`g n`/`g u` brief, notes, updates · `g w`/`g o`/`g k`/`g i`/`g $`/`g d` Board tabs · `g t` a row's task · `g a` the agent's tmux window |
| `t` task            | `t d` done · `t o` reopen · `t r` remind me · `t w` Win · `t p` priority · `t k` kind · `t m` move to a project · `t W` waiting on someone · `t e` brief · `t i` info · `t s` story on/off · `t n` new task |
| `a` agent           | `a s` start/continue · `a S` stop · `a u` nudge · `a f` send review · `a i` type · `a a` actions                                                          |
| `d` draft, `o` open | `d y` send (asks first) · `d e` edit · `d r` redraft · `o o` link · `o f` a file the agent made · `o p` PR in ghdash · `o s` story · `o j` journal |
| `l` links           | `l 1` to `l 9`, then `l 0`, open the task's or project's links in the order they were added. The popup names each by its title. `l m` picks from all of them past ten. These keys work on the rail and the Canvas. |
| others              | `x i` ignore · `x a` archive a project · `p` project · `y` a System task's proposal · `f` rail filter · `i` Inbox · `w` Wins · `D` Docs tab · `r` Riker (`r p` check now, `r c` connections, `r d` brain docs, `r r` repos) |
| Chords              | `^\` detach from a terminal · `^e` rail on/off (attached too) · `^z` undo · `^g` the box in `$EDITOR` · `^c` quit                       |
| Typed fast          | `k j` from the chat box or an attached agent: back to the rail                                                                        |

The configuration can move any of them. `keys.bind` maps a command id to a
key (keyboard.html lists the ids). Use `"g,r"` for a sequence, and `null` to
unbind.

While you are attached to a terminal (an agent, `$EDITOR`, ghdash), every key
goes to it except `^\` and `^e`. `keys.terminal` changes that, key by key.
`"riker"` keeps a key for what it does outside a terminal. `"pass"` hands one
of those two keys to the terminal.

```json
"keys": { "terminal": { "ctrl+z": "riker", "ctrl+e": "pass" } }
```

## What changed for a terminal

What a web app does, and what Riker does instead:

| On the web                                     | Riker (TUI)                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chat / Board switch                            | `g v` toggles Chat and Board.                                                                                                                                                                             |
| One-press Send button                          | `d y` opens a dialog that shows the exact words. A stray key never sends.                                                                                                                                |
| Draft edited in place                          | `d e` opens the draft in `$EDITOR` inside an embedded terminal. Saving updates it and teaches voice.                                                                                                     |
| Live terminal on the task page                 | The agent runs in tmux. Riker embeds a view of its window ([ghostty-opentui](https://www.npmjs.com/package/ghostty-opentui)). Focus it to attach, and press `^\` to detach. `g a` jumps there in your own tmux, and `prefix L` comes back. Outside tmux, Riker shows the `tmux attach` line in a toast instead. |
| Docs page with an editor                       | `r d` picks a doc, which opens in `$EDITOR`.                                                                                                                                                             |
| Rail click opens the task                      | The cursor moves freely, `enter` selects the row (marked `▸`), `n`/`N` walk the selection.                                                                                     |
| Chat pill in the corner                        | `g h` opens the Assistant. Its conversation survives the view switch.                                                                                                                         |
| File previews (workbooks, images)              | _What it made_ renders markdown and CSV/TSV inline. `o o` opens any file with your opener (`open`, `wslview`, ...), and `o f` opens it in `$EDITOR`. No Slack attachments yet.                           |

## Develop

```sh
bun run typecheck
bun run health      # fallow: dead code, copied code, complexity (docs/codebase-health.md)
bun test            # core logic: triage gates, rail, lanes, agents, hooks, learning, ingest
bun run demo        # drive in tmux: tmux new -d -s riker 'bun run demo'; tmux capture-pane -p -t riker
bun run docs:screenshots [name...]  # retake docs/screenshots from the demo (needs tmux and Chrome)
bun run bench:rail [--db path]      # time j/k, a write and read.rail on the real App (a large made-up home, or a copy of a riker.db)
```

See [AGENTS.md](AGENTS.md) and the topic docs it links in
[docs/agents/](docs/agents/) for the layout and conventions.

# Credit

Riker is inspired by [Taskuary](https://taskuary.com/) ([source](https://github.com/ldbumble/taskuary))
and built on [`@andycmaj/opentui-app`](https://github.com/andycmaj/opentui-app).
