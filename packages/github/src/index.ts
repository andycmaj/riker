// GitHub as a plugin: its connector (notifications and PR status) and its
// way out (comments, approvals, merges). Core knows neither.

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Plugin,
  pluginEnv,
  type ReviewSource,
  type RikerPlugin,
} from "@riker/core/plugins";
import { GH_GET_TOOL, textArg, type AgentTool } from "@riker/core/agent-tools";
import { GithubClient, whyNotGettable, type GhRun } from "./client";
import { GithubConnector, type GithubOptions } from "./connector";
import { githubConfig, type GithubConfig } from "./config";
import { githubComment, type GithubComment } from "./draft";
import { githubReviews, type GraphqlRun } from "./review-context";
import { GithubSyncTarget } from "./sync-target";

export {
  GITHUB_LINES,
  GithubClient,
  GithubConnector,
  githubConfig,
  type GithubConfig,
  githubComment,
  type GithubComment,
  type GithubOptions,
};

// The Assistant's gh reads (core grants them on its shell: GH_READS).
const GITHUB_LINES = [
  "## GitHub",
  "Look up issues, PRs and runs with gh's read commands: gh pr view|list|diff|checks|status, gh issue view|list|status, gh search, gh run view|list, gh repo view. Nothing that writes (no comments, no gh api).",
];

// riker-tools gh-get, for an agent Riker serves its tools to.
function ghGetTool(client: GithubClient): AgentTool {
  return {
    name: GH_GET_TOOL,
    description:
      "GET one GitHub REST path, private repos included; never writes.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "a REST path with no leading slash: repos/owner/repo/pulls/N/comments",
        },
        jq: {
          type: "string",
          description: "filter the answer with this jq expression",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(_caller, args) {
      const path = textArg(args.path);
      const why = whyNotGettable(path);
      if (why) {
        return { ok: false, text: why };
      }
      const jq = textArg(args.jq) || undefined;
      return { ok: true, text: await client.get(path, jq) };
    },
  };
}

// The connector and client are made when the layer is built, over core's
// services; `connector` and `client` reach the last ones built (a test's).
export function githubPlugin(
  // `reviews` stands in for the GitHub read (the sim's PRs are not there).
  options: GithubOptions & {
    graphql?: GraphqlRun;
    reviews?: ReviewSource;
    run?: GhRun;
  } = {},
): RikerPlugin & {
  readonly connector: GithubConnector;
  readonly client: GithubClient;
} {
  let built: { connector: GithubConnector; client: GithubClient } | null = null;
  const layer = Layer.effect(
    Plugin,
    Effect.map(pluginEnv, (env) => {
      // One client, so one gate: the poll, a Send and the guide's reads all
      // wait out the same rate limit.
      const client = new GithubClient({
        run: options.run,
        clock: options.clock,
        store: env.store,
        log: env.log("github"),
        baseMs: () => githubConfig.of(env.config.get()).pollSeconds * 1000,
      });
      const connector = new GithubConnector(env, options, client);
      built = { connector, client };
      return Plugin.of({
        connectors: [connector],
        drafts: [githubComment(client)],
        reviews:
          options.reviews ??
          githubReviews(
            options.graphql ??
              ((query, vars) => client.graphql(query, vars, { owner: true })),
          ),
        tools: [ghGetTool(client)],
        syncTargets: [new GithubSyncTarget(client)],
        assistant: () => GITHUB_LINES,
      });
    }),
  );
  const made = () => {
    if (!built) {
      throw new Error("the github plugin's layer is not built");
    }
    return built;
  };
  return {
    name: "github",
    config: [githubConfig],
    layer,
    get connector() {
      return made().connector;
    },
    get client() {
      return made().client;
    },
  };
}
