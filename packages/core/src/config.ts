// ~/.riker/config.json. Every key is optional; a missing file means defaults,
// which is enough to run with `gh` logged in and SLACK_TOKEN set.
//
// Core's own keys are RikerConfig's. A plugin's (github, slack, remote) are
// its ConfigSection: core keeps what the file holds under that key as it was
// written and never looks inside; the plugin reads it through its section,
// which lays its defaults under it.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { paths } from "./paths";
import type { ActionConfig } from "./task-actions";

// A message triage files as FYI without asking a model. Every field set must
// match; author, title and body are case-insensitive regexes.
export interface NoiseRule {
  // What the owner reads as the reason it was filed.
  reason: string;
  author?: string;
  title?: string;
  body?: string;
  // A message's channel, as its plugin names it ("github", "slack").
  channel?: string;
  // GitHub's notification reason: ci_activity, subscribed, ...
  githubReason?: string[];
}

export interface EscalateRules {
  // GitHub notification reasons (assign, mention, review_requested, ...),
  // and "watched" for an issue in a repo github.watch names.
  // A review requested only of a team, or a team's @org/team tag, counts
  // only for a team you watch (triage.reviewTeams, or one you are in that
  // triage.ignoreTeams leaves out).
  github: string[];
  // Slack: a direct message, a message that mentions you.
  slack: ("dm" | "mention")[];
}

// Config's keys (docs/keyboard.html lists every command id and its default).
// Applied at start.
export interface KeysConfig {
  // Command id to key, replacing its default; null unbinds it. A key is a
  // chord ("ctrl+\\"), a single key ("F", ":") or a sequence ("g,r").
  bind?: Record<string, string | null>;
  // While a terminal is attached (an agent, the editor, ghdash), which keys
  // Riker keeps and which go to it, laid over the default (ctrl+\ detaches,
  // ctrl+e shows or hides the rail; every other key goes to the terminal).
  // "riker" keeps a key for what it does outside a terminal ("ctrl+z":
  // undo); "pass" sends one of the defaults to the terminal instead.
  terminal?: Record<string, "riker" | "pass">;
  // An escape sequence's second letter (k,j from the chat box or an agent).
  escapeMs?: number;
  // Before the which-key popup lists a sequence's next keys.
  whichKeyMs?: number;
  // Before a key that runs a command and starts a sequence runs its command.
  sequenceMs?: number;
}

// Keys an older config spelled outside `bind`, read once at start and laid
// under it (tui/src/keymap.ts `legacyBinds`).
export interface LegacyKeysConfig {
  goTo?: string;
  back?: string;
  forward?: string;
  railChord?: string[];
  railChordMs?: number;
}

