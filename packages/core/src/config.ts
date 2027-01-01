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
import * as Schema from "effect/Schema";
import { paths } from "./paths";
import {
  describe,
  SettingKind,
  valueAt,
  withValue,
  type SettingNode,
} from "./settings";
import type { ActionConfig } from "./task-actions";

// GitHub's notification reasons, offered where a setting takes some.
const GITHUB_REASONS = [
  "assign",
  "author",
  "comment",
  "manual",
  "mention",
  "review_requested",
  "state_change",
  "subscribed",
  "team_mention",
  "ci_activity",
];

const MODELS = ["haiku", "sonnet", "opus"] as const;

const Int = (min = 0) =>
  Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(min));

const Strings = Schema.mutable(Schema.Array(Schema.String));

// A message triage files as FYI without asking a model. Every field set must
// match; author, title and body are case-insensitive regexes.
const NoiseRuleSchema = Schema.Struct({
  reason: Schema.String.annotate({
    setting: {
      label: "Reason",
      help: "What the owner reads as the reason it was filed.",
    },
  }),
  author: Schema.optionalKey(
    Schema.String.annotate({
      setting: { label: "Author", help: "A regex on who wrote it." },
    }),
  ),
  title: Schema.optionalKey(
    Schema.String.annotate({
      setting: { label: "Title", help: "A regex on its title." },
    }),
  ),
  body: Schema.optionalKey(
    Schema.String.annotate({
      setting: { label: "Body", help: "A regex on its text." },
    }),
  ),
  channel: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "Channel",
        help: 'A message\'s channel, as its plugin names it ("github", "slack").',
      },
    }),
  ),
  githubReason: Schema.optionalKey(
    Strings.annotate({
      setting: {
        label: "GitHub reasons",
        help: "GitHub's notification reason: ci_activity, subscribed, ...",
        kind: SettingKind.pick,
        suggest: GITHUB_REASONS,
      },
    }),
  ),
});
export type NoiseRule = typeof NoiseRuleSchema.Type;

const EscalateSchema = Schema.Struct({
  github: Strings.annotate({
    setting: {
      label: "GitHub reasons",
      help: 'GitHub notification reasons, and "watched" for an issue in a repo github.watch names. A review asked only of a team counts only for a team you watch.',
      kind: SettingKind.pick,
      suggest: [...GITHUB_REASONS, "watched"],
    },
  }),
  slack: Schema.mutable(
    Schema.Array(Schema.Literals(["dm", "mention"])),
  ).annotate({
    setting: {
      label: "Slack",
      help: "A direct message, a message that mentions you.",
    },
  }),
});
export type EscalateRules = typeof EscalateSchema.Type;

// Config's keys (docs/keyboard.html lists every command id and its default).
// Applied at start.
const KeysSchema = Schema.Struct({
  bind: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(Schema.String)).annotate({
      setting: {
        label: "Key bindings",
        help: 'Command id to key, replacing its default; null unbinds it. A key is a chord ("ctrl+\\\\"), a single key ("F", ":") or a sequence ("g,r").',
        kind: SettingKind.keys,
      },
    }),
  ),
  terminal: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Literals(["riker", "pass"])).annotate({
      setting: {
        label: "Keys in a terminal",
        help: 'While a terminal is attached, "riker" keeps a key for what it does outside one ("ctrl+z": undo); "pass" sends a default of Riker\'s to the terminal.',
      },
    }),
  ),
  escapeMs: Schema.optionalKey(
    Int().annotate({
      setting: {
        label: "Escape wait (ms)",
        help: "An escape sequence's second letter (k,j from the chat box or an agent).",
      },
    }),
  ),
  whichKeyMs: Schema.optionalKey(
    Int().annotate({
      setting: {
        label: "Which-key wait (ms)",
        help: "Before the which-key popup lists a sequence's next keys.",
      },
    }),
  ),
  sequenceMs: Schema.optionalKey(
    Int().annotate({
      setting: {
        label: "Sequence wait (ms)",
        help: "Before a key that runs a command and starts a sequence runs its command.",
      },
    }),
  ),
});
export type KeysConfig = typeof KeysSchema.Type;

