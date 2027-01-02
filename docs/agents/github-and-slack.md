# GitHub and Slack

The rules for every call to GitHub and Slack. `core/x.ts` means
`packages/core/src/x.ts`.

- **Every gh call goes through `@riker/github` `client.ts`** (the poll,
  PR status, the guide's review context, Send, an agent's `riker-tools
  gh-get`): `gh api -i`, so GitHub's
  rate-limit headers are read on every answer, and a call into a paused
  budget fails as `GhThrottled` ("rate limited until 14:05") before gh
  runs; any other failure is a `GhFailed` or `GhEmpty`. Nothing there
  retries. Tests fake gh with `githubPlugin({ run })`; the
  `api`/`prs` seams (sim, older tests) replace whole calls instead.
- **When Riker may call GitHub is `@riker/github` `gate.ts`**: a spent
  budget (REST or GraphQL) pauses until its reset, kept in `kv` across
  restarts; a secondary limit honors `retry-after`, else waits a minute and
  doubles while it recurs; under `REST_RESERVE`/`GRAPHQL_RESERVE` a budget
  waits for the reset (the owner's Send still goes); a failed poll backs
  off (doubling, jittered, capped); a PR that keeps failing backs off
  alone. Each backoff is a `Schedule` it steps per failure. The engine's GitHub status line says each of these.
- **GitHub as a sync target is `@riker/github` `sync-target.ts`** (core's
  side: [projects-and-plans.md](projects-and-plans.md)). A project is an
  issue whose body is its plan, and a task is a sub-issue of it. A state is
  the issue's GitHub status (a public preview), which also opens and closes
  it. Past GitHub's 100 sub-issues, a task names its parent in its body.
  - Settings: `repo`, `visibility` and an optional `board` URL. Each write
    reads the repo first, and a visibility other than the approved one
    stops it. A board needs gh's `project` scope, and its Status follows
    the issues only with GitHub's status sync on.
  - The body holds marked sections (`sync-body.ts`), and a write replaces
    only its own, so a person's text stays. `@name` and `#12` get a
    zero-width space, since an issue notifies and links. Riker removes no
    private text.
  - A hidden mark names the item, so a create whose answer was lost is
    found among the account's newest issues and not made twice.
  - A `GhThrottled` becomes a `SyncPaused` with the same end.
    `test/support/fake-github.ts` is GitHub in memory behind `run`.
- **Slack goes through a `SlackTransport`** (`@riker/slack`): `token`,
  `claude-mcp` (a persistent `claude -p` whose session can only read, plus a
  one-shot send call), or `mcp` (a stub). claude.ai connectors load even with
  `--setting-sources ""`, but under `-p` they connect before the first request
  only with `MCP_CONNECTION_NONBLOCKING=false` (`brainEnv`), and a tool runs
  only if a granted capability names it. A call with no `mcp__` rule gets
  `--strict-mcp-config` and loads none: late-connecting connectors re-add
  their schemas every resumed turn and miss the prompt cache (Knowledge #26,
  claude 2.1.322).
- **The Slack remote is `@riker/slack` `remote.ts`** (`docs/slack-remote.md`):
  opt-in (`remote.enabled`), separate from the triage poller. It reads one
  conversation only the owner is in (self-DM or a private channel), hears
  the owner's own plain lines into Home (author `SLACK_AUTHOR`, core's
  `heardVia("Slack")`) and posts the Assistant's answer in the thread,
  marked `[riker]`. `remote.notify` posts a task's news (agent finished
  or waiting, PR feedback, failing checks) in that task's own thread, and
  a reply there goes to the task's agent, not Home. A turn answering
  Slack asks as `SLACK_ASKER`
  (`askedVia`); `runMove` holds the moves in `CONFIRM_MOVES`
  for the owner's yes in that thread (`confirm.ts`, the plugin's move guard).
