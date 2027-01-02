// GitHub as a connector: notifications into the inbox and each task's PR
// status into pr_status, on one clock, behind the gate (gate.ts) that keeps
// Riker inside GitHub's budgets.

import * as Schedule from "effect/Schedule";
import type {
  Connector,
  ConnectorContext,
  ConnectorState,
  PluginEnv,
} from "@riker/core/plugins";
import { writeMembership } from "@riker/core/identities";
import type { Store } from "@riker/core/store";
import {
  claimGithubLogin,
  githubToProfile,
  runRules,
  seeGithubProfile,
} from "@riker/core/people";
import { githubIdentity } from "@riker/core/subjects";
import { errorMessage, type Logger } from "@riker/core/log";
import { messageMeta } from "@riker/core/meta";
import { prKey } from "@riker/core/pr";
import { PrState, type TaskRow } from "@riker/core/types";
import { GithubClient } from "./client";
import {
  clockTime,
  GhBudget,
  troubleOf,
  GhTrouble,
  GRAPHQL_RESERVE,
  limitedUntil,
  PauseWhy,
  type GateClock,
  type GhRateLimit,
  type GithubGate,
  type Pause,
} from "./gate";
import { githubConfig } from "./config";
import { myPrsVia, refreshMyPrs, type MyPrsFetch } from "./my-prs";
import { ghLogin, pollGithub, type GhApi } from "./ingest";
import { pollWatchedRepo, WATCHED } from "./issues";
import {
  prBatchVia,
  prsToRead,
  refreshPrEndRest,
  refreshPrStatus,
  refreshPrStatuses,
  reviewWatch,
  type PrFetch,
  type PrRefresh,
} from "./pr-status";

export interface GithubOptions {
  // Replace gh (tests, the sim).
  api?: GhApi;
  prs?: PrFetch;
  mine?: MyPrsFetch;
  clock?: GateClock;
}

// GitHub profiles read a poll, for the email rule.
const PROFILE_READS = 3;

interface GhTeam {
  slug?: string;
  organization?: { login?: string };
}

interface GhUser {
  name?: string | null;
  email?: string | null;
}

function unlessRateLimited(err: unknown): void {
  if (troubleOf(err) === GhTrouble.rateLimit) {
    throw err;
  }
}

// A poll this slow is worth saying so on the status line.
const SLOW_GITHUB_MS = 30_000;

