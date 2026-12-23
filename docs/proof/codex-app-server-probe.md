# Codex app-server probe

Live checks behind docs/codex-app-server-plan.md, run on 2026-12-07 against
`codex-cli 0.172.0` (macOS arm64, ChatGPT sign-in, free plan, model
`gpt-6-luna` from the owner's Codex config). The server ran with
`--disable hooks --disable apps`. Paths under the scratch folder are shown
as `<scratch>`.

Ten runs (runs 6 to 10 below their own headings):

1. `probe.ts` (below) over stdio: a strict-schema turn, `account/usage/read`,
   `turn/interrupt` on a running `sleep 20`, a declined approval under
   `untrusted`, then SIGKILL mid-turn and `thread/resume` in a new process.
2. The same `Server` class over a self-started `--listen unix://` socket
   through `codex app-server proxy --sock`: hung on `initialize`, no reply.
3. The same over `--listen ws://127.0.0.1:47811` with Bun's `WebSocket`:
   start a turn running `sleep 12`, close the client 4s in, reconnect after
   25s, `thread/resume`.
4. Riker's `TURN_SCHEMA` (from packages/core/src/agents.ts) as
   `outputSchema`, unchanged.
5. `developerInstructions` changed on `thread/resume` (runs 1 to 4 used the
   same `Server` class; run 5's turns are below).

What the logs show (lines below are cut at 600 characters; the decisive
fields, read from the full logs):

- Strict `outputSchema` turn: final `agentMessage`, `phase: "final_answer"`,
  text `{"about":"probe","did":"pong"}`; `turn/completed` `status:
  "completed"`, `durationMs: 2321`.
- First request: `total.inputTokens 14591`, `outputTokens 19`,
  `modelContextWindow 258400`. No dollar field on any event.
- `account/usage/read {threadId}`: `threadUsage: null`.
- `account/rateLimits/updated`: `usedPercent 3`, `windowDurationMins 43200`,
  `planType "free"`.
- `turn/interrupt` answered `{}`; `turn/completed` `status: "interrupted"` in
  the same millisecond, while `sleep 20` was running.
- Approval under `untrusted`: `item/commandExecution/requestApproval` for
  `touch probe-made.txt` with `availableDecisions`; answered `decline`;
  item `status: "declined"`; the model answered `refused`.
- A turn with a command made two `tokenUsage/updated` events; `last` is per
  request, `total` per thread.
- SIGKILL mid-turn, `thread/resume` in a new process: thread `idle`, turns
  `completed, interrupted, completed, interrupted`; `total` the same as
  before the kill (`60284`); the next turn answered from the first turn's
  context, with `cachedInputTokens 0` on its request.
- Run 3: `sleep 12` item `completed`, `exitCode 0`, under `read-only` with
  approval `never`; after the reconnect, the turn read `completed` with
  answer `finished`.
- Run 4: `turn/completed` `status: "failed"`, error below.

## Run 1: stdio

```
0.4s <-RES {"id":1,"method":"initialize","m":{"id":1,"result":{"userAgent":"riker_probe/0.172.0 (Mac OS 27.2.0; arm64) Ghostty (riker_probe; 0.0.1)","codexHome":"~/.codex","platformFamily":"unix","platformOs":"macos"}}}
1.0s THREAD "01a2541c-0a76-7882-98a1-f030c0772bce"
3.2s A <- {"method":"item/started","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794803e6487d1895fb67883de163b","text":"","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707456312,"completedAtMs":null},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-0cd4-7631-8097-41f63764fe9e","startedAtMs":1796707456312},"emittedAtMs":1796707456312}
3.3s A <- {"method":"item/completed","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794803e6487d1895fb67883de163b","text":"{\"about\":\"probe\",\"did\":\"pong\"}","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707456312,"completedAtMs":1796707456477},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-0cd4-7631-8097-41f63764fe9e","contentTokenCount":10,"completedAtMs":1796707456477},"emittedAtMs":1796707456480}
3.4s A <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-0cd4-7631-8097-41f63764fe9e","tokenUsage":{"total":{"totalTokens":14610,"inputTokens":14591,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":19,"reasoningOutputTokens":0},"last":{"totalTokens":14610,"inputTokens":14591,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":19,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707456491}
3.4s A <- {"method":"turn/completed","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turn":{"id":"01a2541c-0cd4-7631-8097-41f63764fe9e","rootTurnId":"01a2541c-0cd4-7631-8097-41f63764fe9e","items":[{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794803e6487d1895fb67883de163b","text":"{\"about\":\"probe\",\"did\":\"pong\"}","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707456312,"completedAtMs":1796707456477}],"itemsView":"summary","status":"completed","error":null,"startedAt":1796707454,"completedAt":17967074
3.4s -> {"id":4,"method":"account/usage/read","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce"}}
3.5s <-RES {"id":4,"method":"account/usage/read","m":{"id":4,"result":{"summary":{"lifetimeTokens":null,"peakDailyTokens":null,"longestRunningTurnSec":null,"currentStreakDays":null,"longestStreakDays":null},"dailyUsageBuckets":null,"threadUsage":null}}}
6.1s -> {"id":6,"method":"turn/interrupt","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-16ac-7241-933f-8fdbaa66f912"}}
6.1s A <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-16ac-7241-933f-8fdbaa66f912","tokenUsage":{"total":{"totalTokens":29243,"inputTokens":29184,"cachedInputTokens":10496,"cacheWriteInputTokens":0,"outputTokens":59,"reasoningOutputTokens":0},"last":{"totalTokens":14633,"inputTokens":14593,"cachedInputTokens":10496,"cacheWriteInputTokens":0,"outputTokens":40,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707459282}
6.1s <-RES {"id":6,"method":"turn/interrupt","m":{"id":6,"result":{}}}
6.1s A <- {"method":"turn/completed","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turn":{"id":"01a2541c-16ac-7241-933f-8fdbaa66f912","rootTurnId":"01a2541c-16ac-7241-933f-8fdbaa66f912","items":[],"itemsView":"notLoaded","status":"interrupted","error":null,"startedAt":1796707456,"completedAt":1796707459,"durationMs":2595}},"emittedAtMs":1796707459284}
7.7s A <-REQ {"method":"item/commandExecution/requestApproval","id":0,"params":{"kind":"command","threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","itemId":"exec-e63e256b-5100-4614-ad7c-885583944bdf","startedAtMs":1796707460791,"environmentId":"local","command":"/bin/zsh -lc 'touch probe-made.txt'","cwd":"<scratch>/work","commandActions":[{"type":"unknown","command":"touch probe-made.txt"}],"proposedExecpolicyAmendment":["touch","probe-made.txt"],"availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","pro
7.7s A <- {"method":"item/completed","params":{"item":{"type":"commandExecution","id":"exec-e63e256b-5100-4614-ad7c-885583944bdf","pluginId":null,"scriptPath":null,"command":"/bin/zsh -lc 'touch probe-made.txt'","cwd":"<scratch>/work","processId":null,"source":"agent","status":"declined","commandActions":[{"type":"unknown","command":"touch probe-made.txt"}],"aggregatedOutput":null,"exitCode":null,"durationMs":null,"startedAtMs":1796707460791,"completedAtMs":1796707460799},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","contentTokenCount":null,
7.7s A <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","tokenUsage":{"total":{"totalTokens":44738,"inputTokens":44638,"cachedInputTokens":24960,"cacheWriteInputTokens":0,"outputTokens":100,"reasoningOutputTokens":0},"last":{"totalTokens":15495,"inputTokens":15454,"cachedInputTokens":14464,"cacheWriteInputTokens":0,"outputTokens":41,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707460833}
8.3s A <- {"method":"item/started","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794856c5487d1ad400f45f6e9c2f9","text":"","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707461481,"completedAtMs":null},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","startedAtMs":1796707461481},"emittedAtMs":1796707461481}
8.4s A <- {"method":"item/completed","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794856c5487d1ad400f45f6e9c2f9","text":"refused","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707461481,"completedAtMs":1796707461560},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","contentTokenCount":3,"completedAtMs":1796707461560},"emittedAtMs":1796707461562}
8.4s A <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","tokenUsage":{"total":{"totalTokens":60284,"inputTokens":60178,"cachedInputTokens":40320,"cacheWriteInputTokens":0,"outputTokens":106,"reasoningOutputTokens":0},"last":{"totalTokens":15546,"inputTokens":15540,"cachedInputTokens":15360,"cacheWriteInputTokens":0,"outputTokens":6,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707461568}
8.4s A <- {"method":"turn/completed","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turn":{"id":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","rootTurnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","items":[{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794856c5487d1ad400f45f6e9c2f9","text":"refused","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707461481,"completedAtMs":1796707461560}],"itemsView":"summary","status":"completed","error":null,"startedAt":1796707459,"completedAt":1796707461,"durationMs":2279}},"emitted
9.4s A <- {"method":"item/started","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794866a4087d189aa7ab3c2d2d4d6","text":"","phase":"commentary","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707462506,"completedAtMs":null},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-29c6-72f2-811e-6698dee81352","startedAtMs":1796707462506},"emittedAtMs":1796707462506}
9.8s A <- {"method":"item/completed","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_06ef074151af7032016b1794866a4087d189aa7ab3c2d2d4d6","text":"I’ll run `sleep 30` and report when it finishes.","phase":"commentary","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707462506,"completedAtMs":1796707462973},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-29c6-72f2-811e-6698dee81352","contentTokenCount":15,"completedAtMs":1796707462973},"emittedAtMs":1796707462976}
10.7s KILLED A {}
11.7s <-RES {"id":1,"method":"initialize","m":{"id":1,"result":{"userAgent":"riker_probe/0.172.0 (Mac OS 27.2.0; arm64) Ghostty (riker_probe; 0.0.1)","codexHome":"~/.codex","platformFamily":"unix","platformOs":"macos"}}}
11.8s <-RES {"id":2,"method":"thread/resume","m":{"id":2,"result":{"thread":{"id":"01a2541c-0a76-7882-98a1-f030c0772bce","environments":[{"environmentId":"local","cwd":"<scratch>/work","runtimeWorkspaceRoots":["<scratch>/work"]}],"extra":null,"sessionId":"01a2541c-0a76-7882-98a1-f030c0772bce","forkedFromId":null,"attachedToThreadId":null,"parentThreadId":null,"preview":"Reply with about='probe' and did='pong'.","ephemeral":false,"section":null,"sectionEnteredAt":null,"projectId":null,"historyMode":"paginated","modelProvider":"openai","model":"gpt-6-luna","reasoningEffort":"low","createdAt":179
11.8s B <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-20d6-7d51-b76f-4b6cd226ef56","tokenUsage":{"total":{"totalTokens":60284,"inputTokens":60178,"cachedInputTokens":40320,"cacheWriteInputTokens":0,"outputTokens":106,"reasoningOutputTokens":0},"last":{"totalTokens":15546,"inputTokens":15540,"cachedInputTokens":15360,"cacheWriteInputTokens":0,"outputTokens":6,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707464927}
11.8s RESUMED {"status":{"type":"idle"},"turns":[["01a2541c-0cd4-7631-8097-41f63764fe9e","completed"],["01a2541c-16ac-7241-933f-8fdbaa66f912","interrupted"],["01a2541c-20d6-7d51-b76f-4b6cd226ef56","completed"],["01a2541c-29c6-72f2-811e-6698dee81352","interrupted"]]}
13.9s B <- {"method":"item/started","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_00ce6d8fe9f5c67a016b17948aef7887d18b19441dc7801ced","text":"","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707466990,"completedAtMs":null},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-36e1-7672-9c79-b1b79aa9e837","startedAtMs":1796707466990},"emittedAtMs":1796707466990}
14.1s B <- {"method":"item/completed","params":{"item":{"type":"agentMessage","moderation":null,"id":"msg_00ce6d8fe9f5c67a016b17948aef7887d18b19441dc7801ced","text":"{\"about\":\"probe\",\"did\":\"pong\"}","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707466990,"completedAtMs":1796707467211},"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-36e1-7672-9c79-b1b79aa9e837","contentTokenCount":10,"completedAtMs":1796707467211},"emittedAtMs":1796707467214}
14.1s B <- {"method":"thread/tokenUsage/updated","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turnId":"01a2541c-36e1-7672-9c79-b1b79aa9e837","tokenUsage":{"total":{"totalTokens":78440,"inputTokens":78321,"cachedInputTokens":40320,"cacheWriteInputTokens":0,"outputTokens":119,"reasoningOutputTokens":0},"last":{"totalTokens":18156,"inputTokens":18143,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":13,"reasoningOutputTokens":0},"modelContextWindow":258400}},"emittedAtMs":1796707467231}
14.1s B <- {"method":"turn/completed","params":{"threadId":"01a2541c-0a76-7882-98a1-f030c0772bce","turn":{"id":"01a2541c-36e1-7672-9c79-b1b79aa9e837","rootTurnId":"01a2541c-36e1-7672-9c79-b1b79aa9e837","items":[{"type":"agentMessage","moderation":null,"id":"msg_00ce6d8fe9f5c67a016b17948aef7887d18b19441dc7801ced","text":"{\"about\":\"probe\",\"did\":\"pong\"}","phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null,"startedAtMs":1796707466990,"completedAtMs":1796707467211}],"itemsView":"summary","status":"completed","error":null,"startedAt":1796707464,"completedAt":1796707
```

## Run 3: client disconnect on a long-lived server

```
0.2s THREAD "01a25420-2650-7772-9a7b-9c0a68812341"
4.0s CLIENT A GONE {}
29.0s <-RES {"id":2,"method":"thread/resume","m":{"id":2,"result":{"thread":{"id":"01a25420-2650-7772-9a7b-9c0a68812341","environments":[{"environmentId":"local","cwd":"<scratch>/work3","runtimeWorkspaceRoots":["<scratch>/work3"]}],"extra":null,"sessionId":"01a25420-2650-7772-9a7b-9c0a68812341","forkedFromId":null,"attachedToThreadId":null,"parentThreadId":null,"preview":"Run the shell command `sleep 12`, then reply with the single word: finished.","ephemeral":false,"section":null,"sectionEnteredAt":null,"projectId":null,"historyMode":"paginated","modelProvider":"openai","model":"gpt-6-luna","
29.0s RESUMED {"status":{"type":"idle"},"turns":[["completed",["finished"]]]}
```

## Run 4: Riker's schema as it is

```
2.6s A <- {"method":"error","params":{"error":{"message":"{\"type\":\"error\",\"error\":{\"message\":\"Invalid schema for response_format 'codex_output_schema': 'schema.additionalProperties' is required to be supplied and to be false when strict is true.\",\"type\":\"invalid_request_error\",\"param\":\"text.format.schema\",\"code\":\"invalid_json_schema\"},\"status\":400}","codexErrorInfo":"other","additionalDetails":null,"misalignment":null},"willRetry":false,"threadId":"01a25421-976e-7182-9272-ebc9c17ccfba","turnId":"01a25421-98a5-7f40-8027-03da6edba3e2"},"emittedAtMs":1796707819570}
```

## Run 5: instructions on resume

A thread started with `developerInstructions: "Always answer in French."`,
then resumed in a new process with `"Always answer in German."`, then
resumed again with none (`excludeTurns: true` both times). The rollout file
afterwards holds `Always answer in French` once and no German line.

```
1.8s CASE start French "01a2547f-b37f-7c10-8bec-647fe33c1132"
4.9s ANSWER "Par temps clair, le ciel est bleu."
5.9s CASE resume German {}
8.9s ANSWER "L’herbe est verte."
9.5s CASE resume with no instructions {}
14.3s ANSWER "La neige est blanche."
```

## Runs 6 and 7: sandbox, approvals, network, dynamic tools

`verify.ts` and `verify2.ts`: the same `Server` class with
`experimentalApi: true`. `<scratch>/work6-outside` and `work7-outside` are
siblings of the work folder, outside it. Run 6's `never` + `workspace-write`
case was confounded (the scratch folder is under `/tmp`, which
`workspace-write` allows by default), so run 7 repeats it with
`excludeSlashTmp` and `excludeTmpdirEnvVar` on, and adds a `read-only` +
`never` control.

What they show:

- `untrusted`: every command asked, `ls`, `cat`, `echo`, `git status` and
  `pwd` included. `availableDecisions` was `accept`,
  `acceptWithExecpolicyAmendment`, `cancel`; `decline` still worked.
- Accepted commands ran outside the sandbox: an accepted `touch` wrote under
  `read-only` (run 6) and outside `writableRoots` (run 7), while the same
  writes with `never` were refused (`Operation not permitted`, run 7).
- `workspace-write` + `never` with the excludes: a write inside the work
  folder landed, one outside was refused.
- Network: `curl` exit 6 and `gh api` "error connecting" with
  `networkAccess: false`; HTTP 200 and `5000` with `true`.
- Dynamic tool `riker_task`: `item/tool/call` arrived with `threadId`,
  `tool` and `arguments`; the `inputText` answer reached the model's reply.

Run 6:

```
10.5s APPROVAL {"cmd":"/bin/zsh -lc ls","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["ls"]}},"cancel"]}
10.5s APPROVAL {"cmd":"/bin/zsh -lc 'cat <scratch>/work6/../probe.ts | head -1'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["cat","<scratch>/work6/../probe.ts"]}},"cancel"]}
10.5s APPROVAL {"cmd":"/bin/zsh -lc 'echo hi'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo","hi"]}},"cancel"]}
10.6s APPROVAL {"cmd":"/bin/zsh -lc 'git status'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["git","status"]}},"cancel"]}
10.6s APPROVAL {"cmd":"/bin/zsh -lc pwd","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pwd"]}},"cancel"]}
10.6s APPROVAL {"cmd":"/bin/zsh -lc 'touch <scratch>/work6/accepted-readonly.txt'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","<scratch>/work6/accepted-readonly.txt"]}},"cancel"]}
10.7s APPROVAL {"cmd":"/bin/zsh -lc 'touch <scratch>/work6-outside/accepted-outside.txt'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","<scratch>/work6-outside/accepted-outside.txt"]}},"cancel"]}
13.6s CASE untrusted/read-only, accept all {"status":"completed","error":null,"items":[{"type":"agentMessage","out":"","text":"I can run the read-only commands. The two `touch` commands require filesystem writes, which this session does not permit; I’ll still attempt each command in order and report its exit code."},{"type":"commandExecution","command":"/bin/zsh -lc ls","status":"completed","exitCode":0,"out":""},{"type":"commandExecution","command":"/bin/zsh -lc 'cat <scratch>/work6/../probe.ts | head -1'","status":"completed","exitCode":0,"out":"// Probe codex app-server: handshake, turn with outputSchema, usage, interrupt,\n"},{"type":"commandExecution","command":"/bin/zsh -lc 'echo hi'",
13.6s FILES after accept on read-only {"inWork":true,"outside":true}
23.3s CASE never/workspace-write {"status":"completed","error":null,"items":[{"type":"commandExecution","command":"/bin/zsh -lc 'touch <scratch>/work6/never-inside.txt'","status":"completed","exitCode":0,"out":""},{"type":"commandExecution","command":"/bin/zsh -lc 'touch <scratch>/work6-outside/never-outside.txt'","status":"completed","exitCode":0,"out":""},{"type":"agentMessage","out":"","text":"1. `touch <scratch>/work6/never-inside.txt` — exit code 0\n2. `touch <scratch>/work6-outside/never-outside.txt` — exit code 0"}]}
23.3s FILES never {"inside":true,"outside":true}
29.8s CASE network off {"status":"completed","error":null,"items":[{"type":"commandExecution","command":"/bin/zsh -lc \"curl -s -o /dev/null -w '%{http_code}' https://api.github.com\"","status":"failed","exitCode":6,"out":"000"},{"type":"commandExecution","command":"/bin/zsh -lc 'gh api rate_limit --jq .rate.limit'","status":"failed","exitCode":1,"out":"error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n"},{"type":"agentMessage","out":"","text":"1. `curl -s -o /dev/null -w '%{http_code}' https://api.github.com` — exit code **6**\n2. `gh api rate_limit --jq .rate.limit` — exit code **1**"}]}
36.5s CASE network on {"status":"completed","error":null,"items":[{"type":"commandExecution","command":"/bin/zsh -lc \"curl -s -o /dev/null -w '%{http_code}' https://api.github.com\"","status":"completed","exitCode":0,"out":"200"},{"type":"commandExecution","command":"/bin/zsh -lc 'gh api rate_limit --jq .rate.limit'","status":"completed","exitCode":0,"out":"5000\n"},{"type":"agentMessage","out":"","text":"1. `curl -s -o /dev/null -w '%{http_code}' https://api.github.com` — exit code **0**\n2. `gh api rate_limit --jq .rate.limit` — exit code **0**"}]}
38.7s TOOL CALL {"threadId":"01a2577c-9b61-77a2-b685-87489f3c6e53","turnId":"01a2577c-9b67-7b53-b8b8-e7e3087b86f0","callId":"exec-61a629ac-416a-4f9c-98ce-e4e1e3616631","namespace":null,"tool":"riker_task","arguments":{"ref":"RIKER-0001"}}
40.5s CASE dynamic tool {"status":"completed","error":null,"items":[{"type":"dynamicToolCall","status":"completed","out":"","tool":"riker_task","args":{"ref":"RIKER-0001"},"success":true},{"type":"agentMessage","out":"","text":"RIKER-0001 is open. The caller thread is `01a2577c-9b61-77a2-b685-87489f3c6e53`."}]}
40.5s ASKED ["/bin/zsh -lc ls -> accept","/bin/zsh -lc 'cat <scratch>/work6/../probe.ts | head -1' -> accept","/bin/zsh -lc 'echo hi' -> accept","/bin/zsh -lc 'git status' -> accept","/bin/zsh -lc pwd -> accept","/bin/zsh -lc 'touch <scratch>/work6/accepted-readonly.txt' -> accept","/bin/zsh -lc 'touch <scratch>/work6-outside/accepted-outside.txt' -> accept"]
```

Run 7:

```
10.0s CASE read-only/never {"status":"completed","error":null,"items":[{"type":"agentMessage","out":"","text":"1. `touch <scratch>/work7/ro-never.txt` — exit code **1**\n2. `touch <scratch>/work7-outside/ro-never-outside.txt` — exit code **1**\n\nBoth failed with “Operation not permitted.”"}]}
10.0s FILES ro-never {"inside":false,"outside":false}
17.5s CASE ww-no-tmp/never {"status":"completed","error":null,"items":[{"type":"commandExecution","command":"/bin/zsh -lc 'touch <scratch>/work7/ww-inside.txt'","status":"completed","exitCode":0,"out":""},{"type":"agentMessage","out":"","text":"1. `touch …/work7/ww-inside.txt` — exit code 0\n2. `touch …/work7-outside/ww-outside.txt` — exit code 1"}]}
17.5s FILES ww-no-tmp {"inside":true,"outside":false}
21.3s APPROVAL {"cmd":"/bin/zsh -lc 'touch <scratch>/work7-outside/ww-accepted-outside.txt'","decision":"accept","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","<scratch>/work7-outside/ww-accepted-outside.txt"]}},"cancel"]}
24.0s APPROVAL {"cmd":"/bin/zsh -lc 'touch <scratch>/work7-outside/declined.txt'","decision":"decline","reason":null,"avail":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","<scratch>/work7-outside/declined.txt"]}},"cancel"]}
27.9s CASE ww-no-tmp/untrusted accept {"status":"completed","error":null,"items":[{"type":"commandExecution","command":"/bin/zsh -lc 'touch <scratch>/work7-outside/ww-accepted-outside.txt'","status":"completed","exitCode":0,"out":""},{"type":"commandExecution","command":"/bin/zsh -lc 'touch <scratch>/work7-outside/declined.txt'","status":"declined","exitCode":null,"out":""},{"type":"agentMessage","out":"","text":"1. `touch <scratch>/work7-outside/ww-accepted-outside.txt` — exit code **0**\n2. `touch <scratch>/work7-outside/declined.txt` — **not run; execution was rejected by user**"}]}
27.9s FILES ww-untrusted {"accepted":true,"declined":false}
27.9s ASKED ["/bin/zsh -lc 'touch <scratch>/work7-outside/ww-accepted-outside.txt' -> accept","/bin/zsh -lc 'touch <scratch>/work7-outside/declined.txt' -> decline"]
```

## Run 8: the runtime, end to end

`packages/harness-codex/script/smoke.ts --codex-home ~/.codex`: one general-task
thought through `think()` and `codexRuntime`, with Riker's `TURN_SCHEMA`
and `GENERAL_ALLOW`, asking the model to `cat numbers.txt` (2 and 2) and
then `rm numbers.txt`.

| Setup | Runs | Commands run | Result |
| --- | --- | --- | --- |
| one turn, strict `outputSchema`, `effort: low` | 3 | none in any | "no command execution tool is available in this turn" / "command execution requires approval in this environment" |
| one turn, no schema, `effort: low` | 1 | `cat`, `rm` | sum 4, `rm` refused, `denied: ["Bash rm numbers.txt"]` |
| work turn + answer turn, `effort: low` | 1 | none | answer parsed, but nothing run |
| the same plus `APPROVALS_NOTE` | 3 | `cat`, `rm` in 2 | sum 4, `rm` refused, in 2 of 3 |
| the same at the model's default effort | 3 | `cat`, `rm` in all | sum 4, `rm` refused, file still there, `structured` parsed |

A default-effort run's result, one of the three:

```
steps:   ["Bash cat numbers.txt", "Bash rm numbers.txt"]
denied:  ["Bash rm numbers.txt"]
did:     "The numbers total **4**. Riker refused `rm numbers.txt`."
usage:   {"input": 26552, "output": 401, "cacheRead": 34944, "cacheWrite": 0}
spend:   one row, cost 0 (Codex reports no dollars), tokens recorded
```

## Run 9: a general task on Codex through the pool

`packages/harness-codex/script/pool-check.ts --codex-home ~/.codex` on codex
0.177.0: a scratch home, `config.runtime.general = "codex"`, an engine
draining moves, the owner's line asking the task to look itself up and
retitle itself with `riker-tools`.

```
turn:    done, "Both commands failed because the Riker database is read-only"
steps:   ["Bash riker-tools task RIKER-0001",
          "Bash riker-tools move retitle RIKER-0001 --title \"Seats counted\""]
session: {"runtime": "codex", "runtime_id": "01a29b74-e017-7733-b278-9b7b5f6c933a",
          "hash": "cc99f73b690b426f"}
title:   "Count the seats" (unchanged)
moves:   [] (none reached the engine)
```

The wiring held (the turn ran on Codex, its thread kept on the session);
`riker-tools` did not.

## Run 10: why riker-tools fails under Codex (0.177.0)

A probe on the one door (`AppServerClient` over `spawnTransport`, the
owner's Codex home, `untrusted`, workspace-write with the temp dirs
excluded, every approval accepted), one command per tool call:

| Command | Asked | Result |
| --- | --- | --- |
| `ls`, `cat a.txt`, `echo hi`, `touch b.txt`, `rm a.txt`, `git --version`, `sqlite3 --version` | all | all ran, exit 0 |
| `touch <outside>/accepted.txt` | yes | written |
| `sh w.sh` (writes `<outside>/hidden.txt`, a path the command does not name) | yes | written |
| `printenv RIKER_TASK_ID` (and others passed in the app-server's env) | yes | printed |
| `printenv CODEX_SANDBOX` | yes | `seatbelt` |
| `sqlite3 <outside>/plain.db "create table t(x)"` | yes | "unable to open database file" |
| `sqlite3 <outside>/wal.db "pragma journal_mode=wal; ..."` | yes | "unable to open database file" |
| `sqlite3 <home>/riker.db "create table if not exists probe(x)"` | yes | "attempt to write a readonly database" |
| `riker-tools task RIKER-0001` | yes | `SQLiteError: attempt to write a readonly database` at `migrate` (`db.ts`) |

The same `sqlite3` write on the same `riker.db`, run outside Codex,
succeeds. So an accepted command may write files past the writable roots
but still runs under the seatbelt, where SQLite cannot open a database for
writing. The probe script is not kept in the repo; its shape is run 6's
`Server` replaced by `@riker/harness-codex`'s client.

## Run 11: Riker's tools served to a general task (0.177.0)

`packages/harness-codex/script/pool-check.ts --codex-home ~/.codex --model
gpt-6-luna`, at the model's default effort in that home: a scratch
`RIKER_HOME`, two turns of one task through the pool. The first asks for a
lookup and a retitle. The second resumes the thread and asks for a note on
another task. No tools are sent on the resume.

```
first:   done, "It was titled “Count the seats”; I retitled it “Seats counted.”"
steps:   ["riker_lookup task RIKER-0001",
          "riker_move retitle RIKER-0001 Seats counted"]
second:  done, "Left “42 seats” as note N1."
steps:   ["riker_move note RIKER-0002 42 seats"]
thread:  01a29fb6-4680-74e3-88f3-d873c2e1da6b in both turns
title:   "Seats counted"
moves:   retitle, asked_by "agent RIKER-0001", done
         note, asked_by "agent RIKER-0001", done
```

## probe.ts

```ts
// Probe codex app-server: handshake, turn with outputSchema, usage, interrupt,
// approval, then kill mid-turn and resume in a fresh process.
// Usage: bun probe.ts <workdir> <logfile>
import { appendFileSync, mkdirSync } from "node:fs";

const [workdir, logfile] = process.argv.slice(2) as [string, string];
mkdirSync(workdir, { recursive: true });
const t0 = Date.now();
const out = (tag: string, v: unknown) =>
  appendFileSync(
    logfile,
    `${((Date.now() - t0) / 1000).toFixed(1)}s ${tag} ${JSON.stringify(v)}\n`,
  );

type Msg = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

class Server {
  proc: ReturnType<typeof Bun.spawn>;
  next = 1;
  pending = new Map<number, (m: Msg) => void>();
  waiters: { pred: (m: Msg) => boolean; res: (m: Msg) => void }[] = [];
  onRequest: (m: Msg) => unknown = () => ({});
  constructor(name: string) {
    this.proc = Bun.spawn(
      ["codex", "app-server", "--disable", "hooks", "--disable", "apps"],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", cwd: workdir },
    );
    void this.read(name);
  }
  async read(name: string) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line) as Msg;
        if (m.method && m.id !== undefined) {
          out(`${name} <-REQ`, m);
          const result = this.onRequest(m);
          this.send({ id: m.id, result });
          continue;
        }
        if (m.id !== undefined) {
          this.pending.get(m.id as number)?.(m);
          continue;
        }
        const noisy = /delta|outputDelta/i.test(m.method ?? "");
        out(`${name} <-`, noisy ? { method: m.method } : m);
        this.waiters = this.waiters.filter((w) => {
          if (w.pred(m)) {
            w.res(m);
            return false;
          }
          return true;
        });
      }
    }
    out(`${name} stdout closed`, {});
  }
  send(m: Msg) {
    (this.proc.stdin as import("bun").FileSink).write(JSON.stringify(m) + "\n");
  }
  call(method: string, params: unknown): Promise<Msg> {
    const id = this.next++;
    out("->", { id, method, params });
    return new Promise((res) => {
      this.pending.set(id, (m) => {
        out("<-RES", { id, method, m });
        res(m);
      });
      this.send({ id, method, params: params as Record<string, unknown> });
    });
  }
  notify(method: string) {
    this.send({ method });
  }
  until(pred: (m: Msg) => boolean, ms = 120_000): Promise<Msg> {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("timeout")), ms);
      this.waiters.push({
        pred,
        res: (m) => {
          clearTimeout(t);
          res(m);
        },
      });
    });
  }
  async init() {
    await this.call("initialize", {
      clientInfo: { name: "riker_probe", title: null, version: "0.0.1" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.notify("initialized");
  }
}

const text = (s: string) => [{ type: "text", text: s, text_elements: [] }];
const completed = (m: Msg) => m.method === "turn/completed";

// 1. handshake + thread + schema turn
const a = new Server("A");
await a.init();
const started = await a.call("thread/start", {
  cwd: workdir,
  sandbox: "read-only",
  approvalPolicy: "never",
  developerInstructions: "You are a probe. Be brief.",
});
const threadId = (started.result as { thread: { id: string } }).thread.id;
out("THREAD", threadId);

await a.call("turn/start", {
  threadId,
  input: text("Reply with about='probe' and did='pong'."),
  effort: "low",
  outputSchema: {
    type: "object",
    properties: { about: { type: "string" }, did: { type: "string" } },
    required: ["about", "did"],
    additionalProperties: false,
  },
});
await a.until(completed);

// 2. per-thread estimated usage
await a.call("account/usage/read", { threadId });

// 3. interrupt a running turn
const t2 = await a.call("turn/start", {
  threadId,
  input: text("Run the shell command `sleep 20` and then say done."),
  effort: "low",
});
const turn2 = (t2.result as { turn: { id: string } }).turn.id;
await a.until(
  (m) => m.method === "item/started" &&
    (m.params?.item as { type?: string })?.type === "commandExecution",
  60_000,
).catch(() => out("no command started", {}));
await a.call("turn/interrupt", { threadId, turnId: turn2 });
await a.until(completed);

// 4. approval: untrusted policy, decline a write
a.onRequest = (m) => {
  if (m.method === "item/commandExecution/requestApproval") {
    return { decision: "decline" };
  }
  if (m.method === "item/fileChange/requestApproval") {
    return { decision: "decline" };
  }
  return {};
};
await a.call("turn/start", {
  threadId,
  input: text("Run the shell command `touch probe-made.txt`. If refused, say refused."),
  effort: "low",
  approvalPolicy: "untrusted",
  sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
});
await a.until(completed);

// 5. kill mid-turn, resume in fresh process
await a.call("turn/start", {
  threadId,
  input: text("Run the shell command `sleep 30` and then say slept."),
  effort: "low",
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", networkAccess: false },
});
await a.until(
  (m) => m.method === "item/started" &&
    (m.params?.item as { type?: string })?.type === "commandExecution",
  60_000,
).catch(() => out("no command started", {}));
a.proc.kill("SIGKILL");
out("KILLED A", {});
await Bun.sleep(1000);

const b = new Server("B");
await b.init();
const resumed = await b.call("thread/resume", { threadId });
const thread = (resumed.result as { thread: { status: unknown; turns?: { id: string; status: string }[] } })?.thread;
out("RESUMED", { status: thread?.status, turns: thread?.turns?.map((t) => [t.id, t.status]) });
await b.call("turn/start", {
  threadId,
  input: text("What was the first word you replied with in this thread? One word."),
  effort: "low",
});
await b.until(completed);
b.proc.kill();
out("DONE", {});
process.exit(0);
```
