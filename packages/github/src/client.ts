// The one door to gh. Every call Riker makes to GitHub (notifications, PR
// status, a review's context, a Send) goes through here, so GitHub's own
// word on its budgets is read in one place: `gh api -i` prints the status
// and headers, success or not. A call into a paused budget is refused
// before it reaches gh; a call that comes back rate limited pauses its
// budget (gate.ts) and fails as GhThrottled, whose message says until
// when. Every other failure is a GhFailed (gh could not start, exited, or
// GitHub answered 4xx/5xx) or a GhEmpty (a GraphQL answer with no body).
// Nothing here retries: the connector's clock is the only retry.

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { Store } from "@riker/core/store";
import { errorMessage, type Logger } from "@riker/core/log";
import * as proc from "@riker/core/proc";
import {
  GhBudget,
  ghTrouble,
  GhThrottled,
  GhTrouble,
  GithubGate,
  PauseWhy,
  UNKNOWN_RESET_PAUSE_MS,
  type GateClock,
  type GhLimit,
  type GhRateLimit,
  type Pause,
} from "./gate";

export interface GhRaw {
  code: number;
  stdout: string;
  stderr: string;
}

// Runs gh with these arguments. The real one spawns it; tests hand a fake.
export type GhRun = (args: string[]) => Promise<GhRaw>;

export function spawnGh(args: string[]): Promise<GhRaw> {
  return proc.run(["gh", ...args]);
}

// gh failed: it could not start (code null), or GitHub said no. stderr is
// gh's words, which callers show and ghTrouble reads.
export class GhFailed extends Data.TaggedError("GhFailed")<{
  readonly command: string;
  readonly code: number | null;
  readonly status: number | null;
  readonly stderr: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.stderr.trim() || `gh ${this.command} exited ${this.code}`;
  }
}

// A GraphQL query that ran past GitHub's timeout comes back empty.
export class GhEmpty extends Data.TaggedError("GhEmpty")<{
  readonly status: number | null;
}> {
  override get message(): string {
    return `GitHub GraphQL answered empty (HTTP ${this.status ?? "?"}, likely a timeout)`;
  }
}

export type GhError = GhThrottled | GhFailed | GhEmpty;

export { GhThrottled } from "./gate";

// What an agent may GET: a REST path, never GraphQL (a query can mutate)
// and never anything gh would read as a flag. Null when it is fine, else
// why not.
export function whyNotGettable(path: string): string | null {
  if (!path) {
    return "give a REST path, such as repos/owner/repo/pulls/1/comments";
  }
  if (path.startsWith("-")) {
    return `a path, not a flag: ${path}`;
  }
  if (/\s/.test(path)) {
    return `a path has no spaces: ${path}`;
  }
  if (/^\/?graphql\b/.test(path)) {
    return "GraphQL is not offered: use a REST path";
  }
  return null;
}

export interface GhResponse {
  // null when gh printed no status line (a plain gh command, or it never
  // reached GitHub).
  status: number | null;
  headers: Map<string, string>;
  body: string;
  stderr: string;
  code: number;
}

// `gh api -i` output: "HTTP/2.0 403 Forbidden", headers, a blank line, the
// body. A response that is not one passes through as body.
export function parseIncluded(raw: GhRaw): GhResponse {
  const headers = new Map<string, string>();
  let status: number | null = null;
  let body = raw.stdout;
  while (/^HTTP\/[\d.]+ \d{3}/.test(body)) {
    const end = body.search(/\r?\n\r?\n/);
    const head = end < 0 ? body : body.slice(0, end);
    body = end < 0 ? "" : body.slice(end).replace(/^\r?\n\r?\n/, "");
    const [statusLine, ...lines] = head.split(/\r?\n/);
    status = Number(statusLine!.split(" ")[1]);
    headers.clear();
    for (const line of lines) {
      const i = line.indexOf(":");
      if (i > 0) {
        headers.set(
          line.slice(0, i).trim().toLowerCase(),
          line.slice(i + 1).trim(),
        );
      }
    }
  }
  return { status, headers, body, stderr: raw.stderr, code: raw.code };
}