function short(message: string): string {
  const line = message.split("\n")[0] ?? message;
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

function pauseWords(what: string, p: Pause, budget: GhBudget): string {
  const at = clockTime(p.until);
  if (p.why === PauseWhy.rateLimit) {
    return `${what}rate limited until ${at}`;
  }
  if (p.why === PauseWhy.secondary) {
    return `${what}secondary rate limit, waiting until ${at}`;
  }
  return `${what}paused until ${at} (${budget === GhBudget.graphql ? "GraphQL" : "REST"} budget low)`;
}

interface Notified {
  fresh: number;
  watchFailed: string[];
}

// A message on this thread came from the notifications feed, so the owner
// takes part in it and GitHub will notify them of what comes next.
function notifiedThread(store: Store, threadKey: string): boolean {
  return store.messagesForThread(threadKey).some((m) => {
    const meta = messageMeta(m);
    return meta.channel === "github" && meta.reason !== WATCHED;
  });
}

export class GithubConnector implements Connector {
  readonly name = "github";
  readonly label = "GitHub";
  readonly hint = "GitHub uses your gh login.";
  private polling = false;
  private login: string | null = null;
  private teamsRead = false;
  private ctx!: ConnectorContext;
  private readonly log: Logger;
  private readonly client: GithubClient;
  private readonly api: GhApi;
  private readonly prs: PrFetch;
  // Null where the seams stand in for GitHub and none was given for it.
  private readonly mine: MyPrsFetch | null;

  // The seams (api, prs) replace a whole call; the client is the door the
  // real ones share with Send and the review guide, so one rate limit
  // pauses them all. `env` is core's services, from the plugin's layer.
  constructor(
    private readonly env: PluginEnv,
    private opts: GithubOptions,
    client: GithubClient,
  ) {
    this.log = env.log("github");
    this.client = client;
    this.api = opts.api ?? ((path) => this.client.api(path));
    this.prs = opts.prs ?? prBatchVia(this.client);
    this.mine =
      opts.mine ?? (opts.api || opts.prs ? null : myPrsVia(this.client));
  }

  attach(ctx: ConnectorContext): void {
    this.ctx = ctx;
  }

  start(): void {
    const config = this.env.config.get();
    const github = githubConfig.of(config);
    if (!github.enabled) {
      this.ctx.setStatus({
        state: "off",
        detail: "disabled in config",
        at: null,
      });
      return;
    }
    this.ctx.every(Schedule.spaced(github.pollSeconds * 1000), () =>
      this.poll(),
    );
  }

  pollNow(): Promise<void> {
    return this.poll(true);
  }

  // Its agent's turn just ended: its PRs are read now, through the same
  // gate as the clock (a PR backing off waits). One GraphQL point; while
  // GraphQL is paused, REST says whether each merged, since a merge should
  // not wait out a rate limit. A PR already read as merged is not read again.
  async refreshTask(task: TaskRow): Promise<void> {
    if (!githubConfig.of(this.env.config.get()).enabled) {
      return;
    }
    const gate = this.githubGate();
    const prs = prsToRead(this.env.store, task).filter(
      (pr) =>
        this.env.store.prStatus(prKey(pr))?.state !== PrState.merged &&
        gate.prAllowed(pr.url),
    );
    if (prs.length === 0) {
      return;
    }
    const rest = async () => {
      if (gate.pause(GhBudget.rest)) {
        return;
      }
      for (const pr of prs) {
        await refreshPrEndRest(this.env.store, pr, this.api);
      }
    };
    if (gate.pause(GhBudget.graphql)) {
      return rest();
    }
    try {
      await refreshPrStatus(
        this.env.store,
        task,
        this.prs,
        prs,
        this.reviewWatch(),
      );
      for (const pr of prs) {
        gate.prSucceeded(pr.url);
      }
    } catch (err) {
      const message = errorMessage(err);
      if (troubleOf(err) === GhTrouble.rateLimit) {
        await this.githubLimited(GhBudget.graphql);
        return rest();
      }
      for (const pr of prs) {
        const last = this.env.store.prStatus(prKey(pr));
        if (!last || last.error) {
          gate.prFailed(pr.url);
          this.env.store.markPrStale(prKey(pr), message);
        } else {
          gate.prSucceeded(pr.url);
        }
      }
      this.log.warn("pr status at turn end failed", {
        task: task.id,
        error: message,
      });
    }
  }

  private githubGate() {
    return this.client.gate();
  }

  private holdGithub(budget: GhBudget, until: number, why: PauseWhy): void {
    this.client.hold(budget, until, why);
    this.log.warn("github paused", {
      budget,
      why,
      until: new Date(until).toISOString(),
    });
  }

  // A call came back rate limited. Through the client, the budget is
  // already paused (its headers, or a pause the call ran into); through a
  // seam, gh api rate_limit (free) says when
  // the spent budget comes back.
  // Whose reviews on the owner's PRs make nodes, from config as it is now.
  private reviewWatch() {
    return reviewWatch(
      this.env.store,
      githubConfig.of(this.env.config.get()).reviewBotsIgnore,
    );
  }

  private async githubLimited(budget: GhBudget): Promise<void> {
    if (this.githubGate().pause(budget)) {
      return;
    }
    let limits: GhRateLimit | null = null;
    try {
      limits = (await this.api("rate_limit")) as GhRateLimit;
    } catch (err) {
      this.log.warn("rate_limit failed", { err: errorMessage(err) });
    }
    const clock = this.opts.clock;
    const nowMs = clock ? clock.now() : Date.now();
    this.holdGithub(
      budget,
      limitedUntil(budget, limits, nowMs),
      PauseWhy.rateLimit,
    );
  }

  // New notifications into the inbox, then the cursor, then the watched
  // repos' issues (after, so an issue a notification just brought is
  // skipped). Who gh is logged in as is asked once a process: asked per
  // poll, it is half of a quiet one.
  private async notifications(api: GhApi): Promise<Notified> {
    const startedAt = this.env.store.now();
    const since =
      this.env.store.kvGet("github.since") ??
      new Date(Date.now() - 2 * 86400000).toISOString();
    if (!this.login) {
      this.login = await ghLogin(api);
      claimGithubLogin(this.env.store, this.login);
    }
    let fresh = this.ctx.ingest(
      await pollGithub(since, api, this.env.store.hasBranchTasks, this.login),
    );
    this.env.store.kvSet("github.since", startedAt);
    const watched = await this.watchedIssues(api, this.login, startedAt);
    fresh += watched.fresh;
    await this.people(api, this.login);
    return { fresh, watchFailed: watched.failed };
  }

  // Each watched repo keeps its own cursor, so one added later starts a
  // day back rather than from the notifications' cursor. A repo that cannot
  // be read (a typo, no access) is said on the status line; the rest go on.
  private async watchedIssues(
    api: GhApi,
    me: string,
    startedAt: string,
  ): Promise<{ fresh: number; failed: string[] }> {
    const repos = githubConfig.of(this.env.config.get()).watch;
    let fresh = 0;
    const failed: string[] = [];
    for (const repo of repos) {
      const key = `github.watch.since.${repo}`;
      const since =
        this.env.store.kvGet(key) ??
        new Date(Date.now() - 86400000).toISOString();
      try {
        const read = await pollWatchedRepo(
          repo,
          since,
          startedAt,
          api,
          me,
          (threadKey) => notifiedThread(this.env.store, threadKey),
        );
        fresh += this.ctx.ingest(read.messages);
        this.env.store.kvSet(key, read.cursor);
      } catch (err) {
        const message = errorMessage(err);
        if (troubleOf(err) === GhTrouble.rateLimit) {
          throw err;
        }
        this.log.warn("watched repo failed", { repo, error: message });
        failed.push(`${repo}: ${short(message)}`);
      }
    }
    return { fresh, failed };
  }

  // What the people rules read (core/people.ts): the owner's teams, once a
  // process, and a few profiles a poll, only while a Slack email waits for
  // a match. A failed read is logged and not asked again this process; a
  // rate limit stops the poll like any other.
  private async people(api: GhApi, login: string): Promise<void> {
    if (!this.teamsRead) {
      this.teamsRead = true;
      try {
        const teams = (await api("user/teams?per_page=100")) as GhTeam[];
        writeMembership(
          this.env.store.db,
          githubIdentity(login).key,
          teams
            .map((t) => `${t.organization?.login ?? ""}/${t.slug ?? ""}`)
            .filter((t) => /^[^/]+\/[^/]+$/.test(t)),
          this.env.store.now(),
        );
      } catch (err) {
        unlessRateLimited(err);
        this.log.warn("teams read failed", { error: errorMessage(err) });
      }
    }
    for (const who of githubToProfile(this.env.store, PROFILE_READS)) {
      try {
        const user = (await api(`users/${who}`)) as GhUser;
        seeGithubProfile(
          this.env.store,
          who,
          user.name ?? null,
          user.email ?? null,
        );
      } catch (err) {
        unlessRateLimited(err);
        seeGithubProfile(this.env.store, who, null, null);
      }
    }
    runRules(this.env.store);
  }

  // force (the owner's check now) skips a backoff, never a rate limit.
  async poll(force = false): Promise<void> {
    if (this.polling) {
      return;
    }
    const gate = this.githubGate();
    if (gate.backoff() && !force) {
      return;
    }
    const restHeld = gate.pause(GhBudget.rest);
    const graphHeld = gate.pause(GhBudget.graphql);
    if (restHeld && graphHeld) {
      this.ctx.setStatus({
        state: "error",
        detail: pauseWords("", restHeld, GhBudget.rest),
        at: this.env.store.now(),
      });
      return;
    }
    this.polling = true;
    this.ctx.setStatus({ ...this.ctx.status(), state: "polling" });
    const done = this.log.time("github poll");
    const started = Date.now();
    const api = this.api;
    try {
      // Notifications (REST) and PR status (GraphQL) spend different budgets
      // and touch different rows, so they read side by side; the poll ends
      // only when both have, so the next one never overlaps either.
      const [notified, read] = await Promise.allSettled([
        restHeld
          ? Promise.resolve({ fresh: 0, watchFailed: [] })
          : this.notifications(api),
        // On the same clock: the owner's open PRs, then what the rail says
        // about each task's PR.
        graphHeld ? Promise.resolve(null) : this.readPrs(gate),
      ]);
      if (notified.status === "rejected") {
        throw notified.reason;
      }
      if (read.status === "rejected") {
        throw read.reason;
      }
      const { fresh, watchFailed } = notified.value;
      const prs = read.value;
      if (prs?.limited) {
        await this.githubLimited(GhBudget.graphql);
      } else if (prs?.budget && prs.budget.remaining < GRAPHQL_RESERVE) {
        this.holdGithub(
          GhBudget.graphql,
          Date.parse(prs.budget.resetAt),
          PauseWhy.reserve,
        );
      }
      await this.ctx.checkMerges();
      const ms = Date.now() - started;
      done({ fresh, prs: prs?.asked ?? 0, failed: prs?.failed ?? 0 });
      this.githubPolled(fresh, prs, ms, watchFailed);
    } catch (err) {
      done({ ok: false, err });
      const message = errorMessage(err);
      if (troubleOf(err) === GhTrouble.rateLimit) {
        await this.githubLimited(GhBudget.rest);
        const p = gate.pause(GhBudget.rest);
        this.ctx.setStatus({
          state: "error",
          detail: p ? pauseWords("", p, GhBudget.rest) : short(message),
          at: this.env.store.now(),
        });
      } else {
        const until = gate.failed(message);
        this.ctx.setStatus({
          state: "error",
          detail: `${short(message)} · retry ${clockTime(until)}`,
          at: this.env.store.now(),
        });
      }
    } finally {
      this.polling = false;
    }
  }

  // The owner's open PRs first: a search that fails only leaves the last
  // list up (logged), unless GitHub's limit stopped it, which stops the
  // round as a PR read's would.
  private async readPrs(gate: GithubGate): Promise<PrRefresh> {
    try {
      if (this.mine) {
        await refreshMyPrs(this.env.store, this.mine);
      }
    } catch (err) {
      const message = errorMessage(err);
      this.log.warn("my open PRs failed", { error: message });
      if (troubleOf(err) === GhTrouble.rateLimit) {
        return {
          asked: 0,
          ok: 0,
          failed: 0,
          skipped: 0,
          error: null,
          limited: message,
          budget: null,
        };
      }
    }
    return refreshPrStatuses(this.env.store, {
      log: this.env.log("pr"),
      fetch: this.prs,
      gate,
      watch: this.reviewWatch(),
    });
  }

  // What the round says: new messages, PRs that could not be read, a paused
  // budget, a slow poll. Every PR failing is the poll failing.
  private githubPolled(
    fresh: number,
    prs: PrRefresh | null,
    ms: number,
    watchFailed: string[] = [],
  ): void {
    const gate = this.githubGate();
    const restHeld = gate.pause(GhBudget.rest);
    const graphHeld = gate.pause(GhBudget.graphql);
    const allFailed =
      !!prs && prs.asked > 0 && prs.ok === 0 && prs.failed === prs.asked;
    const failedWords = prs?.failed
      ? `${prs.failed} PR${prs.failed === 1 ? "" : "s"} failed: ${short(prs.error ?? "")}`
      : "";
    const parts = [
      restHeld
        ? pauseWords("", restHeld, GhBudget.rest)
        : fresh
          ? `${fresh} new`
          : "up to date",
      failedWords,
      watchFailed.length ? `watch ${watchFailed.join(", ")}` : "",
      graphHeld ? pauseWords("PR status ", graphHeld, GhBudget.graphql) : "",
      ms > SLOW_GITHUB_MS ? `slow ${Math.round(ms / 1000)}s` : "",
    ];
    let state: ConnectorState = "ok";
    if (allFailed) {
      const until = gate.failed(prs.error ?? "PR status failed");
      parts.push(`retry ${clockTime(until)}`);
      state = "error";
    } else {
      gate.succeeded();
    }
    if ((graphHeld && graphHeld.why !== PauseWhy.reserve) || restHeld) {
      state = "error";
    }
    this.ctx.setStatus({
      state,
      detail: parts.filter(Boolean).join(" · "),
      at: this.env.store.now(),
    });
  }
}
