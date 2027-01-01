// Slack's parts of config.json: "slack" (the inbox poller and how Slack is
// reached) and "remote" (talking to the Assistant from Slack).

import * as Schema from "effect/Schema";
import { configSection, type RikerConfig } from "@riker/core/config";
import { SettingKind } from "@riker/core/settings";

const Seconds = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);

const SlackSchema = Schema.Struct({
  enabled: Schema.Boolean.annotate({
    setting: {
      label: "On",
      help: "Poll Slack for DMs, mentions and the channels below.",
    },
  }),
  transport: Schema.Literals(["token", "claude-mcp", "mcp"]).annotate({
    setting: {
      label: "Transport",
      help: "token: the Web API with a user token. claude-mcp: Claude with a Slack MCP (the claude.ai Slack connector), for when there is no token. mcp: reserved, not built.",
    },
  }),
  mcpServer: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "MCP server",
        help: "Which MCP server is Slack (a part of its name).",
        unset: "one named slack",
      },
    }),
  ),
  mcp: Schema.optionalKey(
    Schema.Struct({
      command: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
      url: Schema.optionalKey(Schema.String),
    }).annotate({
      setting: {
        label: "MCP client",
        help: 'Reserved for transport "mcp".',
        kind: SettingKind.json,
      },
    }),
  ),
  token: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "Token",
        help: "A user token (xoxp-): replies go back as you, not as a bot. SLACK_TOKEN in the environment wins over it.",
        secret: true,
      },
    }),
  ),
  pollSeconds: Seconds.annotate({
    setting: {
      label: "Poll every (s)",
      help: "How often Slack is read. Default 60, or 180 under claude-mcp, where every poll is a model turn.",
    },
  }),
  channels: Schema.mutable(Schema.Array(Schema.String)).annotate({
    setting: {
      label: "Channels",
      help: "Channel ids whose every message is triaged; elsewhere only DMs and mentions of you are.",
    },
  }),
  model: Schema.String.annotate({
    setting: {
      label: "Model",
      help: "Reads and sends Slack under transport claude-mcp.",
      suggest: ["haiku", "sonnet", "opus"],
    },
  }),
}).annotate({
  setting: {
    label: "Slack",
    help: "The Slack inbox poller, and how Slack is reached.",
    readAtStart: true,
  },
});

export type SlackConfig = typeof SlackSchema.Type;

// Under claude-mcp every poll is a model turn, so it polls less often unless
// told otherwise.
const CLAUDE_MCP_POLL_SECONDS = 180;
const CLAUDE_MCP_REMOTE_SECONDS = 60;

const SLACK_DEFAULTS: SlackConfig = {
  enabled: true,
  transport: "token",
  pollSeconds: 60,
  channels: [],
  model: "haiku",
};

export const slackConfig = configSection(
  "slack",
  SlackSchema,
  SLACK_DEFAULTS,
  (written, config) => ({
    ...SLACK_DEFAULTS,
    ...written,
    pollSeconds:
      written.pollSeconds ??
      (written.transport === "claude-mcp"
        ? CLAUDE_MCP_POLL_SECONDS
        : SLACK_DEFAULTS.pollSeconds),
    model: written.model ?? legacyModel(config) ?? SLACK_DEFAULTS.model,
  }),
);

function legacyModel(config: RikerConfig): string | undefined {
  const model = (config.brain as { slackModel?: unknown }).slackModel;
  return typeof model === "string" ? model : undefined;
}

// Talking to the Assistant from Slack (remote.ts): your messages in one
// conversation that only you are in reach Home, and its answers come back
// in the thread. Separate from slack.enabled (the inbound triage poller) and
// off until turned on. It reads and posts the way slack.transport says.
const RemoteSchema = Schema.Struct({
  enabled: Schema.Boolean.annotate({
    setting: {
      label: "On",
      help: "Talk to the Assistant from Slack. Separate from the Slack inbox poller.",
    },
  }),
  channel: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "Conversation",
        help: "Your self-DM (D...) or a private channel with only you in it. claude-mcp needs it.",
        unset: "your self-DM (token transport)",
      },
    }),
  ),
  pollSeconds: Seconds.annotate({
    setting: {
      label: "Poll every (s)",
      help: "Default 15 with a token, 60 under claude-mcp (each read is a turn).",
    },
  }),
  notify: Schema.mutable(
    Schema.Array(
      Schema.Literals(["finished", "waiting", "feedback", "checks"]),
    ),
  ).annotate({
    setting: {
      label: "Notify",
      help: "Posts in each task's own thread when its agent finished or waits for you, when a review waits on its PR (feedback) or its checks fail (checks).",
    },
  }),
}).annotate({
  setting: {
    label: "Slack remote",
    help: "Talking to the Assistant from Slack.",
    readAtStart: true,
  },
});

export type RemoteConfig = typeof RemoteSchema.Type;

const REMOTE_DEFAULTS: RemoteConfig = {
  enabled: false,
  pollSeconds: 15,
  notify: [],
};

export const remoteConfig = configSection(
  "remote",
  RemoteSchema,
  REMOTE_DEFAULTS,
  (written, config) => ({
    ...REMOTE_DEFAULTS,
    ...written,
    pollSeconds:
      written.pollSeconds ??
      (slackConfig.of(config).transport === "claude-mcp"
        ? CLAUDE_MCP_REMOTE_SECONDS
        : REMOTE_DEFAULTS.pollSeconds),
  }),
);

export function slackToken(config: RikerConfig): string | undefined {
  return process.env.SLACK_TOKEN ?? slackConfig.of(config).token;
}
