// Which way Riker talks to Slack, from slack.transport in config.

import type { RikerConfig } from "@riker/core/config";
import type { Seams } from "@riker/core/seams";
import { slackConfig, slackToken } from "./config";
import { ClaudeMcpTransport } from "./claude-mcp";
import { McpTransport } from "./mcp";
import type { SlackTransport } from "./shared";
import { TokenTransport } from "./token";

export function slackTransport(
  config: RikerConfig,
  seams: Pick<Seams, "brain">,
): SlackTransport {
  switch (slackConfig.of(config).transport) {
    case "claude-mcp":
      return new ClaudeMcpTransport({
        seams,
        model: slackConfig.of(config).model,
        server: slackConfig.of(config).mcpServer,
      });
    case "mcp":
      return new McpTransport();
    default:
      return new TokenTransport(slackToken(config));
  }
}

export type { SlackTransport } from "./shared";
