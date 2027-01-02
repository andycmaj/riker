// Slack's two connectors. The poller reads watched channels, DMs and the
// threads of open tasks into the inbox through the transport config picks
// (transport.ts). The remote is the owner's own line to the Assistant
// (remote.ts, docs/slack-remote.md): opt-in, and never inbox.

import * as Schedule from "effect/Schedule";
import { errorMessage, type Logger } from "@riker/core/log";
import { paths } from "@riker/core/paths";
import type {
  Connector,
  ConnectorContext,
  ConnectorStatus,
  PluginEnv,
} from "@riker/core/plugins";
import { claimSlackSelf, runRules, seeSlackProfile } from "@riker/core/people";
import type { Store } from "@riker/core/store";
import { isSlackUser } from "@riker/core/subjects";
import { TaskStatus } from "@riker/core/types";
import { SendError } from "@riker/core/outbound";
import { remoteConfig, slackConfig } from "./config";
import {
  Remote,
  remoteChannel,
  RemoteNotPrivate,
  type RemoteLink,
} from "./remote";
import { remoteLink } from "./remote-links";
import {
  EMPTY_CURSOR,
  isSlackError,
  type SlackCursor,
  type SlackPollResult,
  type SlackReply,
  type SlackTransport,
} from "./shared";
import { slackTransport } from "./transport";

const off = (detail: string) => ({ state: "off" as const, detail, at: null });

// A failed poll is an error on the status line, and the next tick tries
// again. Read by its tag: Slack's own failure (or the remote's refusal) is
// expected; anything else is a bug, and is logged as well.
function pollFailed(
  log: Logger,
  what: string,
  err: unknown,
  at: string,
): ConnectorStatus {
  if (!isSlackError(err) && !(err instanceof RemoteNotPrivate)) {
    log.error(`${what} failed`, { error: errorMessage(err) });
  }
  return { state: "error", detail: errorMessage(err), at };
}

export class SlackConnector implements Connector {
  readonly name = "slack";
  readonly label = "Slack";
  // Read when shown: the home can move after the plugin is made.
  get hint(): string {
    return `Slack needs a user token in SLACK_TOKEN or ${paths.config()}.`;
  }
  private transport: SlackTransport | null;
  private polling = false;
  private ctx!: ConnectorContext;
  private readonly log: Logger;

  // A transport given here (tests) replaces the one config picks at start.
  // `env` is core's services, from the plugin's layer.
  constructor(
    private readonly env: PluginEnv,
    transport?: SlackTransport,
  ) {
    this.transport = transport ?? null;
    this.log = env.log("slack");
  }

  attach(ctx: ConnectorContext): void {
    this.ctx = ctx;
  }

  start(): void {
    const config = this.env.config.get();
    const slack = (this.transport ??= slackTransport(
      this.env.store,
      config,
      this.env.seams,
      this.log,
    ));
    const can = slack.available();
    const settings = slackConfig.of(config);
    if (settings.enabled && can.ok) {
      this.ctx.every(Schedule.spaced(settings.pollSeconds * 1000), () =>
        this.poll(),
      );
    } else if (!settings.enabled) {
      this.ctx.setStatus(off("disabled in config"));
    } else {
      this.ctx.setStatus(
        slack.kind === "mcp"
          ? { state: "error", detail: can.detail, at: this.env.store.now() }
          : off(can.detail),
      );
    }
  }

  // Its plugin's layer calls this as it closes.
  close(): void {
    this.transport?.stop();
  }

  pollNow(): Promise<void> {
    return this.poll();
  }

  // Replies go out through whichever transport polls.
  send(action: SlackReply): Promise<string> {
    return this.transport
      ? this.transport.send(action)
      : Promise.reject(new SendError("Slack is not connected"));
  }