// Keys an older config spelled outside `bind`, read once at start and laid
// under it (tui/src/keymap.ts `legacyBinds`).
export interface LegacyKeysConfig {
  goTo?: string;
  back?: string;
  forward?: string;
  railChord?: string[];
  railChordMs?: number;
}

const roleField = <S extends Schema.Top>(schema: S, label: string) =>
  Schema.optionalKey(
    schema.annotate({
      setting: { label, help: `The ${label.toLowerCase()} role.` },
    }),
  );

const ActionSchema = Schema.declare(
  (u: unknown): u is ActionConfig =>
    u === false || (typeof u === "object" && u !== null && !Array.isArray(u)),
);

export const RikerConfigSchema = Schema.Struct({
  autostart: Schema.Boolean.annotate({
    setting: {
      label: "Start general agents",
      help: "Start a general agent on a fresh general or reply task by itself.",
      group: "Agents",
    },
  }),
  maxActiveAgents: Int(1).annotate({
    setting: {
      label: "Agents at once",
      help: "How many agents may work at once, chat and coding alike. Past it, chat turns Riker starts and your coding Starts wait; a chat turn you ask for never waits.",
      group: "Agents",
    },
  }),
  learning: Schema.Boolean.annotate({
    setting: {
      label: "Learning",
      help: "Riker learns from your corrections into LEARNED.md.",
      group: "Agents",
    },
  }),
  brain: Schema.Struct({
    triageModel: Schema.String.annotate({
      setting: {
        label: "Triage",
        help: "Judges each message that comes in, and learns from your corrections.",
        suggest: MODELS,
      },
    }),
    agentModel: Schema.String.annotate({
      setting: {
        label: "Agents",
        help: "Chat agents, and any task action without a model of its own.",
        suggest: MODELS,
      },
    }),
    assistantModel: Schema.String.annotate({
      setting: {
        label: "Assistant",
        help: "Home, the Advisor, the doc pass and proposals.",
        suggest: MODELS,
      },
    }),
    assistantSimpleModel: Schema.optionalKey(
      Schema.String.annotate({
        setting: {
          label: "Assistant, simple turns",
          help: "A Home turn that is one short move or lookup runs on this one instead; empty is off.",
          suggest: MODELS,
          unset: "off",
        },
      }),
    ),
    assistantEffort: Schema.optionalKey(
      Schema.String.annotate({
        setting: {
          label: "Assistant effort",
          help: "claude's --effort for a Home turn on the assistant model. Lower answers sooner: less thinking per request.",
          suggest: ["low", "medium", "high", "xhigh", "max"],
          unset: "claude's default",
        },
      }),
    ),
    projectManagerModel: Schema.optionalKey(
      Schema.String.annotate({
        setting: {
          label: "Project manager",
          help: "A project's manager (core/manager.ts).",
          suggest: MODELS,
          unset: "the assistant model",
        },
      }),
    ),
    schedulerModel: Schema.optionalKey(
      Schema.String.annotate({
        setting: {
          label: "Scheduler",
          help: "Reads a timer's new time from your words.",
          suggest: MODELS,
          unset: "haiku",
        },
      }),
    ),
  }).annotate({
    setting: { label: "Models", help: "Which model each part of Riker asks." },
  }),
  runtime: Schema.Struct({
    general: Schema.String.annotate({
      setting: {
        label: "General tasks run on",
        help: "The runtime a general task's chat turns run on when the task names none: claude, or one the entry point handed in (codex).",
        suggest: ["claude", "codex"],
      },
    }),
    models: Schema.Record(Schema.String, Schema.String).annotate({
      setting: {
        label: "Model per runtime",
        help: "The model each runtime uses, since the agent model is claude's; empty is that runtime's own default.",
      },
    }),
  }).annotate({
    setting: {
      label: "Runtime",
      help: "Which runtime a general task's chat turns run on.",
    },
  }),
  spend: Schema.Struct({
    capEnabled: Schema.Boolean.annotate({
      setting: {
        label: "Daily cap on",
        help: "Once today's spend reaches the cap, chat turns Riker starts by itself wait and the Advisor skips its run; turns you start still run.",
      },
    }),
    dailyUsd: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      setting: {
        label: "Daily cap (USD)",
        help: "What Riker's own model calls may cost in a day. Coding agents in tmux are not counted.",
      },
    }),
  }).annotate({
    setting: {
      label: "Spend",
      help: "What Riker's own model calls may cost (core/spend.ts).",
    },
  }),
  chat: Schema.Struct({
    idleMinutes: Int().annotate({
      setting: {
        label: "New session after idle (min)",
        help: "The prompt cache lives an hour: a session idle past this starts over, reading the conversation back, which costs less than a cache re-write. 0 is off.",
      },
    }),
    homeMaxTokens: Int().annotate({
      setting: {
        label: "Home starts over past (tokens)",
        help: "Home's context grows with every turn; past this it starts a new session. 0 is off.",
      },
    }),
  }).annotate({
    setting: {
      label: "Chat sessions",
      help: "When a chat turn leaves its session for a new one.",
    },
  }),
  inbox: Schema.Struct({
    expireDays: Int().annotate({
      setting: {
        label: "Archive after (days)",
        help: "How long a message or Advisor idea stays in the Inbox from when it arrived. Past it the row is archived, never deleted. 0 keeps everything.",
      },
    }),
  }).annotate({
    setting: { label: "Inbox", help: "How long the Inbox keeps rows." },
  }),
  triage: Schema.Struct({
    noise: Schema.mutable(Schema.Array(NoiseRuleSchema)).annotate({
      setting: {
        label: "Noise rules",
        help: "Messages filed as FYI without asking a model. Set, this list replaces the defaults; the noise move appends to it.",
      },
    }),
    escalate: EscalateSchema.annotate({
      setting: {
        label: "May make a task",
        help: 'What may make a task without you: other work the model finds waits in the Inbox under "needs you".',
      },
    }),
    reviewTeams: Strings.annotate({
      setting: {
        label: "Review teams",
        help: "GitHub teams whose review asks are yours (org/team-slug, or a bare slug for any org), besides the teams GitHub says you are in.",
      },
    }),
    ignoreTeams: Strings.annotate({
      setting: {
        label: "Ignored teams",
        help: "Teams you are in whose review asks are not yours (an org-wide team every PR asks).",
      },
    }),
  }).annotate({
    setting: { label: "Triage", help: "How messages that come in are judged." },
  }),
  repos: Schema.Record(Schema.String, Schema.String).annotate({
    setting: {
      label: "Checkouts",
      help: "owner/repo to the local checkout a coding agent works in. The Repos list (r,r) checks a path before it maps one.",
      group: "Repos and worktrees",
    },
  }),
  repoRoots: Schema.optionalKey(
    Strings.annotate({
      setting: {
        label: "Repo roots",
        help: "Folders searched for checkouts to offer. The first is where Clone puts one.",
        unset: "~/workspace, ~/src, ~/code, ~/projects, ~/dev, ~/git",
        group: "Repos and worktrees",
      },
    }),
  ),
  scratchRepo: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "Scratch repo",
        help: "Where a coding task with no mapped checkout works.",
        group: "Repos and worktrees",
      },
    }),
  ),
  worktreeCommand: Schema.String.annotate({
    setting: {
      label: "Worktree command",
      help: "Makes a task's worktree. {repo_path}, {create} (-c or empty) and {branch} are filled in; stdout is wt's JSON, or a path on the last line.",
      group: "Repos and worktrees",
    },
  }),
  tmuxSocket: Schema.optionalKey(
    Schema.String.annotate({
      setting: {
        label: "tmux socket",
        help: "A private tmux server (-L).",
        unset: "your default server",
        readAtStart: true,
        group: "Repos and worktrees",
      },
    }),
  ),
  opener: Schema.optionalKey(
    Schema.Union([Schema.String, Strings]).annotate({
      setting: {
        label: "Opener",
        help: "Opens a link or a file an agent made: a command, or argv; the target is appended.",
        unset: "open (macOS), wslview (WSL), xdg-open (Linux)",
        group: "Repos and worktrees",
      },
    }),
  ),
  theme: Schema.Literals([
    "default",
    "terminal",
    "mono",
    "tokyo-night",
  ]).annotate({
    setting: {
      label: "Theme",
      help: "The TUI's colors.",
      readAtStart: true,
      group: "Look",
    },
  }),
  nerdFont: Schema.optionalKey(
    Schema.Boolean.annotate({
      setting: {
        label: "Nerd Font",
        help: "Whether the terminal's font is a Nerd Font, for marks like merged's git-merge glyph.",
        unset: "guessed from the fonts installed",
        group: "Look",
      },
    }),
  ),
  motion: Schema.optionalKey(
    Schema.Boolean.annotate({
      setting: {
        label: "Motion",
        help: "Off draws a connection still connecting (and an agent at work) with a still mark instead of an animation.",
        unset: "on",
        group: "Look",
      },
    }),
  ),
  mouse: Schema.optionalKey(
    Schema.Boolean.annotate({
      setting: {
        label: "Mouse",
        help: "Off leaves the mouse to the terminal (a plain drag selects there again): no clicks, wheel or drag-to-copy in Riker.",
        unset: "on",
        readAtStart: true,
        group: "Look",
      },
    }),
  ),
  keys: Schema.optionalKey(
    KeysSchema.annotate({
      setting: {
        label: "Keys",
        help: "The TUI's keys: overrides by command id, and how long sequences wait.",
        readAtStart: true,
      },
    }),
  ),
  capabilities: Schema.Struct({
    grants: Schema.Struct({
      general: roleField(Strings, "General"),
      assistant: roleField(Strings, "Assistant"),
      manager: roleField(Strings, "Manager"),
    }).annotate({
      setting: {
        label: "Grants",
        help: "Role to capabilities. Opt-in: nothing is granted until a role lists it; no role inherits another's.",
        kind: SettingKind.grants,
      },
    }),
    styles: Schema.optionalKey(
      Schema.Struct({
        general: roleField(Schema.String, "General"),
        assistant: roleField(Schema.String, "Assistant"),
        manager: roleField(Schema.String, "Manager"),
      }).annotate({
        setting: {
          label: "Output styles",
          help: 'An output style laid into a role\'s system prompt: "plugin:style", a bare plugin with one style, or an absolute .md path.',
        },
      }),
    ),
    servers: Schema.Record(Schema.String, Schema.String).annotate({
      setting: {
        label: "MCP servers",
        help: "Capability to MCP server segment, overriding the built-in one.",
      },
    }),
    tools: Schema.Record(Schema.String, Strings).annotate({
      setting: {
        label: "Tools",
        help: "Capability to bare tool names, overriding the built-in list.",
      },
    }),
    plugins: Schema.Record(Schema.String, Schema.String).annotate({
      setting: {
        label: "Plugins",
        help: 'Capability to a Claude Code plugin ("name@marketplace", a bare name, or an absolute folder), loaded into headless calls.',
      },
    }),
    commands: Schema.Record(Schema.String, Strings).annotate({
      setting: {
        label: "Commands",
        help: 'Capability to commands allowed on Bash ("plannotator annotate").',
      },
    }),
  }).annotate({
    setting: {
      label: "Capabilities",
      help: "Connector tools agents may call, by capability (core/capabilities.ts).",
    },
  }),
  actions: Schema.optionalKey(
    Schema.Record(Schema.String, ActionSchema).annotate({
      setting: {
        label: "Task actions",
        help: "Task actions by name: a built-in changed field by field, turned off with false, or a new one registered.",
        kind: SettingKind.json,
        readAtStart: true,
        group: "Task actions",
      },
    }),
  ),
  docBudgets: Schema.optionalKey(
    Schema.Record(Schema.String, Int()).annotate({
      setting: {
        label: "Doc budgets",
        help: 'Characters a brain doc may take in a prompt, by file name ("JOB.md"), overriding the built-in budget.',
        group: "Task actions",
      },
    }),
  ),
  journal: Schema.Struct({
    enabled: Schema.Boolean.annotate({
      setting: {
        label: "On",
        help: "The default; a project or task turns its own on or off on its row.",
      },
    }),
  }).annotate({
    setting: { label: "Journal", help: "Session digests: the journal." },
  }),
  story: Schema.Struct({
    enabled: Schema.Boolean.annotate({
      setting: {
        label: "On",
        help: "The default; a project or task turns its own on or off on its row.",
      },
    }),
  }).annotate({
    setting: { label: "Story", help: "Session digests: the story." },
  }),
  digests: Schema.Struct({
    watcherModel: Schema.String.annotate({
      setting: {
        label: "Watcher model",
        help: "Writes the session digests.",
        suggest: MODELS,
      },
    }),
  }).annotate({
    setting: {
      label: "Digests",
      help: "Session digests (docs/session-digests-design.md).",
    },
  }),
  forwardReviews: Schema.Struct({
    enabled: Schema.Boolean.annotate({
      setting: {
        label: "On",
        help: "New reviews and comments on a task's PR go to its agent, starting one that stopped. The default; a project turns its own on or off.",
      },
    }),
  }).annotate({
    setting: {
      label: "Forward reviews",
      help: "Reviews to the agent (core/review-forward.ts).",
    },
  }),
  log: Schema.Struct({
    enabled: Schema.Boolean.annotate({
      setting: {
        label: "On",
        help: "The file log. RIKER_DEV=1 or RIKER_LOG turn it on without touching config.",
      },
    }),
    level: Schema.Literals([
      "trace",
      "debug",
      "info",
      "warn",
      "error",
    ]).annotate({
      setting: {
        label: "Level",
        help: "The least a line must be to be written.",
      },
    }),
    file: Schema.optionalKey(
      Schema.String.annotate({
        setting: {
          label: "File",
          help: "Where the log goes.",
          unset: "riker.log under RIKER_HOME",
        },
      }),
    ),
    maxBytes: Schema.optionalKey(
      Int(1).annotate({
        setting: {
          label: "Roll over past (bytes)",
          help: "Rolls over to <file>.1 past this.",
          unset: "10 MB",
        },
      }),
    ),
    perf: Schema.optionalKey(
      Schema.Boolean.annotate({
        setting: {
          label: "Perf counters",
          help: "Perf counters (core/perf.ts, perf.db) ride on the log: on whenever it is, unless this is off.",
          unset: "on",
        },
      }),
    ),
    slowMs: Schema.optionalKey(
      Int().annotate({
        setting: {
          label: "Slow at (ms)",
          help: "A timing at or past this keeps an example.",
          unset: "50",
        },
      }),
    ),
  }).annotate({
    setting: { label: "Log", help: "The file log (core/log.ts)." },
  }),
});

