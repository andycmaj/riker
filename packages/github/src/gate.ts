// When Riker may call GitHub next. Riker shares the owner's API budget with
// their own gh and their agents', so a rate limit pauses that budget's calls
// until GitHub says it is back, and Riker stops short of draining it
// (GRAPHQL_RESERVE). A 5xx or a dropped connection backs off, doubling each
// time it happens again, until a call works; one PR that keeps failing backs
// off on its own without holding up the rest. Each backoff is a Schedule
// (failureBackoff, SECONDARY_BACKOFF), stepped once per failure in a
// streak: the gate answers between polls, so no fiber holds the count.

import * as Data from "effect/Data";
import * as Schedule from "effect/Schedule";
import { errorMessage } from "@riker/core/log";
import {
  addedJitter,
  capped,
  equalJitter,
  stepper,
  type Step,
} from "@riker/core/schedule";

// The two budgets Riker spends: REST (notifications) and GraphQL (PR status).
export const GhBudget = { rest: "core", graphql: "graphql" } as const;
export type GhBudget = (typeof GhBudget)[keyof typeof GhBudget];

export const GhTrouble = {
  rateLimit: "rate_limit",
  transient: "transient",
  other: "other",
} as const;
export type GhTrouble = (typeof GhTrouble)[keyof typeof GhTrouble];

// gh says "API rate limit exceeded", "API rate limit already exceeded",
// "You have exceeded a secondary rate limit", or just the status.
const RATE_LIMIT = /rate limit|HTTP 429|abuse detection/i;
const TRANSIENT =
  /HTTP 5\d\d|\b50[0234]\b|no server is currently available|connection reset|ECONNRESET|ETIMEDOUT|timed? ?out|unexpected EOF|TLS handshake|could not resolve host|no such host|network is unreachable|connection refused|something went wrong/i;

export function ghTrouble(message: string): GhTrouble {
  if (RATE_LIMIT.test(message)) {
    return GhTrouble.rateLimit;
  }
  if (TRANSIENT.test(message)) {
    return GhTrouble.transient;
  }
  return GhTrouble.other;
}

// What GitHub left of a budget, from rateLimit in a GraphQL answer.
export interface GhRemaining {
  remaining: number;
  resetAt: string;
}

// Below this many GraphQL points Riker stops reading PR status until the
// reset, so the owner's own gh and their agents keep the rest.
export const GRAPHQL_RESERVE = 1000;
// The same for REST (5000 an hour): headers on every call say what is left.
export const REST_RESERVE = 500;
// A secondary rate limit says no reset time; GitHub asks for a minute or
// more. Without any answer at all, wait a while.
export const SECONDARY_PAUSE_MS = 5 * 60_000;
// A secondary limit with no retry-after waits a minute, then doubles each
// time it comes back before a call in that budget works again.
export const SECONDARY_FIRST_MS = 60_000;
export const UNKNOWN_RESET_PAUSE_MS = 15 * 60_000;
export const BACKOFF_CAP_MS = 30 * 60_000;

export const PauseWhy = {
  rateLimit: "rate limited",
  secondary: "secondary limit",
  reserve: "saving budget",
} as const;
export type PauseWhy = (typeof PauseWhy)[keyof typeof PauseWhy];

export interface Pause {
  until: number;
  why: PauseWhy;
}

// A failed poll, or one PR that keeps failing: doubling from twice the
// poll interval, capped, with equal jitter so a restart of several clients
// does not line up on the same second.
export const failureBackoff = (pollMs: number) =>
  Schedule.exponential(pollMs * 2).pipe(capped(BACKOFF_CAP_MS), equalJitter);

// A secondary limit struck again before a call in its budget works: a
// minute, doubling, capped. Jitter only adds, since GitHub asks for at
// least the step.
export const SECONDARY_BACKOFF = Schedule.exponential(SECONDARY_FIRST_MS).pipe(
  capped(BACKOFF_CAP_MS),
  addedJitter,
);

export interface GateClock {
  now(): number;
  random(): number;
}

const realClock: GateClock = { now: Date.now, random: Math.random };

export function reserveOf(budget: GhBudget): number {
  return budget === GhBudget.graphql ? GRAPHQL_RESERVE : REST_RESERVE;
}

// What a refused call said about when to come back, read from its status
// and headers (client.ts). primary: the budget is spent, back at its
// reset. secondary: GitHub wants Riker to slow down, after retryAfterMs
// when it says so.
export type GhLimit =
  | { kind: "primary"; budget: GhBudget; resetAt: number | null }
  | { kind: "secondary"; budget: GhBudget; retryAfterMs: number | null };

export class GithubGate {
  private paused = new Map<GhBudget, Pause>();
  // Each backoff's steps while its streak lasts; a call that works ends it.
  private failures: Step | null = null;
  private backoffUntil = 0;
  private lastError: string | null = null;
  private prs = new Map<string, { step: Step; until: number }>();
  private strikes = new Map<GhBudget, Step>();

  // baseMs is the poll interval: the first backoff is about two of them.
  constructor(
    private baseMs: () => number,
    private clock: GateClock = realClock,
  ) {}

