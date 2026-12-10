# Eval run 2026-11-26-baseline

Harness 2ad5122, started 2026-11-26T08:22:11.038Z. Models sonnet, opus; batch budgets 25k, 50k, 100k diff chars; judge haiku; rater sonnet.
Spent $10.777 of a $10.000 cap (judge $1.629).

Corpus plant-added. Found: a note names a planted bug (by the judge; by the line window when unjudged). Pinned: a note that names it is pinned within 3 lines of it. Near: some note is within 3 lines, whatever it says. Bug, risk, nit, wrong: each finding rated against the code by the rater (one that names a planted bug is a bug). Precision: (bug + risk) / rated. Unique: issues no other cell of the case raised.

## By model and batch budget

| model | budget | cases | bugs found | pinned | findings (mean) | bug | risk | nit | wrong | precision | nit rate | unique (mean) | cost | time (mean) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet | 25k | 6 | 6/6 | 6/6 | 4.3 | 7 | 11 | 8 | 0 | 69% | 31% | 1.3 | $1.063 | 29s |
| sonnet | 50k | 7 | 6/7 | 6/7 | 5.3 | 9 | 18 | 10 | 0 | 73% | 27% | 2.3 | $1.063 | 37s |
| sonnet | 100k | 6 | 6/6 | 6/6 | 3.0 | 8 | 5 | 5 | 0 | 72% | 28% | 0.2 | $0.633 | 20s |
| opus | 25k | 6 | 6/6 | 6/6 | 5.5 | 8 | 18 | 6 | 1 | 79% | 18% | 1.5 | $3.309 | 70s |
| opus | 50k | 6 | 6/6 | 6/6 | 4.2 | 7 | 13 | 4 | 1 | 80% | 16% | 0.3 | $1.468 | 50s |
| opus | 100k | 6 | 6/6 | 6/6 | 4.2 | 9 | 11 | 5 | 0 | 80% | 20% | 0.7 | $1.611 | 42s |

## Issues only one model raised