export interface RikerConfig {
  // owner/repo -> local checkout, where a coding agent works (core/repos.ts).
  // Read from github.repos in a file written before it moved here.
  repos: Record<string, string>;
  brain: {
    triageModel: string;
    agentModel: string;
    assistantModel: string;
    // A Home turn that is one short move or lookup (core/home-model.ts) runs
    // on this one instead, when set; empty is off.
    assistantSimpleModel?: string;
    // claude's --effort for a Home turn on assistantModel (low, medium,
    // high, xhigh, max); unset or empty is claude's default. Lower answers
    // sooner: less thinking per request.
    assistantEffort?: string;
    // A project's manager (core/manager.ts); unset or empty is
    // assistantModel.
    projectManagerModel?: string;
    // Reads a timer's new time from the owner's words
    // (core/timer-words.ts); unset or empty is haiku.
    schedulerModel?: string;
  };
  // How many agents may be working at once, chat and coding alike. Past it,
  // chat turns Riker starts by itself and your coding Starts wait their turn;
  // a chat turn you ask for never waits.
  maxActiveAgents: number;
  // What Riker's own model calls may cost (core/spend.ts). Once today's spend
  // reaches dailyUsd, chat turns Riker starts by itself wait (with the reason
  // on the task) and the Advisor skips its run; turns you start or type to
  // still run. Coding agents in tmux are not counted.
  spend: {
    capEnabled: boolean;
    dailyUsd: number;
  };
  // When a chat turn leaves its session for a new one (core/agents.ts
  // chatSession). The prompt cache lives an hour: resuming a session idle
  // past that re-writes its whole context at the cache-write price, so a
  // new one that reads the conversation back is cheaper. Home's context
  // grows with every turn, so past homeMaxTokens it starts over too. 0 turns
  // either off.
  chat: {
    idleMinutes: number;
    homeMaxTokens: number;
  };
  // Which runtime a general task's chat turns run on when the task names
  // none (the runtime move): claude, or one the entry point handed in
  // (@riker/harness-codex's codex). models names the model per runtime, since
  // brain.agentModel is claude's; empty is that runtime's own default.
  runtime: {
    general: string;
    models: Record<string, string>;
  };
  // How long a message or Advisor idea stays in the Inbox, in days, from
  // when it arrived, whatever it led to. Past it the row is archived:
  // hidden, still under the Inbox's archived filter, never deleted, so a
  // task keeps its thread. 0 keeps everything.
  inbox: {
    expireDays: number;
  };
  // Makes a task's worktree. {repo_path}, {create} (-c or empty) and
  // {branch} are filled in; stdout is wt's JSON, or a path on the last line.
  worktreeCommand: string;
  // A private tmux server (-L); unset means your default server.
  tmuxSocket?: string;
  // Start a general agent on a fresh general or reply task by itself.
  autostart: boolean;
  learning: boolean;
  // Characters a brain doc may take in a prompt, by file name ("JOB.md"),
  // overriding docs.ts's DOC_BUDGET.
  docBudgets?: Record<string, number>;
  triage: {
    // Replaces the defaults when set; the noise move appends to it.
    noise: NoiseRule[];
    // What may make a task without you: anything else the model calls work
    // waits in the Inbox under "needs you", and m makes it a task.
    escalate: EscalateRules;
    // GitHub teams whose review asks are yours, as org/team-slug (or a bare
    // slug for any org), besides the teams GitHub says you are in. A PR
    // that requests a review of one of them or of you, or tags one of them
    // or you, always becomes a review task (@riker/triage). Read from
    // github.reviewTeams in an older file.
    reviewTeams: string[];
    // Teams you are in whose review asks are not yours (an org-wide team
    // every PR asks): left out of the ones GitHub says you are in.
    ignoreTeams: string[];
  };
  theme: "default" | "terminal" | "mono" | "tokyo-night";
  // Whether the terminal's font is a Nerd Font, for marks like merged's
  // git-merge glyph. Unset: guessed from the fonts installed (core/glyphs.ts).
  nerdFont?: boolean;
  // false draws a connection that is still connecting (and an agent at
  // work) with a still mark instead of an animation; so does RIKER_MOTION=0
  // (core/link-state.ts).
  motion?: boolean;
  // false leaves the mouse to the terminal (a plain drag selects there
  // again): no clicks, wheel or drag-to-copy in Riker. Read at start.
  mouse?: boolean;
  // The TUI's keys: overrides by command id, and how long sequences wait.
  // Read at start: a change needs a restart.
  keys?: KeysConfig & LegacyKeysConfig;
  // Where a coding task with no mapped checkout works.
  scratchRepo?: string;
  // Folders searched for checkouts to offer (repos.ts); default ~/workspace,
  // ~/src, ~/code, ~/projects, ~/dev, ~/git. The first is where Clone puts one.
  repoRoots?: string[];
  // Opens a link or a file an agent made: a command, or argv; the target is
  // appended. Default: open (macOS), wslview (WSL), xdg-open (Linux).
  opener?: string | string[];
  // The file log (core/log.ts). Off by default; RIKER_DEV=1 or RIKER_LOG turn it
  // on without touching config.
  log: {
    enabled: boolean;
    level: "trace" | "debug" | "info" | "warn" | "error";
    // Default: riker.log under RIKER_HOME.
    file?: string;
    // Rolls over to <file>.1 past this; default 10 MB.
    maxBytes?: number;
    // Perf counters (core/perf.ts, perf.db) ride on the log: on whenever it
    // is, unless this is false.
    perf?: boolean;
    // A timing at or past this many ms keeps an example; default 50.
    slowMs?: number;
  };
  // Connector tools agents may call, by capability (core/capabilities.ts).
  // Opt-in: nothing is granted until a role lists a capability.
  capabilities: {
    // capability -> MCP server segment, overriding the built-in one.
    servers: Record<string, string>;
    // capability -> bare tool names, overriding the built-in list.
    tools: Record<string, string[]>;
    // capability -> a Claude Code plugin ("name@marketplace", a bare name, or
    // an absolute folder), loaded into headless calls with --plugin-dir.
    plugins: Record<string, string>;
    // capability -> commands allowed on Bash ("plannotator annotate").
    commands: Record<string, string[]>;
    // role -> capabilities; no role inherits another's.
    grants: { general?: string[]; assistant?: string[]; manager?: string[] };
    // role -> an output style laid into its system prompt (core/styles.ts):
    // "plugin:style", a bare plugin with one style, or an absolute .md path.
    styles?: { general?: string; assistant?: string; manager?: string };
  };
  // Task actions by name (core/task-actions.ts): a built-in changed field by
  // field, turned off with false, or a new one registered.
  actions?: Record<string, ActionConfig>;
  // Session digests (docs/session-digests-design.md): the defaults only. A
  // project or task turns its own on or off on its row (core/digests.ts).
  journal: { enabled: boolean };
  story: { enabled: boolean };
  digests: { watcherModel: string };
  // New reviews and comments on a PR a task works on go to its agent by
  // themselves, starting one that stopped (core/review-forward.ts): the
  // default only, a project turns its own on or off.
  forwardReviews: { enabled: boolean };
  // A plugin's section, by its key (ConfigSection): kept as written.
  [section: string]: unknown;
}

