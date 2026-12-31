// What another package adds to Riker, and the only way it does. Core runs
// the engine, the desk and the store; it knows no inbox source (GitHub,
// Slack), no way out, and not how a message is judged. A package hands the
// engine a RikerPlugin at an entry point (tui's index.tsx, the fixture day,
// the sim, a test) and core runs what it brings without importing it.
//
// A plugin is a layer: it provides its parts (Plugin) and requires core's
// services (PluginNeeds), so it reads the store, the brain, the mux and the
// logger from context and never imports core's module state. Core builds
// each plugin's layer on its own, in the engine's scope, so they share the
// one key; a plugin's finalizers run when the engine stops. A plugin never
// builds a runtime of its own.
//
// Dependencies run one way: a plugin package imports @riker/core, never the
// reverse, and plugins never import each other.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as Schedule from "effect/Schedule";
import type { SyncTarget } from "./sync-target";
import type { Store } from "./store";
import type { AgentTool } from "./agent-tools";
import type { TurnAnswer } from "./agents";
import type { ConfigSection, ConfigSource, RikerConfig } from "./config";
import type { Logger } from "./log";
import type { PrRef } from "./pr";
import type { Seams } from "./seams";
import { Brain, Config, Db, Log, Mux } from "./services";
import type { NewMessage } from "./store";
import type { DraftAction, MessageRow, TaskRow, TriageVerdict } from "./types";

// ── triage: what happens to a message after a poller inserts it ─────────

export type TriageEffect =
  | { type: "agent-turn"; taskId: number; reason: string }
  | { type: "agent-message"; taskId: number; messageId: number }
  // A follow-up or schedule came due: its agent picks the work up again.
  | { type: "timer"; taskId: number; turnId: number; reason: string };

export interface ProjectPick {
  projectId: number | null;
  reason: string;
}

export interface TriageOutcome {
  verdict: TriageVerdict;
  taskId: number | null;
  reason: string;
  effects: TriageEffect[];
  // A new task only: the project it was filed under, or why none.
  project?: ProjectPick;
}

export interface Triaged {
  messages: number[];
  outcome: TriageOutcome;
}

// The inbox's judge. The engine's one worker calls next() until nothing is
// due; the desk calls again() and fromHeld() for the owner's keys. Without
// one, messages wait in the Inbox untriaged.
export interface Triage {
  // A fresh message, before it waits its turn (a PR on a task's branch is
  // that task's thread).
  arrived?(store: Store, message: MessageRow): void;
  // Claims and triages the next due batch; null when nothing is due. A
  // model failure is an outcome; a throw leaves its messages for retry.
  next(
    store: Store,
    seams: Seams,
    config: RikerConfig,
  ): Promise<Triaged | null>;
  // One message again, as a new run. The caller has claimed it.
  again(
    store: Store,
    seams: Seams,
    message: MessageRow,
    config: RikerConfig,
  ): Promise<TriageOutcome>;
  // A message held for the owner made into the task its verdict described,
  // or null when no run gave one.
  fromHeld(
    store: Store,
    message: MessageRow,
    config: RikerConfig,
  ): TriageOutcome | null;
}

// ── connections: where messages come from and where replies go ──────────

export type ConnectorState = "off" | "polling" | "ok" | "error";

export interface ConnectorStatus {
  state: ConnectorState;
  detail: string;
  at: string | null;
}

export const offStatus = (detail: string): ConnectorStatus => ({
  state: "off",
  detail,
  at: null,
});

// What the engine lends a connector while it runs. Core's services (the
// store, config, the seams, the logger) come from the plugin's layer
// (PluginEnv), not from here.
export interface ConnectorContext {
  status(): ConnectorStatus;
  setStatus(next: ConnectorStatus): void;
  // Inserts what a poll read (a duplicate is refused) and wakes triage;
  // returns how many were new.
  ingest(messages: NewMessage[]): number;
  // `work` now and again after each wait `schedule` gives, each run the
  // engine's work: its idle waits for a poll in flight, and its stop ends
  // the schedule and interrupts that poll. A rejection is logged and the
  // schedule goes on.
  every(
    schedule: Schedule.Schedule<unknown>,
    work: () => Promise<unknown>,
  ): void;
  // The owner's words into a task, and a wake for its agent.
  say(taskId: number, text: string, author: string): Promise<boolean>;
  wake(taskId: number, reason: string): void;
  // A move run on the desk, as `by`.
  runMove(
    verb: string,
    args: Record<string, string>,
    by: string,
  ): Promise<{ ok: boolean; result: string }>;
  // Work the engine runs on its own clock that a poll may want now.
  checkMerges(): Promise<void>;
}

// One source or line, with its own clock and status line. `name` keys the
// status (engine.status[name]); `label` is what the status modal calls it.
export interface Connector {
  name: string;
  label: string;
  // Left off the footer's line while off (an opt-in nobody turned on).
  quietWhenOff?: boolean;
  // One line for the status modal on what it needs to connect.
  hint?: string;
  // What the engine lends, handed over once when it is made, so a test or
  // the fixture day can poll a connector the engine never started.
  attach(ctx: ConnectorContext): void;
  // Starts its clocks (never on the fixture day). What it holds open is
  // closed by its plugin's layer, as a finalizer.
  start(): void;
  // The owner's "check now": skips a backoff, never a rate limit.
  pollNow?(): Promise<void>;
  // One task's own state read now, off the clock: its agent's turn just
  // ended, and that turn may have merged its PR. Within the same limits as
  // the clock's reads.
  refreshTask?(task: TaskRow): Promise<void>;
}

// ── drafts: the one road out ───────────────────────────────────────────