Issues (findings grouped across a case's cells) no cell of another model raised, each rated as most of its findings are. What reading one model's extra findings buys.

| model | issues | bug | risk | nit | wrong | precision |
|---|---|---|---|---|---|---|
| sonnet | 28 | 1 | 17 | 10 | 0 | 64% |
| opus | 19 | 1 | 14 | 3 | 1 | 79% |

## pr34: README and Pages: first-officer tagline, link the architecture walkthrough (RIKER-0236)

6k diff chars, 5 files. Planted (added):

1. `packages/tui/src/site.ts:71` `return SITE_PAGES[i + 1];`: nextPage indexes SITE_PAGES at i + 1 with no wrap or bounds check, so for the last page it returns undefined even though the return type says SitePage.

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | $0.045 | 13k/1k | 8s |
| opus-25k | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | $0.124 | 42k/2k | 19s |
| sonnet-50k (= sonnet-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | – | 13k/1k | 8s |
| opus-50k (= opus-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | – | 42k/2k | 19s |
| sonnet-100k (= sonnet-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | – | 13k/1k | 8s |
| opus-100k (= opus-25k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | – | 42k/2k | 19s |

## pr52: Grey out an agent's terminal while it is shown but not attached

10k diff chars, 4 files. Planted (added):

1. `packages/tui/src/components/agent-terminal.tsx:90` `const takesKeys = () => running() || props.attached();`: The new `takesKeys` helper uses `||` instead of `&&`, so the key passthrough stays enabled when the session has exited but the pane is attached (sending keys to a dead session) and when it is running but detached (keys are no longer gated on attachment).

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 1 | 1 | 3 | 0 | 1/1 | 1/1 | 1/1 | 1/1/1/0 | 67% | 33% | 3 | 0 | $0.053 | 31k/2k | 14s |
| opus-25k | 1 | 1 | 4 | 0 | 1/1 | 1/1 | 1/1 | 1/2/1/0 | 75% | 25% | 4 | 1 | $0.142 | 34k/3k | 24s |
| sonnet-50k (= sonnet-25k) | 1 | 1 | 3 | 0 | 1/1 | 1/1 | 1/1 | 1/1/1/0 | 67% | 33% | 3 | 0 | – | 31k/2k | 14s |
| opus-50k (= opus-25k) | 1 | 1 | 4 | 0 | 1/1 | 1/1 | 1/1 | 1/2/1/0 | 75% | 25% | 4 | 1 | – | 34k/3k | 24s |
| sonnet-100k (= sonnet-25k) | 1 | 1 | 3 | 0 | 1/1 | 1/1 | 1/1 | 1/1/1/0 | 67% | 33% | 3 | 0 | – | 31k/2k | 14s |
| opus-100k (= opus-25k) | 1 | 1 | 4 | 0 | 1/1 | 1/1 | 1/1 | 1/2/1/0 | 75% | 25% | 4 | 1 | – | 34k/3k | 24s |

## pr33: Go to: Open | All toggle for done work; wider ? help with the rail's colors first (RIKER-0222)

24k diff chars, 10 files. Planted (added):

1. `packages/tui/src/components/ui.tsx:164` `return i === modes.length ? modes[0] : modes[i + 1];`: The wrap check compares `i` to `modes.length` instead of `modes.length - 1`, so when `active` is the last mode it falls through to `modes[i + 1]`, which is `undefined`, instead of wrapping to the first mode.

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 2 | 3 | 4 | 0 | 1/1 | 1/1 | 1/1 | 1/2/1/0 | 75% | 25% | 4 | 2 | $0.115 | 43k/3k | 23s |
| opus-25k | 2 | 3 | 5 | 0 | 1/1 | 1/1 | 1/1 | 1/4/0/0 | 100% | 0% | 5 | 1 | $0.422 | 234k/6k | 62s |
| sonnet-50k | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | $0.081 | 22k/2k | 15s |
| opus-50k | 1 | 1 | 3 | 0 | 1/1 | 1/1 | 1/1 | 1/2/0/0 | 100% | 0% | 3 | 0 | $0.243 | 126k/4k | 33s |
| sonnet-100k (= sonnet-50k) | 1 | 1 | 1 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/0 | 100% | 0% | 1 | 0 | – | 22k/2k | 15s |
| opus-100k (= opus-50k) | 1 | 1 | 3 | 0 | 1/1 | 1/1 | 1/1 | 1/2/0/0 | 100% | 0% | 3 | 0 | – | 126k/4k | 33s |

## pr42: perf: cheaper quiet Slack and GitHub polls (RIKER-0184)

49k diff chars, 13 files. Planted (added):

1. `packages/slack/src/token.ts:368` `names: new Map(this.names),`: In poll(), passing `new Map(this.names)` hands pollSlack a copy, so names it looks up via users.info are written to the copy and discarded, and the transport's cache never grows, so every poll re-fetches names it already knows (the cache should pass `this.names` directly).

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 4 | 5 | 6 | 0 | 1/1 | 1/1 | 1/1 | 1/3/2/0 | 67% | 33% | 6 | 0 | $0.211 | 97k/5k | 42s |
| opus-25k | 4 | 5 | 10 | 0 | 1/1 | 1/1 | 1/1 | 2/6/2/0 | 80% | 20% | 9 | 1 | $0.666 | 217k/10k | 97s |
| sonnet-50k | 2 | 3 | 10 | 0 | 1/1 | 1/1 | 1/1 | 2/6/2/0 | 80% | 20% | 9 | 1 | $0.183 | 55k/5k | 38s |
| opus-50k | 2 | 3 | 8 | 0 | 1/1 | 1/1 | 1/1 | 2/5/1/0 | 88% | 13% | 7 | 0 | $0.457 | 129k/7k | 66s |
| sonnet-100k | 1 | 1 | 6 | 0 | 1/1 | 1/1 | 1/1 | 2/2/2/0 | 67% | 33% | 6 | 0 | $0.141 | 34k/3k | 23s |
| opus-100k | 1 | 1 | 8 | 0 | 1/1 | 1/1 | 1/1 | 2/3/3/0 | 63% | 38% | 8 | 1 | $0.302 | 34k/5k | 41s |

## pr40: GitHub calls go through one client that reads rate-limit headers

70k diff chars, 13 files. Planted (added):

1. `packages/github/src/client.ts:239` `return p !== null && this.now() > p.until;`: The new isPaused compares with `>` instead of `<`, so it reports a budget as paused only after its pause has already expired and reports it free while it is still held.

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 5 | 6 | 9 | 0 | 1/1 | 1/1 | 1/1 | 1/5/3/0 | 67% | 33% | 9 | 5 | $0.344 | 152k/7k | 58s |
| opus-25k | 5 | 6 | 11 | 0 | 1/1 | 1/1 | 1/1 | 2/6/3/0 | 73% | 27% | 11 | 5 | $1.196 | 483k/15k | 156s |
| sonnet-50k | 3 | 4 | 7 | 0 | 1/1 | 1/1 | 1/1 | 1/3/3/0 | 57% | 43% | 7 | 2 | $0.252 | 107k/6k | 43s |
| opus-50k | 3 | 4 | 7 | 0 | 1/1 | 1/1 | 1/1 | 1/4/2/0 | 71% | 29% | 6 | 0 | $0.769 | 254k/10k | 98s |
| sonnet-100k | 1 | 1 | 5 | 0 | 1/1 | 1/1 | 1/1 | 1/2/2/0 | 60% | 40% | 5 | 1 | $0.203 | 92k/4k | 28s |
| opus-100k | 1 | 1 | 6 | 0 | 1/1 | 1/1 | 1/1 | 2/3/1/0 | 83% | 17% | 5 | 1 | $0.547 | 150k/8k | 71s |

## pr30: ctrl+o goes back from anywhere, also inside tmux (RIKER-0223)

106k diff chars, 10 files. Planted (added):

1. `packages/tui/src/components/agent-terminal.tsx:81` `const isAgent = () => props.onJump === undefined;`: The new isAgent helper compares onJump with `=== undefined`, which is inverted, so agents (which have onJump) are treated as non-agents and ctrl+e is sent to the agent instead of toggling the rail, while the editor/ghdash toggle the rail instead of receiving the key.

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k | 3 | 4 | 3 | 0 | 1/1 | 1/1 | 1/1 | 2/0/1/0 | 67% | 33% | 2 | 1 | $0.295 | 94k/4k | 27s |
| opus-25k | 3 | 4 | 2 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/1 | 50% | 0% | 2 | 1 | $0.759 | 284k/6k | 60s |
| sonnet-50k (= sonnet-25k) | 3 | 4 | 3 | 0 | 1/1 | 1/1 | 1/1 | 2/0/1/0 | 67% | 33% | 2 | 1 | – | 94k/4k | 27s |
| opus-50k (= opus-25k) | 3 | 4 | 2 | 0 | 1/1 | 1/1 | 1/1 | 1/0/0/1 | 50% | 0% | 2 | 1 | – | 284k/6k | 60s |
| sonnet-100k | 2 | 3 | 2 | 0 | 1/1 | 1/1 | 1/1 | 2/0/0/0 | 100% | 0% | 1 | 0 | $0.290 | 84k/4k | 29s |
| opus-100k | 2 | 3 | 3 | 0 | 1/1 | 1/1 | 1/1 | 2/1/0/0 | 100% | 0% | 2 | 1 | $0.762 | 368k/7k | 63s |

## pr37: Code reviews: one-pager, one task per PR, close on Post, guide context, review activity generator (RIKER-0229)

151k diff chars, 37 files. Planted (added):

1. `packages/github/src/review-context.ts:97` `.slice(0, THREADS_MAX)`: The THREADS_MAX cap is applied before filtering out threads with no comments, so empty threads consume cap slots and fewer threads with comments are shown than the cap allows.

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-50k | 5 | 6 | 12 | 0 | 0/1 | 0/1 | 1/1 | 1/8/3/0 | 75% | 25% | 12 | 12 | $0.547 | 142k/15k | 110s |
| opus-50k (skipped: the cap ($10) would be passed) | 5 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-100k (skipped: the cap ($10) would be passed) | 3 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-100k (skipped: the cap ($10) would be passed) | 3 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |

## pr51: Board tab 6, Docs: every link and doc in one list; links may be files on disk

220k diff chars, 25 files. Planted (added):

1. `packages/tui/src/components/docs-tab.tsx:396` `<text fg={theme.textMuted}>{`+${hidden() + 1} more`}</text>`: The "+N more" label uses hidden() + 1, so it overstates the number of owners not shown by one (for 5 owners it says +3 more when 2 are hidden).

| cell | batches | calls | findings | unpinned | found | pinned | near | bug/risk/nit/wrong | precision | nit rate | issues | unique | cost | tokens in/out | time |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| sonnet-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-25k (skipped: the cap ($10) would be passed) | 10 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-50k (skipped: the cap ($10) would be passed) | 6 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-50k (skipped: the cap ($10) would be passed) | 6 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| sonnet-100k (skipped: the cap ($10) would be passed) | 4 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
| opus-100k (skipped: the cap ($10) would be passed) | 4 | 0 | 0 | 0 | – | – | – | – | – | – | – | – | $0.000 | 0k/0k | 0s |