export const DEFAULT_CONFIG: RikerConfig = {
  repos: {},
  brain: {
    triageModel: "haiku",
    agentModel: "sonnet",
    assistantModel: "sonnet",
    assistantSimpleModel: "haiku",
    schedulerModel: "haiku",
  },
  maxActiveAgents: 4,
  spend: { capEnabled: true, dailyUsd: 25 },
  chat: { idleMinutes: 55, homeMaxTokens: 60_000 },
  runtime: { general: "claude", models: {} },
  inbox: { expireDays: 14 },
  worktreeCommand:
    "wt -C {repo_path} switch {create} {branch} --no-cd --format json -y",
  autostart: true,
  learning: true,
  triage: {
    noise: [
      {
        author: "\\[bot\\]$|^dependabot|^github-actions",
        reason: "a bot wrote it",
      },
      { githubReason: ["ci_activity"], reason: "CI activity" },
      {
        githubReason: ["state_change", "subscribed"],
        reason: "a state change on a thread you only follow",
      },
    ],
    escalate: {
      github: ["assign", "mention", "review_requested"],
      slack: ["dm", "mention"],
    },
    reviewTeams: [],
    ignoreTeams: [],
  },
  theme: "default",
  log: { enabled: false, level: "info" },
  capabilities: {
    servers: {},
    tools: {},
    plugins: {},
    commands: {},
    grants: {},
    styles: {},
  },
  journal: { enabled: false },
  story: { enabled: false },
  digests: { watcherModel: "haiku" },
  forwardReviews: { enabled: false },
};

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K];
};

// Keys renamed or moved since they first shipped, still read from an old
// file. github.repos and github.reviewTeams were core's and triage's inside
// GitHub's section; they move out of it on the first read, so a write
// leaves only the new key.
interface LegacyKeys {
  agentsAtOnce?: number;
  github?: { repos?: Record<string, string>; reviewTeams?: string[] } & Record<
    string,
    unknown
  >;
}

export function mergeConfig(
  raw: DeepPartial<RikerConfig> & LegacyKeys,
): RikerConfig {
  const { agentsAtOnce, github, ...rest } = raw;
  const {
    repos: oldRepos,
    reviewTeams: oldTeams,
    ...githubRest
  } = github ?? {};
  return {
    ...DEFAULT_CONFIG,
    ...rest,
    ...(github ? { github: githubRest } : {}),
    maxActiveAgents:
      raw.maxActiveAgents ?? agentsAtOnce ?? DEFAULT_CONFIG.maxActiveAgents,
    repos: { ...oldRepos, ...raw.repos },
    brain: { ...DEFAULT_CONFIG.brain, ...raw.brain },
    spend: { ...DEFAULT_CONFIG.spend, ...raw.spend },
    chat: { ...DEFAULT_CONFIG.chat, ...raw.chat },
    runtime: {
      ...DEFAULT_CONFIG.runtime,
      ...raw.runtime,
      models: { ...DEFAULT_CONFIG.runtime.models, ...raw.runtime?.models },
    },
    inbox: { ...DEFAULT_CONFIG.inbox, ...raw.inbox },
    triage: {
      ...DEFAULT_CONFIG.triage,
      ...raw.triage,
      escalate: { ...DEFAULT_CONFIG.triage.escalate, ...raw.triage?.escalate },
      reviewTeams:
        raw.triage?.reviewTeams ??
        oldTeams ??
        DEFAULT_CONFIG.triage.reviewTeams,
    },
    log: { ...DEFAULT_CONFIG.log, ...raw.log },
    capabilities: {
      servers: { ...raw.capabilities?.servers },
      tools: { ...raw.capabilities?.tools },
      plugins: { ...raw.capabilities?.plugins },
      commands: { ...raw.capabilities?.commands },
      grants: { ...raw.capabilities?.grants },
      styles: { ...raw.capabilities?.styles },
    },
    actions: { ...raw.actions },
    journal: { ...DEFAULT_CONFIG.journal, ...raw.journal },
    story: { ...DEFAULT_CONFIG.story, ...raw.story },
    digests: { ...DEFAULT_CONFIG.digests, ...raw.digests },
    forwardReviews: {
      ...DEFAULT_CONFIG.forwardReviews,
      ...raw.forwardReviews,
    },
  } as RikerConfig;
}

