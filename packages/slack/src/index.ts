// Slack as a plugin: the inbox poller, the owner's remote line to the
// Assistant, replies out through the poller's transport, and the hold on
// moves the Assistant asks for while answering Slack. Core knows none of it.

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type MoveGuard,
  Plugin,
  pluginEnv,
  type RikerPlugin,
} from "@riker/core/plugins";
import {
  CONFIRM_MINUTES,
  CONFIRM_MOVES,
  holdForYes,
  SLACK_ASKER,
} from "./confirm";
import { RemoteConnector, SlackConnector } from "./connector";
import type { RemoteLink } from "./remote";
import type { SlackTransport } from "./shared";
import { remoteConfig, slackConfig } from "./config";
import { slackReply, type SlackReply } from "./draft";

export { RemoteConnector, SlackConnector, slackReply, type SlackReply };
export {
  remoteConfig,
  slackConfig,
  slackToken,
  type RemoteConfig,
  type SlackConfig,
} from "./config";

export interface SlackOptions {
  // Replace what config picks (tests).
  transport?: SlackTransport;
  remoteLink?: RemoteLink;
}

// From Slack, work is started or ended only on the owner's own yes there.
export const confirmGuard: MoveGuard = (store, verb, args, by) =>
  by === SLACK_ASKER && CONFIRM_MOVES.has(verb)
    ? holdForYes(store, verb, args)
    : null;

// Built in its layer over core's services, which closes the poller's
// transport and the remote's link as it ends. `poller` and `remote` reach
// the last ones built (a test's).
export function slackPlugin(options: SlackOptions = {}): RikerPlugin & {
  readonly poller: SlackConnector;
  readonly remote: RemoteConnector;
} {
  let built: { poller: SlackConnector; remote: RemoteConnector } | null = null;
  const layer = Layer.effect(
    Plugin,
    Effect.gen(function* () {
      const env = yield* pluginEnv;
      const poller = new SlackConnector(env, options.transport);
      const remote = new RemoteConnector(env, options.remoteLink);
      built = { poller, remote };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          poller.close();
          remote.close();
        }),
      );
      return Plugin.of({
        connectors: [poller, remote],
        drafts: [slackReply((action) => poller.send(action))],
        guards: [confirmGuard],
        assistant: slackAssistant,
      });
    }),
  );
  const made = () => {
    if (!built) {
      throw new Error("the slack plugin's layer is not built");
    }
    return built;
  };
  return {
    name: "slack",
    config: [slackConfig, remoteConfig],
    layer,
    get poller() {
      return made().poller;
    },
    get remote() {
      return made().remote;
    },
  };
}

export function slackAssistant(): string[] {
  return [
    "## Slack",
    `- A line from Slack is answered in Slack: a few short lines, no tables. There, start, stop, done, ignore and project_archive are held for the owner's own yes in that thread (it lapses after ${CONFIRM_MINUTES} minutes): the move answers 'held', and you say plainly what it will do. Never call it again or say it is done.`,
  ];
}
