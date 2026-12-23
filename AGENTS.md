# Agents

Riker is a terminal work manager with Chat and Board views, and GitHub and
Slack as its only connections.

## Commands

The repo is a Bun workspace. Use `bun`, never npm. Nothing is built: a
package imports another by name from its `src/`.

- `bun install` installs, and points git at `.githooks`.
- `bun run check` runs `bun run typecheck`, `bun run lint`,
  `bun run deadcode`, then `bun test`, in about four minutes.
- `bun run format` fixes the braces and the formatting that lint names.
- `bun run demo` runs the TUI on the fixture day. Try a change there or on
  a scratch `RIKER_HOME`: `bun dev` on the real home is refused while the
  owner's Riker runs.
- `bun run push [git push args]` runs the check, pushes, then posts the
  `riker/check` status on HEAD.

## The check before main

No CI runs the check. For main to take a PR, its head commit must carry
the `riker/check` status, and the branch must be up to date with main.

- Push with `bun run push`, for example `bun run push -u origin HEAD`.
  Give it a 10-minute timeout: the tests outlast the Bash tool's default
  2 minutes.
- After a rebase onto main, push again the same way.
- If you pushed with plain `git push`, run `bun run check --sign`.
- Never push with `--no-verify`, and never post `riker/check` by hand.
  Nothing on GitHub can tell such a status from a real one.

[docs/check-before-main.md](docs/check-before-main.md) explains the git
hooks and the pass record.

## Every change

- Never raise a count in `packages/cli/script/raw-baseline.json` to get
  past lint. Move the new site onto a port
  ([typescript.md](docs/agents/typescript.md)).
- Never re-save `packages/cli/script/fallow-baseline.json` to get past
  `bun run deadcode`. Delete what nothing uses
  ([codebase-health.md](docs/codebase-health.md)).
- A comment says why, never what changed or a task ref
  ([comments.md](docs/agents/comments.md)).
- If the change adds or renames something `docs/architecture.html` shows,
  update the page and its commit stamp in the same branch
  ([public-docs.md](docs/agents/public-docs.md)).

## Topic docs

Read the ones that match the code you change.

- [Packages](docs/agents/packages.md): what each package holds, the
  one-way imports, riker-tools, the compiled binary and releases.
- [Architecture](docs/agents/architecture.md): seams, the brain, tmux and
  the mux, the read model, the desk, moves, timers, undo, config, the
  lifecycle, drivers, capabilities, logging, spend and perf.
- [Subjects, people and PRs](docs/agents/subjects-and-prs.md): the edges
  graph, identities, a task's PRs on the rail, the PR lens, reviews.
- [GitHub and Slack](docs/agents/github-and-slack.md): the gh client, the
  rate-limit gate, the Slack transports and the Slack remote.
- [Triage and the Inbox](docs/agents/triage-and-inbox.md): the inbox
  worker, the chain of rules, the Inbox tab.
- [Task actions and code review](docs/agents/task-actions.md): skills run
  on one task, the guide, the Plannotator review flow.
- [Projects, plans and write-ups](docs/agents/projects-and-plans.md):
  project docs, plans, auto-start, the manager, digests, the brain docs.
- [The TUI](docs/agents/tui.md): the rail's cursor and selection, rail
  status, Board tabs, the keymap, terminals and Solid.
- [Public docs](docs/agents/public-docs.md): `docs/architecture.html`,
  `docs/keyboard.html` and GitHub Pages.
- [TypeScript](docs/agents/typescript.md): lint, the raw-site ratchet, the
  type rules.
- [Effect](docs/agents/effect.md): the engine's runtime on Effect, the
  Runner, the store, doors, jobs and engine tests under `TestClock`.
- [Comments](docs/agents/comments.md): what a comment says, and what it
  never says.
- [Testing](docs/agents/testing.md): test seams, leaks, clocks, the demo,
  the sim and the review generator.