  async poll(): Promise<void> {
    const slack = this.transport;
    if (!slack?.available().ok || this.polling) {
      return;
    }
    this.polling = true;
    this.ctx.setStatus({ ...this.ctx.status(), state: "polling" });
    const done = this.log.time("slack poll", { transport: slack.kind });
    try {
      const config = this.env.config.get();
      const cursor = JSON.parse(
        this.env.store.kvGet(`slack.cursor.${slack.kind}`) ??
          JSON.stringify(EMPTY_CURSOR),
      ) as SlackCursor;
      const trackedThreads = this.env.store
        .listTasks()
        .filter(
          (t) =>
            t.status !== TaskStatus.done &&
            t.thread_key?.startsWith("slack:") &&
            !t.thread_key.endsWith(":dm"),
        )
        .map((t) => t.thread_key!.slice("slack:".length));
      const own = remoteChannel(this.env.store, this.env.config);
      const polled = await slack.poll({
        cursor,
        watchChannels: slackConfig.of(config).channels,
        trackedThreads,
        firstLookSeconds: 86400,
      });
      // The remote's conversation is Riker talking with the owner, not inbox.
      const result = {
        ...polled,
        messages: polled.messages.filter((m) => m.meta?.channel !== own),
      };
      const fresh = this.ctx.ingest(result.messages);
      this.env.store.kvSet(
        `slack.cursor.${slack.kind}`,
        JSON.stringify(result.cursor),
      );
      learnPeople(this.env.store, polled, this.log);
      done({ read: result.messages.length, fresh, ...polled.stats });
      this.ctx.setStatus({
        state: "ok",
        detail: `${fresh ? `${fresh} new` : "up to date"} · ${slack.kind}`,
        at: this.env.store.now(),
      });
    } catch (err) {
      done({ ok: false, err });
      this.ctx.setStatus(
        pollFailed(this.log, "slack poll", err, this.env.store.now()),
      );
    } finally {
      this.polling = false;
    }
  }
}

// What a poll says about people (core/people.ts): the owner's own account,
// and the profiles it read, which the exact rules match on.
function learnPeople(store: Store, polled: SlackPollResult, log: Logger): void {
  try {
    if (polled.self && isSlackUser(polled.self)) {
      claimSlackSelf(store, polled.self, null);
    }
    for (const p of polled.profiles ?? []) {
      seeSlackProfile(store, p.id, p.name, p.email);
    }
    if (polled.self || polled.profiles?.length) {
      runRules(store);
    }
  } catch (err) {
    log.warn("people from the poll failed", { error: errorMessage(err) });
  }
}

export class RemoteConnector implements Connector {
  readonly name = "remote";
  readonly label = "Slack remote";
  // Shown once it is turned on.
  readonly quietWhenOff = true;
  private remote: Remote | null = null;
  private ctx!: ConnectorContext;

  // A link given here (tests) replaces the one config picks. `env` is
  // core's services, from the plugin's layer.
  constructor(
    private readonly env: PluginEnv,
    private link?: RemoteLink,
  ) {}

  attach(ctx: ConnectorContext): void {
    this.ctx = ctx;
  }

  // Made on first use, so a test can tick a remote the engine never started.
  private ready(): Remote | null {
    if (this.remote) {
      return this.remote;
    }
    const config = this.env.config.get();
    if (!remoteConfig.of(config).enabled) {
      this.ctx.setStatus(off("disabled in config"));
      return null;
    }
    const log = this.env.log("slack.remote");
    const link =
      this.link ?? remoteLink(this.env.store, config, this.env.seams, log);
    if ("error" in link) {
      this.ctx.setStatus({
        state: "error",
        detail: link.error,
        at: this.env.store.now(),
      });
      return null;
    }
    const ctx = this.ctx;
    this.remote = new Remote({
      link,
      config: this.env.config,
      store: this.env.store,
      log,
      say: (taskId, text, author) => ctx.say(taskId, text, author),
      wake: (taskId) => ctx.wake(taskId, "the owner wrote from Slack"),
      // The owner's own yes in Slack: the move runs as theirs.
      runMove: (verb, args) => ctx.runMove(verb, args, "you via Slack"),
    });
    return this.remote;
  }

  start(): void {
    if (!this.ready()) {
      return;
    }
    this.ctx.every(
      Schedule.spaced(
        remoteConfig.of(this.env.config.get()).pollSeconds * 1000,
      ),
      () => this.poll(),
    );
  }

  // Its plugin's layer calls this as it closes.
  close(): void {
    this.remote?.stop();
    this.remote = null;
  }

  async poll(): Promise<void> {
    if (!remoteConfig.of(this.env.config.get()).enabled) {
      return;
    }
    const remote = this.ready();
    if (!remote) {
      return;
    }
    if (this.ctx.status().state !== "error") {
      this.ctx.setStatus({ ...this.ctx.status(), state: "polling" });
    }
    try {
      const result = await remote.tick();
      if (!result) {
        return;
      }
      const did = [
        result.heard ? `${result.heard} heard` : "",
        result.answered ? `${result.answered} answered` : "",
      ]
        .filter(Boolean)
        .join(", ");
      this.ctx.setStatus({
        state: "ok",
        detail: `${did || "listening"} · ${result.channel} · ${remote.kind}`,
        at: this.env.store.now(),
      });
    } catch (err) {
      // Nothing is heard or lost.
      this.ctx.setStatus(
        pollFailed(
          this.env.log("slack.remote"),
          "slack remote",
          err,
          this.env.store.now(),
        ),
      );
    }
  }
}
