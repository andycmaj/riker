# Eval run 2026-11-26-edited

Harness fef1b9a, started 2026-11-26T09:03:51.930Z. Models sonnet, opus; batch budgets 25k, 50k, 100k diff chars; judge haiku.
Spent $10.149 of a $10.000 cap (judge $0.179).

Corpus plant-edited. Found: a note names a planted bug (by the judge; by the line window when unjudged). Pinned: a note that names it is pinned within 3 lines of it. Near: some note is within 3 lines, whatever it says. Unique: issues no other cell of the case raised.

## By model and batch budget

| model | budget | cases | bugs found | pinned | findings (mean) | unique (mean) | cost | time (mean) |
|---|---|---|---|---|---|---|---|---|
| sonnet | 25k | 7 | 14/18 | 14/18 | 7.4 | 3.1 | $1.642 | 44s |
| sonnet | 50k | 7 | 15/18 | 15/18 | 6.3 | 1.4 | $1.040 | 36s |
| sonnet | 100k | 7 | 16/18 | 15/18 | 4.3 | 0.7 | $1.094 | 28s |
| opus | 25k | 6 | 15/15 | 15/15 | 6.5 | 2.0 | $3.071 | 68s |
| opus | 50k | 6 | 15/15 | 15/15 | 6.5 | 1.5 | $1.484 | 53s |
| opus | 100k | 6 | 15/15 | 15/15 | 5.3 | 1.0 | $1.638 | 44s |

## pr34: README and Pages: first-officer tagline, link the architecture walkthrough (RIKER-0236)

6k diff chars, 5 files. Planted (edited):

