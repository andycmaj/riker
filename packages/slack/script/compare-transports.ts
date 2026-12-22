// Polls Slack once through the token transport and once through claude-mcp
// over the same window, and says what each found that the other did not:
// run it before setting slack.transport to token, so triage is known to get
// the same messages. Reads config.json and the open Slack tasks' threads
// under RIKER_HOME; writes nothing, and moves no poller's cursor. The
// claude-mcp side is one model turn (slack.model).
//
//   SLACK_TOKEN=xoxp-... bun packages/slack/script/compare-transports.ts [--hours 6]

import { claudeRuntime } from "@riker/harness-claude";
import { loadConfig } from "@riker/core/config";
import { openDb } from "@riker/core/db";
import { makeStore } from "@riker/core/store";
import { TaskStatus } from "@riker/core/types";
import { ClaudeMcpTransport } from "../src/claude-mcp";
import { diffPolls, since } from "../src/compare";
import { remoteConfig, slackConfig, slackToken } from "../src/config";
import { EMPTY_CURSOR, type PollContext } from "../src/shared";
import { TokenTransport } from "../src/token";

const hoursAt = process.argv.indexOf("--hours");
const hours = hoursAt > 0 ? Number(process.argv[hoursAt + 1]) : 6;
if (!(hours > 0)) {
  console.error("--hours takes a number above 0");
  process.exit(2);
}

const store = makeStore(openDb());
const config = loadConfig();
const slack = slackConfig.of(config);
const token = slackToken(config);
if (!token) {
  console.error("no Slack token: set SLACK_TOKEN (a user token, xoxp-)");
  process.exit(2);
}

const ctx: PollContext = {
  cursor: EMPTY_CURSOR,
  watchChannels: slack.channels,
  trackedThreads: store
    .listTasks()
    .filter(
      (t) =>
        t.status !== TaskStatus.done &&
        t.thread_key?.startsWith("slack:") &&
        !t.thread_key.endsWith(":dm"),
    )
    .map((t) => t.thread_key!.slice("slack:".length)),
  firstLookSeconds: hours * 3600,
};
const from = Date.now() / 1000 - ctx.firstLookSeconds;
// The remote's conversation is never inbox, whichever transport reads it.
const own = remoteConfig.of(config).channel;
const inbox = (list: Awaited<ReturnType<TokenTransport["poll"]>>) =>
  since(list.messages, from).filter((m) => m.meta?.channel !== own);

const mcp = new ClaudeMcpTransport({
  seams: { brain: claudeRuntime },
  store,
  model: slack.model,
  server: slack.mcpServer,
});
try {
  const [byToken, byMcp] = await Promise.all([
    new TokenTransport(token).poll(ctx).then(inbox),
    mcp.poll(ctx).then(inbox),
  ]);
  const diff = diffPolls(byToken, byMcp);
  console.log(
    `last ${hours}h: token ${byToken.length}, claude-mcp ${byMcp.length}, both ${diff.both}`,
  );
  const show = (label: string, ids: string[]) => {
    if (ids.length) {
      console.log(`\n${label} (${ids.length}):`);
      for (const id of ids) {
        console.log(`  ${id}`);
      }
    }
  };
  show("only token", diff.onlyA);
  show("only claude-mcp", diff.onlyB);
  show("read differently (token vs claude-mcp)", diff.differ);
  if (byMcp.length >= 50) {
    console.log("\nclaude-mcp returns at most 50: try fewer --hours");
  }
} finally {
  mcp.stop();
}