export interface RateHeaders {
  // The budget the headers are about (x-ratelimit-resource), when it is one
  // Riker spends; search and the rest are not tracked.
  budget: GhBudget | null;
  remaining: number | null;
  resetAt: number | null;
  retryAfterMs: number | null;
}

function num(v: string | undefined): number | null {
  if (v === undefined || v === "") {
    return null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function rateHeaders(headers: Map<string, string>): RateHeaders {
  const resource = headers.get("x-ratelimit-resource");
  const budget =
    resource === GhBudget.rest
      ? GhBudget.rest
      : resource === GhBudget.graphql
        ? GhBudget.graphql
        : null;
  const reset = num(headers.get("x-ratelimit-reset"));
  const retry = num(headers.get("retry-after"));
  return {
    budget,
    remaining: num(headers.get("x-ratelimit-remaining")),
    resetAt: reset === null ? null : reset * 1000,
    retryAfterMs: retry === null ? null : retry * 1000,
  };
}

// GraphQL answers a spent budget with 200 and an error: GitHub's docs say
// type RATE_LIMITED, and it also answers type RATE_LIMIT with code
// graphql_rate_limit.
function graphqlLimited(body: string): string | null {
  if (!/RATE_LIMIT|graphql_rate_limit/.test(body)) {
    return null;
  }
  try {
    const answer = JSON.parse(body) as {
      errors?: { type?: string; code?: string; message?: string }[];
    };
    const e = answer.errors?.find(
      (x) =>
        x.type === "RATE_LIMITED" ||
        x.type === "RATE_LIMIT" ||
        x.code === "graphql_rate_limit",
    );
    return e ? (e.message ?? "rate limited") : null;
  } catch {
    return null;
  }
}

const SECONDARY = /secondary rate limit|abuse detection/i;

// Whether this response is GitHub saying slow down, and which kind. A 403
// alone is a permission, not a limit: it needs a spent budget, a
// retry-after or GitHub's words for one. `budget` is the one the call
// spent, for when the headers do not name it.
export function readLimit(res: GhResponse, budget: GhBudget): GhLimit | null {
  const h = rateHeaders(res.headers);
  const said = `${res.stderr}\n${res.status !== null && res.status >= 400 ? res.body : ""}`;
  const gqlLimited = graphqlLimited(res.body);
  const refused = res.status === 403 || res.status === 429;
  const words = ghTrouble(said) === GhTrouble.rateLimit;
  if (!refused && !gqlLimited && !(res.status === null && words)) {
    return null;
  }
  if (
    refused &&
    !words &&
    h.remaining !== 0 &&
    h.retryAfterMs === null &&
    res.status === 403
  ) {
    return null;
  }
  const on = h.budget ?? budget;
  if (h.retryAfterMs !== null) {
    return { kind: "secondary", budget: on, retryAfterMs: h.retryAfterMs };
  }
  if (h.remaining === 0) {
    return { kind: "primary", budget: on, resetAt: h.resetAt };
  }
  if (SECONDARY.test(said) || (h.remaining !== null && h.remaining > 0)) {
    return { kind: "secondary", budget: on, retryAfterMs: null };
  }
  // Limited, but nothing said which way: the free rate_limit call settles it.
  return { kind: "primary", budget: on, resetAt: null };
}

export interface CallOptions {
  // The owner's own press (Send, a guide): it may spend into the reserve,
  // never past a rate limit.
  owner?: boolean;
}

export interface GithubClientOptions {
  run?: GhRun;
  clock?: GateClock;
  // Where a pause is kept across restarts; none keeps it in memory only.
  store?: Store;
  // Where it says a pause; none says nothing.
  log?: Logger;
  // The poll interval, which the gate's backoff steps from.
  baseMs?: () => number;
}

const PAUSE_KEY = (budget: GhBudget) => `github.pause.${budget}`;

const commandOf = (args: string[]) => `${args[0]} ${args[1] ?? ""}`.trim();

// A call through the client for Effect code: its failure is a GhError in
// the type; anything else (a JSON answer that does not parse) is a defect.
export function gh<T>(call: () => Promise<T>): Effect.Effect<T, GhError> {
  return Effect.tryPromise({
    try: call,
    catch: (cause) => {
      if (
        cause instanceof GhThrottled ||
        cause instanceof GhFailed ||
        cause instanceof GhEmpty
      ) {
        return cause;
      }
      throw cause;
    },
  });
}

export class GithubClient {
  private theGate: GithubGate | null = null;
  private baseMs: () => number;
  private run: GhRun;
  private clock: GateClock | undefined;
  private store: Store | undefined;
  private log: Logger | undefined;

  constructor(options: GithubClientOptions = {}) {
    this.run = options.run ?? spawnGh;
    this.clock = options.clock;
    this.store = options.store;
    this.log = options.log;
    this.baseMs = options.baseMs ?? (() => 120_000);
  }

  // Made on first use. A pause outlives a restart:
  // GitHub's reset does not move because Riker did.
  gate(): GithubGate {
    if (this.theGate) {
      return this.theGate;
    }
    const gate = new GithubGate(() => this.baseMs(), this.clock);
    for (const budget of Object.values(GhBudget)) {
      try {
        const saved = this.store?.kvGet(PAUSE_KEY(budget));
        if (!saved) {
          continue;
        }
        const p = JSON.parse(saved) as Pause;
        gate.hold(budget, p.until, p.why);
      } catch {
        // A pause that cannot be read is no pause.
      }
    }
    this.theGate = gate;
    return gate;
  }

  hold(budget: GhBudget, until: number, why: Pause["why"]): Pause | null {
    const gate = this.gate();
    gate.hold(budget, until, why);
    return this.saved(budget);
  }

  limited(limit: GhLimit): Pause {
    const p = this.gate().limited(limit);
    this.saved(limit.budget);
    this.log?.warn("github throttled", {
      budget: limit.budget,
      kind: limit.kind,
      why: p.why,
      until: new Date(p.until).toISOString(),
    });
    return p;
  }

  private saved(budget: GhBudget): Pause | null {
    const p = this.gate().pause(budget);
    if (p) {
      this.store?.kvSet(PAUSE_KEY(budget), JSON.stringify(p));
    }
    return p;
  }

  private now(): number {
    return this.clock ? this.clock.now() : Date.now();
  }

  // A REST call; GET unless fields say otherwise (gh posts with -f).
  async api(
    path: string,
    fields: Record<string, string> = {},
    options: CallOptions = {},
  ): Promise<unknown> {
    const args = ["api", "-i", path];
    for (const [k, v] of Object.entries(fields)) {
      args.push("-f", `${k}=${v}`);
    }
    const res = await this.call(GhBudget.rest, args, options);
    return JSON.parse(res.body || "null") as unknown;
  }

  // An agent's read (riker-tools gh-get): always a GET, the path after `--`
  // so it can never be taken for a flag, and the body as gh printed it.
  async get(path: string, jq?: string): Promise<string> {
    const args = ["api", "-i", "--method", "GET"];
    if (jq) {
      args.push("--jq", jq);
    }
    const res = await this.call(GhBudget.rest, [...args, "--", path], {});
    return res.body;
  }

  // A GraphQL call. The answer comes back whole, errors and all: gh exits
  // 1 when part of it failed (one PR deleted), and the caller reads which.
  async graphql(
    query: string,
    vars: Record<string, string | number> = {},
    options: CallOptions = {},
  ): Promise<unknown> {
    const args = ["api", "graphql", "-i", "-f", `query=${query}`];
    for (const [k, v] of Object.entries(vars)) {
      args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    }
    const res = await this.call(GhBudget.graphql, args, options);
    // Said as such, where JSON.parse would say only "Unexpected EOF".
    if (!res.body.trim()) {
      throw new GhEmpty({ status: res.status });
    }
    return JSON.parse(res.body) as unknown;
  }

  // A gh command that is not `gh api` (gh pr merge, gh pr review): no
  // headers, so only its words say it was limited. gh's own commands
  // speak GraphQL.
  async cli(args: string[], options: CallOptions = {}): Promise<string> {
    const res = await this.call(GhBudget.graphql, args, options);
    return res.body.trim();
  }

  private async call(
    budget: GhBudget,
    args: string[],
    options: CallOptions,
  ): Promise<GhResponse> {
    const gate = this.gate();
    const held = gate.pause(budget);
    if (held && !(options.owner && held.why === PauseWhy.reserve)) {
      throw new GhThrottled({ budget, pause: held });
    }
    const res = parseIncluded(await this.spawn(args));
    const limit = readLimit(res, budget);
    if (limit) {
      const settled =
        limit.kind === "primary" && limit.resetAt === null
          ? await this.settle(limit.budget)
          : limit;
      throw new GhThrottled({
        budget: settled.budget,
        pause: this.limited(settled),
      });
    }
    const h = rateHeaders(res.headers);
    if (h.budget && h.remaining !== null && h.resetAt !== null) {
      const p = gate.observe(h.budget, h.remaining, h.resetAt);
      if (p) {
        this.saved(h.budget);
        this.log?.info("github budget low", {
          budget: h.budget,
          remaining: h.remaining,
        });
      }
    }
    // A 2xx is an answer even when gh exits 1 (a GraphQL answer with errors).
    const ok = res.status === null ? res.code === 0 : res.status < 300;
    if (!ok) {
      throw new GhFailed({
        command: commandOf(args),
        code: res.code,
        status: res.status,
        stderr: res.stderr,
      });
    }
    return res;
  }

  // gh that could not start is a GhFailed too.
  private async spawn(args: string[]): Promise<GhRaw> {
    try {
      return await this.run(args);
    } catch (cause) {
      throw new GhFailed({
        command: commandOf(args),
        code: null,
        status: null,
        stderr: errorMessage(cause),
        cause,
      });
    }
  }

  // Asked past any pause, for a limit gh said in words only: whether the
  // budget is spent (wait for its reset) or not (a secondary limit). The
  // live headers first: gh api rate_limit's body has been seen saying
  // thousands of GraphQL points left while GraphQL's own headers said 0.
  // A rateLimit-only query still answers when the budget is spent.
  private async settle(budget: GhBudget): Promise<GhLimit> {
    const args =
      budget === GhBudget.graphql
        ? [
            "api",
            "graphql",
            "-i",
            "-f",
            "query={ rateLimit { remaining resetAt } }",
          ]
        : ["api", "-i", "rate_limit"];
    try {
      const res = parseIncluded(await this.spawn(args));
      const h = rateHeaders(res.headers);
      let remaining = h.budget === budget ? h.remaining : null;
      let resetAt = h.budget === budget ? h.resetAt : null;
      if (remaining === null || resetAt === null) {
        const r = (JSON.parse(res.body) as GhRateLimit).resources?.[budget];
        remaining = r?.remaining ?? null;
        resetAt = typeof r?.reset === "number" ? r.reset * 1000 : null;
      }
      if (remaining !== null && resetAt !== null) {
        if (remaining > 0) {
          return { kind: "secondary", budget, retryAfterMs: null };
        }
        return { kind: "primary", budget, resetAt };
      }
    } catch (err) {
      this.log?.warn("rate limit lookup failed", { err: errorMessage(err) });
    }
    return {
      kind: "primary",
      budget,
      resetAt: this.now() + UNKNOWN_RESET_PAUSE_MS,
    };
  }
}