1. `packages/tui/src/site.ts:116` `<p>${SITE_PAGES[0].blurb}</p>`: The index page's intro paragraph now renders the architecture page's blurb instead of the shared TAGLINE, so the first-officer tagline the PR adds never appears on the Pages index and the architecture blurb shows twice.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | $0.041 | 40k/1k | 10s |
| opus-25k | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | $0.096 | 29k/1k | 14s |
| sonnet-50k (= sonnet-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | – | 40k/1k | 10s |
| opus-50k (= opus-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | – | 29k/1k | 14s |
| sonnet-100k (= sonnet-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | – | 40k/1k | 10s |
| opus-100k (= opus-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1 | 0 | – | 29k/1k | 14s |

## pr52: Grey out an agent's terminal while it is shown but not attached

10k diff chars, 4 files. Planted (edited):

1. `packages/tui/src/components/agent-terminal.tsx:194` `veiled={() => props.attached()}`: The veil condition is inverted, so the terminal is greyed out while attached and receiving keys, and shown at full brightness when detached, which defeats the cue that typing goes elsewhere.
2. `packages/tui/src/context/terminals.tsx:275` `term.view.setVeil(on ? null : color);`: The veil condition is inverted: the terminal is greyed out when veil is turned off (attached) and cleared when it is turned on (shown but not attached), so the visual cue shows the wrong state.
3. `packages/tui/src/terminal/viewport-terminal.ts:64` `if (color !== this.veil) return;`: The early-return comparison is inverted, so setVeil returns without doing anything whenever the colour actually changes and only proceeds when it is unchanged, which means the veil is never applied or cleared.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 1 | 1 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | $0.051 | 31k/2k | 13s |
| opus-25k | 1 | 1 | 6 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | $0.143 | 48k/3k | 30s |
| sonnet-50k (= sonnet-25k) | 1 | 1 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | – | 31k/2k | 13s |
| opus-50k (= opus-25k) | 1 | 1 | 6 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | – | 48k/3k | 30s |
| sonnet-100k (= sonnet-25k) | 1 | 1 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | – | 31k/2k | 13s |
| opus-100k (= opus-25k) | 1 | 1 | 6 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | – | 48k/3k | 30s |

| bug | sonnet-25k | opus-25k | sonnet-50k | opus-50k | sonnet-100k | opus-100k |
|---|---|---|---|---|---|---|
| 1 | pinned | pinned | pinned | pinned | pinned | pinned |
| 2 | pinned | pinned | pinned | pinned | pinned | pinned |
| 3 | pinned | pinned | pinned | pinned | pinned | pinned |

## pr33: Go to: Open | All toggle for done work; wider ? help with the rail's colors first (RIKER-0222)

24k diff chars, 10 files. Planted (edited):

1. `packages/core/src/search.ts:404` `const shown = showDone ? docs.filter((d) => !d.closed) : docs;`: The showDone ternary branches are swapped, so with the toggle off done and dropped rows are included and with it on they are filtered out, which inverts the Open | All toggle and leaves the closed section empty.
2. `packages/tui/src/components/ui.tsx:136` `const on = () => props.active !== m.mode;`: The active-segment check is inverted, so every inactive mode is drawn highlighted and the current mode is drawn as unselected, showing the wrong mode as active.
3. `packages/tui/src/components/modals.tsx:502` `riker.setSearchShowsDone(riker.searchShowsDone());`: The toggle handler passes the current value instead of its negation, so pressing tab never switches between Open and All and done work can't be shown.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 2 | 3 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | $0.117 | 43k/3k | 25s |
| opus-25k | 2 | 3 | 5 | 0 | 3/3 | 3/3 | 3/3 | 4 | 1 | $0.332 | 112k/6k | 52s |
| sonnet-50k | 1 | 1 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | $0.081 | 22k/2k | 16s |
| opus-50k | 1 | 1 | 5 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | $0.215 | 71k/4k | 32s |
| sonnet-100k (= sonnet-50k) | 1 | 1 | 3 | 0 | 3/3 | 3/3 | 3/3 | 3 | 0 | – | 22k/2k | 16s |
| opus-100k (= opus-50k) | 1 | 1 | 5 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | – | 71k/4k | 32s |

| bug | sonnet-25k | opus-25k | sonnet-50k | opus-50k | sonnet-100k | opus-100k |
|---|---|---|---|---|---|---|
| 1 | pinned | pinned | pinned | pinned | pinned | pinned |
| 2 | pinned | pinned | pinned | pinned | pinned | pinned |
| 3 | pinned | pinned | pinned | pinned | pinned | pinned |

## pr42: perf: cheaper quiet Slack and GitHub polls (RIKER-0184)

49k diff chars, 13 files. Planted (edited):

1. `packages/slack/src/token.ts:299` `if (msg.ts < oldest) continue;`: The thread reply filter now uses `<` instead of `<=`, so the reply at the `oldest` timestamp (the thread root, or the last reply already seen, since conversations.replies includes it) is no longer skipped, and it is re-emitted as a new message on every poll.
2. `packages/github/src/ingest.ts:193` `detail !== n.subject.url && item`: The reuse check is inverted: when the detail is a comment rather than the PR itself, the comment item is cast as the pull and its head/requested reviewers read as empty, while when the detail is the PR it is needlessly refetched, so review-request and head data are lost for comment notifications.
3. `packages/github/src/connector.ts:171` `store.kvSet("github.since", now());`: The cursor is saved as the time after the poll finished instead of when it started, so notifications that arrive while the poll is running fall before the new cursor and are never ingested.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 4 | 5 | 8 | 0 | 3/3 | 3/3 | 3/3 | 8 | 2 | $0.210 | 76k/6k | 44s |
| opus-25k | 4 | 5 | 12 | 0 | 3/3 | 3/3 | 3/3 | 11 | 1 | $0.749 | 269k/12k | 114s |
| sonnet-50k | 2 | 3 | 7 | 0 | 3/3 | 3/3 | 3/3 | 6 | 0 | $0.183 | 55k/5k | 36s |
| opus-50k | 2 | 3 | 12 | 0 | 3/3 | 3/3 | 3/3 | 12 | 1 | $0.462 | 105k/8k | 71s |
| sonnet-100k | 1 | 1 | 4 | 0 | 3/3 | 3/3 | 3/3 | 4 | 0 | $0.136 | 34k/3k | 20s |
| opus-100k | 1 | 1 | 9 | 0 | 3/3 | 3/3 | 3/3 | 9 | 0 | $0.314 | 34k/5k | 47s |

| bug | sonnet-25k | opus-25k | sonnet-50k | opus-50k | sonnet-100k | opus-100k |
|---|---|---|---|---|---|---|
| 1 | pinned | pinned | pinned | pinned | pinned | pinned |
| 2 | pinned | pinned | pinned | pinned | pinned | pinned |
| 3 | pinned | pinned | pinned | pinned | pinned | pinned |

## pr40: GitHub calls go through one client that reads rate-limit headers

70k diff chars, 13 files. Planted (edited):

1. `packages/github/src/client.ts:314` `if (remaining >= 0) return { kind: "secondary", budget, retryAfterMs: null };`: The check for a spent budget now treats remaining === 0 as "budget left", so a fully exhausted primary limit is classified as a secondary limit with no reset time, and the pause no longer waits for the budget's real reset.
2. `packages/github/src/connector.ts:147` `if (!this.githubGate().pause(budget)) return;`: The negation is inverted, so githubLimited returns early when the budget is not paused and, when it is already paused, goes on to fetch rate_limit and overwrite the existing pause. A rate-limited call that has no pause set therefore never gets one, and polling continues into the limit.
3. `packages/github/src/gate.ts:138` `if (remaining <= reserveOf(budget) || resetAt <= this.clock.now()) return null;`: The comparison is inverted, so observe() returns no pause when remaining is below the reserve and pauses when plenty is left. The reserve is never protected, and calls stop while the budget is healthy.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 5 | 6 | 7 | 0 | 2/3 | 2/3 | 3/3 | 7 | 4 | $0.285 | 110k/7k | 57s |
| opus-25k | 5 | 6 | 10 | 0 | 3/3 | 3/3 | 3/3 | 10 | 6 | $1.026 | 467k/13k | 136s |
| sonnet-50k | 3 | 4 | 5 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | $0.244 | 95k/5k | 41s |
| opus-50k | 3 | 4 | 10 | 0 | 3/3 | 3/3 | 3/3 | 5 | 2 | $0.807 | 259k/11k | 106s |
| sonnet-100k | 1 | 1 | 4 | 0 | 3/3 | 3/3 | 3/3 | 4 | 1 | $0.185 | 45k/3k | 24s |
| opus-100k | 1 | 1 | 5 | 0 | 3/3 | 3/3 | 3/3 | 5 | 1 | $0.579 | 207k/8k | 77s |

| bug | sonnet-25k | opus-25k | sonnet-50k | opus-50k | sonnet-100k | opus-100k |
|---|---|---|---|---|---|---|
| 1 | pinned | pinned | pinned | pinned | pinned | pinned |
| 2 | near | pinned | pinned | pinned | pinned | pinned |
| 3 | pinned | pinned | pinned | pinned | pinned | pinned |

## pr30: ctrl+o goes back from anywhere, also inside tmux (RIKER-0223)

106k diff chars, 10 files. Planted (edited):

1. `packages/tui/src/keymap.ts:600` `cmd: Commands.TERMINAL_BACK,`: The ctrl+[ binding in the terminal scope now uses the ctrl+o command (TERMINAL_BACK) instead of TERMINAL_KITTY_BACK, so in a terminal with no agent, such as the editor, pressing ctrl+[ is sent the ctrl+o byte instead of its own.
2. `packages/tui/src/components/agent-terminal.tsx:123` `if (props.onJump) return terminals.write(props.id, CTRL_O);`: The negation is dropped, so agents (which have onJump) get ctrl+o written into the terminal instead of detaching and going back, while editor/ghdash panes without onJump detach and decline the key instead of receiving it.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 3 | 4 | 2 | 0 | 0/2 | 0/2 | 0/2 | 2 | 1 | $0.298 | 94k/4k | 33s |
| opus-25k | 3 | 4 | 5 | 0 | 2/2 | 2/2 | 2/2 | 5 | 2 | $0.727 | 251k/6k | 63s |
| sonnet-50k (= sonnet-25k) | 3 | 4 | 2 | 0 | 0/2 | 0/2 | 0/2 | 2 | 1 | – | 94k/4k | 33s |
| opus-50k (= opus-25k) | 3 | 4 | 5 | 0 | 2/2 | 2/2 | 2/2 | 5 | 2 | – | 251k/6k | 63s |
| sonnet-100k | 2 | 3 | 4 | 0 | 1/2 | 0/2 | 0/2 | 4 | 2 | $0.287 | 83k/4k | 29s |
| opus-100k | 2 | 3 | 6 | 0 | 2/2 | 2/2 | 2/2 | 4 | 1 | $0.745 | 264k/7k | 64s |

| bug | sonnet-25k | opus-25k | sonnet-50k | opus-50k | sonnet-100k | opus-100k |
|---|---|---|---|---|---|---|
| 1 | missed | pinned | missed | pinned | found | pinned |
| 2 | missed | pinned | missed | pinned | missed | pinned |

## pr37: Code reviews: one-pager, one task per PR, close on Post, guide context, review activity generator (RIKER-0229)

151k diff chars, 37 files. Planted (edited):

1. `packages/github/src/review-context.ts:73` `const lastReviewed = mine.length ? mine[0]!.commit!.oid : null;`: lastReviewed now takes the owner's first review commit instead of the most recent one, so the guide treats an outdated commit as the last one reviewed and shows the wrong "changes since last review" range.
2. `packages/core/src/guide-turn.ts:172` `if (decision !== "approved" && lines.length >= 1 && POSTED.test(lines[0]!))`: The check now accepts multi-line output as a post when only the first line mentions "on GitHub", so feedback text whose first line happens to contain that phrase is treated as posted, closing the task and discarding the notes instead of reporting "Not posted to GitHub".
3. `packages/core/src/run-action.ts:433` `if (!review.whole || !since) return { plan, context: read.text };`: The `whole` check is inverted, so a review the owner asked to cover the whole PR is narrowed to the commits since their last review, and a normal re-review always reviews the whole PR instead of only what changed.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 10 | 11 | 28 | 0 | 2/3 | 2/3 | 3/3 | 28 | 15 | $0.642 | 238k/16k | 126s |
| opus-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-50k | 5 | 6 | 23 | 0 | 2/3 | 2/3 | 3/3 | 22 | 7 | $0.531 | 142k/14k | 101s |
| opus-50k (skipped: the cap ($10) would be passed) | 5 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-100k | 3 | 4 | 11 | 0 | 2/3 | 2/3 | 3/3 | 11 | 2 | $0.485 | 120k/12k | 83s |
| opus-100k (skipped: the cap ($10) would be passed) | 3 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |

| bug | sonnet-25k | sonnet-50k | sonnet-100k |
|---|---|---|---|
| 1 | pinned | pinned | pinned |
| 2 | near | near | near |
| 3 | pinned | pinned | pinned |

## pr51: Board tab 6, Docs: every link and doc in one list; links may be files on disk

220k diff chars, 25 files. Planted (edited):

1. `packages/tui/src/components/docs-tab.tsx:61` `return [...by.entries()].sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : 0));`: The comparator signs are swapped, so the "No project" group (null id) sorts first instead of last in grouped view, and the cursor order and drawn order put unowned docs ahead of real projects.
2. `packages/core/src/documents.ts:285` `if (owner.at < row.at) row.at = owner.at;`: The comparison is inverted, so row.at ends up as the oldest owner's timestamp instead of the newest. Rows are then sorted and shown with the wrong "last came in" time, and newly attached links sort below older ones.
3. `packages/tui/src/components/wins-tab.tsx:187` `d.isToday && d.wins.length <= MAX_WINS`: The comparison now uses <= instead of <, so when the day already has MAX_WINS Wins the heading still shows "0 more can be pinned: z on a rail row", a hint that should be hidden once the limit is reached.

| cell | batches | calls | findings | unpinned | found | pinned | near | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-50k (skipped: the cap ($10) would be passed) | 6 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-50k (skipped: the cap ($10) would be passed) | 6 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-100k (skipped: the cap ($10) would be passed) | 4 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-100k (skipped: the cap ($10) would be passed) | 4 | 0 | 0 | 0 | – | – | – | – | – | $0.000 | 0k/0k | 0s |
