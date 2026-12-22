// Which way Riker talks to Slack, from slack.transport in config.

import type { RikerConfig } from "@riker/core/config";
import type { Logger } from "@riker/core/log";
import type { Seams } from "@riker/core/seams";
import type { Store } from "@riker/core/store";
import { slackConfig, slackToken } from "./config";
import { ClaudeMcpTransport } from "./claude-mcp";
import { McpTransport } from "./mcp";
import type { SlackTransport } from "./shared";
import { TokenTransport } from "./token";

export function slackTransport(
  store: Store,
  config: RikerConfig,
  seams: Pick<Seams, "brain">,
  log?: Logger,
): SlackTransport {
  switch (slackConfig.of(config).transport) {
    case "claude-mcp":
      return new ClaudeMcpTransport({
        seams,
        store,
        model: slackConfig.of(config).model,
        server: slackConfig.of(config).mcpServer,
        log,
      });
    case "mcp":
      return new McpTransport();
    default:
      return new TokenTransport(slackToken(config), null, log);
  }
}

export type { SlackTransport } from "./shared";