// What the model said to send (TurnAnswer.action), trimmed and not empty.
export type DraftAnswer = NonNullable<TurnAnswer["action"]>;

// One kind of draft a plugin sends, and everything core says or does about
// it: core keeps a draft as its JSON and asks the kind that built it. A
// plugin's kinds never share a type with another plugin's.
export interface DraftKind<T extends DraftAction = DraftAction> {
  type: string;
  // The draft answering `message` (a task's last incoming one), where it
  // goes read from the message itself, never from the model. Null when the
  // message is not on this plugin's channel or lacks what a reply needs.
  build(message: MessageRow, answer: DraftAnswer): T | null;
  // What the owner reads before pressing Send: "Slack reply to Ann".
  describe(action: T): string;
  // The words the owner may rewrite, and the draft with them rewritten.
  text(action: T): string;
  withText(action: T, text: string): T;
  // Sends it; resolves to a receipt line.
  send(action: T, config: RikerConfig): Promise<string>;
}

// A move the owner must say yes to before it runs: the guard answers what
// to say instead (held), or null to let it run.
export type MoveGuard = (
  store: Store,
  verb: string,
  args: Record<string, string>,
  by: string,
) => string | null;

// What a reviewer reads beside a pull request's diff when the owner was
// asked to review it: its words, linked issues and open threads as text,
// and the commit the owner last reviewed (null when they have not), so a
// review asked again covers what changed since.
export interface ReviewContext {
  text: string;
  lastReviewed: string | null;
  // The PR's head branch, whose name can carry a ticket's id.
  branch?: string;
  // Links in its description that `text` does not hold the words of: the
  // guide reads the tickets among them (core/tickets.ts) and names the rest.
  links?: string[];
  // Subject keys of what `text` already holds (the issues it closes).
  read?: string[];
}

// Where a PR's head is now: its commit and the branch it is on.
export interface PrHead {
  oid: string;
  branch: string;
}

export interface ReviewSource {
  context(pr: PrRef): Promise<ReviewContext>;
  // The PR's head as GitHub has it now, so the guide reviews the code as
  // pushed rather than as its worktree was made. A source without it (the
  // sim) reviews the worktree as it is.
  head?(pr: PrRef): Promise<PrHead>;
}

// What a plugin brings, once its layer is built.
export interface PluginContributions {
  triage?: Triage;
  connectors?: Connector[];
  drafts?: DraftKind[];
  guards?: MoveGuard[];
  // Where the guide reads a PR's context (at most one plugin's is used).
  reviews?: ReviewSource;
  // Tools an agent Riker serves its tools to may call too.
  tools?: AgentTool[];
  // Lines for the Assistant's system prompt (core/assistant.ts): what this
  // plugin lets it look up, and how a line heard from its place is answered.
  assistant?(config: RikerConfig): string[];
  // Trackers a project can be mirrored to (core/sync.ts).
  syncTargets?: SyncTarget[];
}

// The service every plugin's layer provides.
export class Plugin extends Context.Service<Plugin, PluginContributions>()(
  "riker/Plugin",
) {}

// What a plugin's layer may require: core's services. Log needs no place
// here, since it has a default.
export type PluginNeeds = Config | Db | Brain | Mux;

export interface RikerPlugin {
  name: string;
  // Its parts of config.json, each under its own key (core/config.ts),
  // known before any layer is built.
  config?: ConfigSection<object>[];
  layer: Layer.Layer<Plugin, never, PluginNeeds>;
}

// A plugin whose parts need nothing from core (a test's, a stand-in).
export function pluginOf(
  name: string,
  parts: PluginContributions,
  config?: ConfigSection<object>[],
): RikerPlugin {
  return { name, config, layer: Layer.succeed(Plugin, parts) };
}

// Core's services as a plugin's code below its layer takes them: handed to
// its constructors, read when used.
export interface PluginEnv {
  config: ConfigSource;
  store: Store;
  seams: Pick<Seams, "brain" | "mux">;
  log: (scope: string) => Logger;
}

export const pluginEnv: Effect.Effect<PluginEnv, never, PluginNeeds> =
  Effect.gen(function* () {
    return {
      config: yield* Config,
      store: yield* Db,
      seams: { brain: yield* Brain, mux: yield* Mux },
      log: yield* Log,
    };
  });

// Each plugin's parts, in order, its layer built in the caller's scope.
export const buildPlugins = (
  plugins: readonly RikerPlugin[],
): Effect.Effect<PluginContributions[], never, PluginNeeds | Scope.Scope> =>
  Effect.forEach(plugins, (p) =>
    Layer.build(p.layer).pipe(Effect.map((ctx) => Context.get(ctx, Plugin))),
  );

// Built now over `env`, for code that runs no layer (an Engine made
// without engine-layer.ts, riker-tools): close() runs their finalizers.
// The brain is read through `env.seams` at each call, so a test that swaps
// it after this still reaches the new one.
export function pluginsNow(
  plugins: readonly RikerPlugin[],
  env: Omit<PluginEnv, "log"> & { log?: PluginEnv["log"] },
): { parts: PluginContributions[]; close(): void } {
  const scope = Scope.makeUnsafe();
  const brain: Seams["brain"] = (call, store) => env.seams.brain(call, store);
  let build = buildPlugins(plugins).pipe(
    Effect.provideService(Config, env.config),
    Effect.provideService(Db, env.store),
    Effect.provideService(Brain, brain),
    Effect.provideService(Mux, env.seams.mux),
    Scope.provide(scope),
  );
  if (env.log) {
    build = build.pipe(Effect.provideService(Log, env.log));
  }
  const parts = Effect.runSync(build);
  return {
    parts,
    close: () => {
      Effect.runSync(Scope.close(scope, Exit.void));
    },
  };
}
