# Why GitHub calls fail, and whether to leave gh

Measured on 2026-12-15 and 2026-12-16 on the owner's machine.

## The answer

The failures are a real GraphQL rate limit. Three ghdash processes ran
for 30 days from a deleted worktree. They spend the owner's whole
GraphQL budget (5000 points an hour) about 35 minutes into each window.
Riker, agents and the owner's own gh then get nothing until the reset.

A change of client does not fix this, because every client spends the
same budget. Riker keeps gh. The fix is to stop the orphan processes and
to keep ghdash from becoming an orphan again. One Riker bug came out of
the measurement and is fixed with a test (see the last section).

## Failure counts by cause

Source: `riker.log` from 2026-12-14 07:59 UTC to 2026-12-16 07:02 UTC
(47 hours, log level trace), the gate's `github.pause.*` keys in `kv`,
and `pr_status.error`.

| Cause | Count |
| --- | --- |
| Polls that ran | 1412 |
| Polls that failed | 0 |
| PR status reads refused by Riker's own reserve | 20 |
| Reserve pauses ("saving budget") | 6 |
| "github budget low" notices (GraphQL under 1000) | 51 |
| Primary rate limit refused by GitHub, seen by Riker | 0 |
| Secondary limit (abuse, retry-after) | 0 |
| 5xx or timeout | 0 |
| gh's own error (auth, spawn, parse) | 0 |
| GraphQL-only refusal of a REST-able call | 0 in Riker, 1 in an agent |
| `pr_status` rows with an error now | 0 of 174 |

Every Riker failure is the reserve. `GRAPHQL_RESERVE` stops Riker's
GraphQL calls under 1000 points, so Riker stops before GitHub refuses
it. All 51 low-budget notices are about GraphQL, and 44 of them fall at
minutes 31 to 38 of the hour. The REST budget was 31 to 38 used of 5000
each time it was sampled.

The agent's failure is the one in RIKER-0434: `gh pr create` said "API
rate limit already exceeded". It is the same spent GraphQL budget.
`gh pr create` uses GraphQL, and the REST call `gh api
repos/<o>/<r>/pulls` opened the PR at once because the REST budget was
almost unused.

## Who spends the GraphQL budget

A script read the endpoint's own headers (`x-ratelimit-used`) every 15
to 20 seconds. Beside them it read each local process's network bytes
(`nettop`). A second script listed connections to api.github.com
(`lsof`) every second.

- At 23:00 local time, with no work going on, the budget was 5000 of
  5000 used.
- At the reset (07:07:03 UTC), three bun processes started to talk to
  api.github.com, and the budget went from 0 to 455 in 3 minutes: about
  150 points a minute, or about 9000 an hour against a budget of 5000.
- Before the reset, the same three processes sent nothing. They wait for
  the reset, then spend again.
- All three are `bun dev` runs of ghdash, started on 2026-11-15 within 8
  minutes of each other, in a ghdash worktree that no longer exists.
  Their parents are gone (parent pid 1).
- ghdash polls its PR every 15 seconds (`DEFAULT_POLL_MS`). Three of
  them make 12 polls a minute, about 12 points each.
- Riker's poll costs a few points every 2 minutes. Its notifications are
  REST.

This explains the hourly pattern in the log. At about 150 points a
minute, the budget falls under Riker's reserve of 1000 about 27 minutes
after each reset. It runs out about 6 minutes later.

ghdash talks to GitHub through Octokit with its throttling plugin. The
plugin waits correctly for each reset, and it still spends the whole
budget each hour. The plugin sets the time to wait, not the amount to
spend.

## GitHub's GraphQL limit has two windows

At the same moment, two calls gave two different budgets:

- `gh api rate_limit` said GraphQL had 5000 left, with a reset at 20:30.
- `gh api graphql -i` said 1182 left in its headers, with a reset at
  20:06.

Over 15 minutes of samples, about one GraphQL answer in three came from
the second window, and both windows counted the spending. GitHub refuses
a call by the window that answers it. So `rate_limit` can say thousands
of points are left while `gh pr create` is refused, which is what
RIKER-0434 saw.

For Riker, this means:

- The live headers of a GraphQL answer are the only figure to trust.
  `GithubClient.settle()` already reads them before the `rate_limit`
  body.
- `GithubConnector.githubLimited()` still reads the `rate_limit` body
  (`limitedUntil`). For GraphQL it can say budget is left and pause for 5
  minutes, not until the reset. Through the client this path never runs,
  because the client pauses the budget first. Through the `api` seam (the
  sim) it does.

## The two options

| | (a) Keep gh, move failing calls to REST | (b) Octokit or fetch in `client.ts` |
| --- | --- | --- |
| Fixes the drain | No | No |
| Gives Riker more budget | Yes: REST is a separate 5000 an hour, almost unused | No: same budgets |
| New dependency | None | `@octokit/rest` and its plugins, or a token from `gh auth token` |
| Rate-limit headers | Already read on every `gh api -i` answer | Read from the response |
| Retry and backoff | `gate.ts`, unchanged | Plugins compete with `gate.ts` unless the gate drives them, so turn them off |
| Work | One change per call. PR status as REST is about 5 calls a PR. The search becomes `search/issues` plus checks. Send uses REST merge and review. | Rewrite `client.ts`, `spawnGh` and every test's fake gh. Keep `GhThrottled` and the gate. |
| Agent calls (`gh pr create`) | Unchanged: agents run gh themselves | Unchanged |

Option (b) adds nothing that the gate does not already do. Also, the only
client here that used Octokit's throttling is the one that spent the
budget. Option (a) can buy headroom while another process
spends GraphQL, but it costs many more calls per PR, and it treats the
symptom.

## Recommendation

1. Stop the three orphan ghdash processes now (the owner's call: pids
   31752, 42233 and 54331, parent 54330).
2. If ghdash loses its terminal (SIGHUP, stdin closed, or a parent pid
   of 1), make it exit. If its working directory is gone, make it exit.
   A poll interval tied to the budget is a second step.
3. Keep gh in Riker. Do not add Octokit.
4. Measure again for a day after step 1. If GraphQL still runs out, take
   option (a) for the calls that fail first: Send's `gh pr merge` and
   `gh pr review`, and a REST `pr create` for agents in riker-tools.

## The first step, done

GitHub answered a spent GraphQL budget with HTTP 200,
`X-Ratelimit-Remaining: 0` and this error. gh printed the message on
stderr and exited 1.

```json
{"errors":[{"type":"RATE_LIMIT","code":"graphql_rate_limit",
  "message":"API rate limit already exceeded for user ID N."}]}
```

The budget ran out at 07:38 UTC, 31 minutes after the reset, as the
measured rate predicted.

`client.ts` looked only for the documented type `RATE_LIMITED`. With
`RATE_LIMIT`, the answer passed as a success, and the caller then failed
on "no data". The gate paused the budget only by luck: headers that said
0 left fell under the reserve, so the pause said "saving budget", not
"rate limited". Headers from the other window did not pause it at all.

`graphqlLimited()` in `client.ts` now takes `RATE_LIMITED`, `RATE_LIMIT`
and code `graphql_rate_limit`. The test "GraphQL spent answers 200 with
type RATE_LIMIT, code graphql_rate_limit" in
`packages/github/test/client.test.ts` fails without the change and
passes with it.