  pause(budget: GhBudget): Pause | null {
    const p = this.paused.get(budget);
    if (!p) {
      return null;
    }
    if (p.until > this.clock.now()) {
      return p;
    }
    this.paused.delete(budget);
    return null;
  }

  // Pauses only ever lengthen: a later, shorter answer does not cut one.
  hold(budget: GhBudget, until: number, why: PauseWhy): void {
    const had = this.pause(budget);
    if (had && had.until >= until) {
      return;
    }
    this.paused.set(budget, { until, why });
  }

  // A rate limit GitHub answered with: the pause it earns. A primary one
  // waits for the reset (a minute when none was said); a secondary one
  // honors retry-after and, struck again before a call works, waits
  // doubling, jittered, from a minute.
  limited(limit: GhLimit): Pause {
    const now = this.clock.now();
    if (limit.kind === "primary") {
      const until = Math.max(limit.resetAt ?? 0, now + 60_000);
      this.hold(limit.budget, until, PauseWhy.rateLimit);
    } else {
      let strike = this.strikes.get(limit.budget);
      const first = !strike;
      if (!strike) {
        strike = this.steps(SECONDARY_BACKOFF);
        this.strikes.set(limit.budget, strike);
      }
      const backoff = strike(now) ?? BACKOFF_CAP_MS;
      const asked = limit.retryAfterMs ?? 0;
      const wait = first && asked ? asked : Math.max(asked, backoff);
      this.hold(limit.budget, now + wait, PauseWhy.secondary);
    }
    return this.pause(limit.budget)!;
  }

  // What a call's headers said is left. A call that worked clears the
  // secondary strikes; under the reserve, that budget waits for its reset
  // so the owner's own gh and agents keep the rest.
  observe(budget: GhBudget, remaining: number, resetAt: number): Pause | null {
    this.strikes.delete(budget);
    if (remaining >= reserveOf(budget) || resetAt <= this.clock.now()) {
      return null;
    }
    this.hold(budget, resetAt, PauseWhy.reserve);
    return this.pause(budget);
  }

  // While backing off, when the next poll may run and what failed last.
  backoff(): { until: number; error: string } | null {
    if (this.backoffUntil <= this.clock.now()) {
      return null;
    }
    return { until: this.backoffUntil, error: this.lastError ?? "failed" };
  }

  failed(error: string): number {
    this.failures ??= this.steps(failureBackoff(this.baseMs()));
    this.lastError = error;
    const now = this.clock.now();
    this.backoffUntil = now + (this.failures(now) ?? BACKOFF_CAP_MS);
    return this.backoffUntil;
  }

  succeeded(): void {
    this.failures = null;
    this.backoffUntil = 0;
    this.lastError = null;
  }

  prAllowed(url: string): boolean {
    const p = this.prs.get(url);
    return !p || p.until <= this.clock.now();
  }

  prFailed(url: string): void {
    const step =
      this.prs.get(url)?.step ?? this.steps(failureBackoff(this.baseMs()));
    const now = this.clock.now();
    this.prs.set(url, { step, until: now + (step(now) ?? BACKOFF_CAP_MS) });
  }

  prSucceeded(url: string): void {
    this.prs.delete(url);
  }

  private steps(policy: Schedule.Schedule<unknown>): Step {
    return stepper(policy, () => this.clock.random());
  }
}

// gh api rate_limit: free, and counts against nothing.
export interface GhRateLimit {
  resources?: Partial<
    Record<GhBudget, { remaining?: number; reset?: number } | undefined>
  >;
}

// When a rate-limited budget is back: its reset when it is spent, a short
// wait when it is not (a secondary limit), a longer one when nothing said.
export function limitedUntil(
  budget: GhBudget,
  limits: GhRateLimit | null,
  now: number,
): number {
  const r = limits?.resources?.[budget];
  if (!r || typeof r.reset !== "number") {
    return now + UNKNOWN_RESET_PAUSE_MS;
  }
  if ((r.remaining ?? 0) > 0) {
    return now + SECONDARY_PAUSE_MS;
  }
  return Math.max(r.reset * 1000, now + 60_000);
}

export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function throttledWords(p: Pause): string {
  const at = clockTime(p.until);
  if (p.why === PauseWhy.secondary) {
    return `GitHub secondary rate limit, waiting until ${at}`;
  }
  if (p.why === PauseWhy.reserve) {
    return `GitHub rate limit budget low, saving it until ${at}`;
  }
  return `GitHub rate limited until ${at}`;
}

// A call refused for a rate limit, now or before it was made. Its message
// says until when, in words ghTrouble reads as a rate limit.
export class GhThrottled extends Data.TaggedError("GhThrottled")<{
  readonly budget: GhBudget;
  readonly pause: Pause;
}> {
  override get message(): string {
    return throttledWords(this.pause);
  }
}

// What kind of trouble a failed GitHub call is: a GhThrottled by its tag;
// anything else (gh's own failure, or a stand-in's plain Error) by its
// words.
export function troubleOf(err: unknown): GhTrouble {
  if (err instanceof GhThrottled) {
    return GhTrouble.rateLimit;
  }
  return ghTrouble(errorMessage(err));
}