// ── a plugin's section ──────────────────────────────────────────────────

// A plugin's part of config.json, under its own key: its defaults, and how
// what the file holds is laid over them. `of` reads it from a config value,
// whole (once per value); `config` lets a default follow another key (the
// remote polls less often under Slack's claude-mcp transport).
export interface ConfigSection<T> {
  key: string;
  defaults: T;
  of(config: RikerConfig): T;
}

// Core's own keys, which no section may take.
export const CORE_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULT_CONFIG),
  "tmuxSocket",
  "docBudgets",
  "nerdFont",
  "motion",
  "mouse",
  "keys",
  "scratchRepo",
  "repoRoots",
  "opener",
  "actions",
]);

export function configSection<T extends object>(
  key: string,
  defaults: T,
  merge: (written: Partial<T>, config: RikerConfig) => T = (written) => ({
    ...defaults,
    ...written,
  }),
): ConfigSection<T> {
  const read = new WeakMap<RikerConfig, T>();
  return {
    key,
    defaults,
    of(config) {
      const known = read.get(config);
      if (known) {
        return known;
      }
      const written = config[key];
      const whole = merge(
        written && typeof written === "object" ? (written as Partial<T>) : {},
        config,
      );
      read.set(config, whole);
      return whole;
    },
  };
}

function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function parseFile(
  file: string,
): { raw: DeepPartial<RikerConfig> } | { trouble: string } {
  if (!existsSync(file)) {
    return { raw: {} };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? { raw: raw as DeepPartial<RikerConfig> }
      : { trouble: "it must hold one JSON object" };
  } catch (err) {
    return { trouble: err instanceof Error ? err.message : String(err) };
  }
}

// Why config.json cannot be read, or null when it can (or is missing).
export function configTrouble(file = paths.config()): string | null {
  const read = parseFile(file);
  return "trouble" in read ? read.trouble : null;
}

// Settings read once at start, some only in part (an action's key, a
// poll's pace): a change to one is in full use after a restart.
const READ_AT_START = [
  "theme",
  "mouse",
  "keys",
  "actions",
  "tmuxSocket",
  "github",
  "slack",
  "remote",
];

// Which of the settings that differ between two configs need a restart.
export function needsRestart(was: RikerConfig, now: RikerConfig): string[] {
  return READ_AT_START.filter((key) => !Bun.deepEquals(was[key], now[key]));
}

function readFile(file: string): RikerConfig {
  const read = parseFile(file);
  return mergeConfig("raw" in read ? read.raw : {});
}

// One read of config.json, for an entry point that needs a setting before
// it has a source to hand around (the theme, the log, the tmux server).
export function loadConfig(file = paths.config()): RikerConfig {
  return readFile(file);
}

// What the engine, the desk and the drivers are handed instead of reaching
// for a global: the config as it is now, and the one way to change it. A
// long-lived holder keeps the source and asks get() when it needs a setting,
// so an edit (yours, a learned noise rule, a repo mapped mid-start) is seen
// on the next use without a restart. Functions that run once take the
// RikerConfig value get() returned.
export interface ConfigSource {
  get(): RikerConfig;
  update(change: (config: RikerConfig) => RikerConfig): RikerConfig;
}

// ~/.riker/config.json, re-read when its mtime changes. One saved half
// edited, so it does not parse, leaves the last good config in use.
export function fileConfig(file = paths.config()): ConfigSource {
  let cached: RikerConfig | undefined;
  let cachedMtime: number | null = null;
  const get = (): RikerConfig => {
    const mtime = mtimeOf(file);
    if (cached && mtime === cachedMtime) {
      return cached;
    }
    const read = parseFile(file);
    if ("raw" in read) {
      cached = mergeConfig(read.raw);
    }
    cached ??= mergeConfig({});
    cachedMtime = mtime;
    return cached;
  };
  return {
    get,
    update(change) {
      const next = change(get());
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
      cached = next;
      cachedMtime = mtimeOf(file);
      return next;
    },
  };
}

// In memory, never the file: tests and the fixture day.
export function fixedConfig(
  initial: RikerConfig = DEFAULT_CONFIG,
): ConfigSource {
  let current = initial;
  return {
    get: () => current,
    update(change) {
      current = change(current);
      return current;
    },
  };
}