export type RikerConfig = typeof RikerConfigSchema.Type & {
  readonly keys?: LegacyKeysConfig;
  // A plugin's section, by its key (ConfigSection): kept as written.
  readonly [section: string]: unknown;
};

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

// A plugin's part of config.json, under its own key: the schema it is
// declared with (its type, and the `setting` annotations the Settings modal
// lists it by: the schema's own names the section), its defaults, and how
// what the file holds is laid over them. `of` reads it from a config value,
// whole (once per value); `config` lets a default follow another key (the
// remote polls less often under Slack's claude-mcp transport).
export interface ConfigSection<T> {
  key: string;
  defaults: T;
  of(config: RikerConfig): T;
  // Its keys, as the Settings modal lists them, under its own name.
  settings: SettingNode;
}

// Core's own keys, which no section may take.
export const CORE_KEYS: ReadonlySet<string> = new Set(
  Object.keys(RikerConfigSchema.fields),
);

// Every core key, as the Settings modal lists it.
export const coreSettings: readonly SettingNode[] = describe(RikerConfigSchema);

export function configSection<S extends Schema.Top & { Type: object }>(
  key: string,
  schema: S,
  defaults: S["Type"],
  merge: (written: Partial<S["Type"]>, config: RikerConfig) => S["Type"] = (
    written,
  ) => ({
    ...defaults,
    ...written,
  }),
): ConfigSection<S["Type"]> {
  type T = S["Type"];
  const read = new WeakMap<RikerConfig, T>();
  const meta = Schema.resolveAnnotations(schema)?.setting;
  return {
    key,
    defaults,
    settings: {
      path: [key],
      meta: meta ?? { label: key, help: "" },
      kind: SettingKind.group,
      optional: true,
      fields: describe(schema, [key]),
      choices: [],
      item: null,
      ast: schema.ast,
    },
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

function parseFile(file: string): WrittenConfig {
  if (!existsSync(file)) {
    return { raw: {} };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? { raw: raw as Record<string, unknown> }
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
// poll's pace): a change to one is in full use after a restart. Core's say
// so on their `setting`, and a plugin's section on its schema's.
export function readAtStart(
  sections: readonly ConfigSection<object>[] = [],
): string[] {
  return [
    ...coreSettings.filter((n) => n.meta.readAtStart).map((n) => n.path[0]),
    ...sections.filter((s) => s.settings.meta.readAtStart).map((s) => s.key),
  ];
}

// Which of the settings that differ between two configs need a restart.
export function needsRestart(
  was: RikerConfig,
  now: RikerConfig,
  sections: readonly ConfigSection<object>[] = [],
): string[] {
  return readAtStart(sections).filter(
    (key) => !Bun.deepEquals(was[key], now[key]),
  );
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

// What config.json holds as written, before defaults are laid under it, or
// why it cannot be read.
export type WrittenConfig =
  | { raw: Record<string, unknown> }
  | { trouble: string };

// The file with its older spellings moved to their new keys (the new one
// wins), as mergeConfig reads them. A write starts from it, or a repo removed
// from repos would come back from github.repos.
function respelled(raw: Record<string, unknown>): Record<string, unknown> {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  let next = raw;
  const move = (
    old: string[],
    now: string[],
    join: (was: unknown, is: unknown) => unknown = (was, is) => is ?? was,
  ) => {
    const was = valueAt(next, old);
    if (was === undefined) {
      return;
    }
    next = withValue(next, old, undefined);
    next = withValue(next, now, join(was, valueAt(next, now)));
  };
  move(["github", "repos"], ["repos"], (was, is) => ({
    ...(isObject(was) ? was : {}),
    ...(isObject(is) ? is : {}),
  }));
  move(["github", "reviewTeams"], ["triage", "reviewTeams"]);
  move(["agentsAtOnce"], ["maxActiveAgents"]);
  move(["brain", "slackModel"], ["slack", "model"]);
  return next;
}

// The file as written with one key changed (undefined removes it, so it
// follows its default again): every other key stays as the owner wrote it.
export function writtenWith(
  raw: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  return withValue(respelled(raw), path, value);
}

export class ConfigUnreadable extends Error {
  constructor(trouble: string) {
    super(
      `config.json is not valid (${trouble}): fix it with Edit config before a setting is saved`,
    );
  }
}

// What the engine, the desk and the drivers are handed instead of reaching
// for a global: the config as it is now, and the ways to change it. A
// long-lived holder keeps the source and asks get() when it needs a setting,
// so an edit (yours, a learned noise rule, a repo mapped mid-start) is seen
// on the next use without a restart. Functions that run once take the
// RikerConfig value get() returned.
export interface ConfigSource {
  get(): RikerConfig;
  // The file as written, for what the owner set and what follows a default.
  written(): WrittenConfig;
  // One key written (undefined removes it), the rest of the file as it was.
  // Throws ConfigUnreadable, and writes nothing, when the file does not
  // parse.
  set(path: readonly string[], value: unknown): RikerConfig;
  // The whole value replaced, defaults and all: tests and the fixture day.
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
  const write = (raw: Record<string, unknown>): RikerConfig => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
    cached = mergeConfig(raw);
    cachedMtime = mtimeOf(file);
    return cached;
  };
  return {
    get,
    written: () => parseFile(file),
    set(path, value) {
      const read = parseFile(file);
      if ("trouble" in read) {
        throw new ConfigUnreadable(read.trouble);
      }
      return write(writtenWith(read.raw, path, value));
    },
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

// In memory, never the file: tests and the fixture day. `set` keeps what it
// wrote apart, as the file would, and lays it over the starting value.
export function fixedConfig(
  initial: RikerConfig = DEFAULT_CONFIG,
): ConfigSource {
  let current = initial;
  let raw: Record<string, unknown> = {};
  return {
    get: () => current,
    written: () => ({ raw }),
    set(path, value) {
      raw = writtenWith(raw, path, value);
      const base = mergeConfig({});
      current = withValue(
        current,
        path,
        value === undefined ? valueAt(base, path) : value,
      ) as RikerConfig;
      return current;
    },
    update(change) {
      current = change(current);
      return current;
    },
  };
}
