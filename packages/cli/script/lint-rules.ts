// Riker's own oxlint rules, loaded through .oxlintrc.json's jsPlugins.
//
// riker/no-wall-clock: a test reads no clock. `new Date()`, `Date()` and
// `Date.now()` make a test pass or fail by the day it runs (a fixed `seen:`
// date ages past a 30-day window), so a test names its dates
// (`new Date("2026-11-13T09:00:00Z")`), or freezes the clock with bun:test's
// `setSystemTime` where the code under test reads it. A wait loop's deadline
// is elapsed time, not a date: `performance.now()`.
//
// riker/no-unyielded-effect: an Effect is a description, so a statement that
// builds one and drops it (`Effect.sleep("1 second");` inside a generator,
// missing its `yield*`) does nothing, and oxlint's promise rules cannot see
// it. A statement may not be a call rooted at a name imported from effect,
// `.pipe(...)` chains included; the run* functions are how an Effect is run
// from plain code, and no-floating-promises already guards runPromise.
//
// riker/no-detached-fiber: a fiber that outlives its call lives in a scope
// (FiberSet.run, FiberMap.run, forkScoped, forkIn), so closing the scope
// interrupts it. `forkDetach` is flagged everywhere, and Effect.runFork,
// runPromise and runSync in packages/*/src outside the edges (RUN_EDGES):
// the entry point, the TUI's runtime, the engine's layer, the plain runner
// (core/runner.ts, the default runtime for an engine with no layer), and
// two that run only synchronous Effects to their end: a Schedule stepped
// by hand (core/schedule.ts) and plugins' layers built for code with no
// engine layer (core/plugins.ts).
//
// riker/no-raw-timer, no-raw-clock, no-raw-world, no-raw-void: src reaches
// time and the world through ports, so a test can hold them. A timer (`setTimeout`,
// `setInterval`, `setImmediate`, `Bun.sleep`) goes through the engine's
// Runner (core/runner.ts); the time now (`Date.now()`, `new Date()`,
// `performance.now()`) comes from the caller as `at` or from runner.now();
// a process or the network (`Bun.spawn`, `fetch`, child_process) goes
// through a one-door module (DOORS); and work nobody awaits (`void
// promise`) goes through the runner's spawn, or the TUI's riker.spawn, so
// the engine's idle counts it and its stop interrupts it (a door keeps its
// own process's plumbing). They hold in packages/*/src, tests
// aside. Each file may keep the raw sites raw-baseline.json counts for it
// (`bun run lint:baseline` writes it); one more fails, and every site in
// that file is named, since which one is new cannot be told.
//
// riker/package-boundaries: a package imports only the packages ALLOWED
// gives it, by name, never by a relative path into another package, and
// its package.json names each one its src imports. Core knows no plugin;
// plugins know core and never each other, so triage and a connection can
// each change alone.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
// The plugin API does not export its AST types; read them off a visitor.
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type Expression = Parameters<
  NonNullable<Visitor["ExpressionStatement"]>
>[0]["expression"];
type CallExpression = Extract<Expression, { type: "CallExpression" }>;
type NewExpression = Extract<Expression, { type: "NewExpression" }>;
type Context = Parameters<NonNullable<Rule["create"]>>[0];
type Reported = Parameters<Context["report"]>[0];
type Hit = Extract<Reported, { node: unknown }>["node"];

const MESSAGE =
  "A test reads no clock: name the date, or setSystemTime; a wait loop " +
  "times itself with performance.now()";

const isDate = (node: { type: string }) =>
  node.type === "Identifier" && "name" in node && node.name === "Date";

export const noWallClock: Rule = {
  meta: {
    type: "problem",
    docs: { description: "Tests name their dates instead of reading now" },
    schema: [],
  },
  create(context) {
    return {
      NewExpression(node) {
        if (isDate(node.callee) && node.arguments.length === 0) {
          context.report({ node, message: MESSAGE });
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        const now =
          callee.type === "MemberExpression" &&
          isDate(callee.object) &&
          !callee.computed &&
          callee.property.type === "Identifier" &&
          callee.property.name === "now";
        if (now || isDate(callee)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
};

const UNYIELDED =
  "An Effect built and dropped does nothing: yield* it, return it, or run " +
  "it at a boundary";

// The name a call chain starts from: `Effect` in Effect.sleep(1).pipe(...).
function rootName(node: Expression): string | null {
  let at: Expression = node;
  for (;;) {
    if (at.type === "CallExpression") {
      at = at.callee;
    } else if (at.type === "MemberExpression") {
      at = at.object;
    } else if (at.type === "Identifier") {
      return at.name;
    } else {
      return null;
    }
  }
}

// The function a call ends in: `pipe` in Effect.sleep(1).pipe(...).
function calledName(node: CallExpression): string | null {
  const callee = node.callee;
  if (callee.type === "Identifier") {
    return callee.name;
  }
  if (
    callee.type === "MemberExpression" &&
    callee.property.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return null;
}

export const noUnyieldedEffect: Rule = {
  meta: {
    type: "problem",
    docs: { description: "An Effect built as a statement is never run" },
    schema: [],
  },
  create(context) {
    const fromEffect = new Set<string>();
    return {
      ImportDeclaration(node) {
        const source = String(node.source.value);
        if (source !== "effect" && !source.startsWith("effect/")) {
          return;
        }
        for (const spec of node.specifiers) {
          fromEffect.add(spec.local.name);
        }
      },
      ExpressionStatement(node) {
        const call = node.expression;
        if (call.type !== "CallExpression") {
          return;
        }
        const root = rootName(call);
        if (!root || !fromEffect.has(root)) {
          return;
        }
        if (calledName(call)?.startsWith("run")) {
          return;
        }
        context.report({ node, message: UNYIELDED });
      },
    };
  },
};

// The one file in src that may touch raw timers and the clock.
const RUNNER = "packages/core/src/runner.ts";

// The one-door modules: each is the only way to its process or service.
export const DOORS = [
  "packages/core/src/mux.ts",
  "packages/harness-claude/src/runtime.ts",
  "packages/core/src/proc.ts",
  "packages/core/src/embed.ts",
  "packages/github/src/client.ts",
  "packages/harness-codex/src/client.ts",
  "packages/slack/src/token.ts",
  "packages/slack/src/claude-mcp.ts",
  "packages/tui/src/terminal/pty-session.ts",
  "packages/tui/src/terminal/clipboard.ts",
];

// The last packages/<name>/src/ in the path: a test's scratch copy of a
// src file is read as that file.
const SRC = /.*\/(packages\/[^/]+\/src\/.+)$/;

type Baseline = Record<string, Record<string, number>>;
let baseline: Baseline | null = null;

// RIKER_LINT_NO_BASELINE counts every site, for writing the baseline.
function allowed(file: string, rule: string): number {
  if (process.env.RIKER_LINT_NO_BASELINE) {
    return 0;
  }
  baseline ??= JSON.parse(
    readFileSync(new URL("./raw-baseline.json", import.meta.url), "utf8"),
  ) as Baseline;
  return baseline[file]?.[rule] ?? 0;
}

type Callee = CallExpression["callee"];

const isName = (node: Callee, name: string) =>
  node.type === "Identifier" && node.name === name;

// `object.name(...)` for one of `names`, not computed.
function isMember(callee: Callee, object: string, names: string[]): boolean {
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    isName(callee.object, object) &&
    callee.property.type === "Identifier" &&
    names.includes(callee.property.name)
  );
}

const TIMERS = ["setTimeout", "setInterval", "setImmediate"];

function ratchet(
  name: string,
  message: string,
  exempt: readonly string[],
  visit: (hit: (node: Hit) => void) => Visitor,
): Rule {
  return {
    meta: {
      type: "problem",
      docs: { description: message },
      schema: [],
    },
    create(context) {
      const file = SRC.exec(context.filename)?.[1];
      if (!file || exempt.includes(file) || /\.test\.tsx?$/.test(file)) {
        return {};
      }
      const hits: Hit[] = [];
      return {
        ...visit((node) => hits.push(node)),
        "Program:exit"() {
          const may = allowed(file, name);
          if (hits.length <= may) {
            return;
          }
          for (const node of hits) {
            context.report({
              node,
              message: `${message} (${hits.length} in this file, its baseline allows ${may})`,
            });
          }
        },
      };
    },
  };
}

export const noRawTimer = ratchet(
  "no-raw-timer",
  "A raw timer runs off the engine's clock: use the Runner's every, after " +
    "or spawn (core/runner.ts)",
  [RUNNER],
  (hit) => ({
    CallExpression(node: CallExpression) {
      const c = node.callee;
      if (
        TIMERS.some((t) => isName(c, t)) ||
        isMember(c, "globalThis", TIMERS) ||
        isMember(c, "Bun", ["sleep", "sleepSync"])
      ) {
        hit(node);
      }
    },
  }),
);

export const noRawClock = ratchet(
  "no-raw-clock",
  "A raw clock read: take `at` from the caller, or runner.now() " +
    "(core/runner.ts)",
  [RUNNER],
  (hit) => ({
    CallExpression(node: CallExpression) {
      const c = node.callee;
      if (
        isName(c, "Date") ||
        isMember(c, "Date", ["now"]) ||
        isMember(c, "performance", ["now"])
      ) {
        hit(node);
      }
    },
    NewExpression(node: NewExpression) {
      if (isName(node.callee, "Date") && node.arguments.length === 0) {
        hit(node);
      }
    },
  }),
);

export const noRawWorld = ratchet(
  "no-raw-world",
  "A process or the network outside a one-door module: call the door " +
    "(core/mux.ts, core/brain.ts, @riker/github client.ts, ...) or add one",
  DOORS,
  (hit) => ({
    CallExpression(node: CallExpression) {
      const c = node.callee;
      if (
        isName(c, "fetch") ||
        isMember(c, "globalThis", ["fetch"]) ||
        isMember(c, "Bun", ["spawn", "spawnSync"])
      ) {
        hit(node);
      }
    },
    ImportDeclaration(node) {
      const source = String(node.source.value);
      if (source === "child_process" || source === "node:child_process") {
        hit(node);
      }
    },
  }),
);

export const noRawVoid = ratchet(
  "no-raw-void",
  "Work nobody awaits runs off the engine's books: runner.spawn " +
    "(core/runner.ts), engine.spawn, or riker.spawn in the TUI",
  [RUNNER, ...DOORS],
  (hit) => ({
    UnaryExpression(node) {
      if (node.operator === "void" && node.argument.type !== "Literal") {
        hit(node);
      }
    },
  }),
);

// Where Effect.run* may start a fiber from plain code.
export const RUN_EDGES = [
  "packages/core/src/engine-layer.ts",
  "packages/core/src/plugins.ts",
  "packages/core/src/runner.ts",
  "packages/core/src/schedule.ts",
  "packages/tui/src/index.tsx",
  "packages/tui/src/context/riker.tsx",
];

const RUNS = ["runFork", "runPromise", "runSync"];

const DETACHED =
  "A fiber that outlives its call goes in a scope: FiberSet.run, " +
  "FiberMap.run, forkScoped or forkIn, never forkDetach";
const RUN_AT_EDGE =
  "Effect.run* starts a fiber outside any scope: run it at an edge " +
  "(RUN_EDGES in lint-rules.ts) or yield it";

export const noDetachedFiber: Rule = {
  meta: {
    type: "problem",
    docs: { description: DETACHED },
    schema: [],
  },
  create(context) {
    const file = SRC.exec(context.filename)?.[1];
    const held =
      file !== undefined &&
      !/\.test\.tsx?$/.test(file) &&
      !RUN_EDGES.includes(file);
    return {
      MemberExpression(node) {
        if (
          !node.computed &&
          node.property.type === "Identifier" &&
          node.property.name === "forkDetach"
        ) {
          context.report({ node, message: DETACHED });
        }
      },
      CallExpression(node: CallExpression) {
        if (held && isMember(node.callee, "Effect", RUNS)) {
          context.report({ node, message: RUN_AT_EDGE });
        }
      },
    };
  },
};

// What each package may import, besides itself.
const ALLOWED: Record<string, readonly string[]> = {
  "code-review-plannotator": [],
  core: ["code-review-plannotator"],
  triage: ["core"],
  github: ["core"],
  slack: ["core", "harness-claude"],
  "harness-claude": ["core"],
  "harness-codex": ["core"],
  fixtures: ["core", "harness-claude", "triage", "github", "slack"],
  tui: [
    "core",
    "harness-claude",
    "harness-codex",
    "fixtures",
    "triage",
    "github",
    "slack",
    "code-review-plannotator",
  ],
  cli: [
    "core",
    "harness-claude",
    "harness-codex",
    "tui",
    "fixtures",
    "triage",
    "github",
    "slack",
    "code-review-plannotator",
  ],
};

// The packages folder, the package and which of its trees a file is in.
const IN_PACKAGE = /^(.*\/packages)\/([^/]+)\/(src|test|script)\//;

// Read each time: an editor's lint server outlives an edit to the file.
function dependencies(packageDir: string): string[] {
  const json = JSON.parse(
    readFileSync(`${packageDir}/package.json`, "utf8"),
  ) as { dependencies?: Record<string, string> };
  return Object.keys(json.dependencies ?? {});
}

export const packageBoundaries: Rule = {
  meta: {
    type: "problem",
    docs: { description: "A package imports only the packages below it" },
    schema: [],
  },
  create(context) {
    const at = IN_PACKAGE.exec(context.filename);
    if (!at) {
      return {};
    }
    const [, packages, own, tree] = at as unknown as string[];
    const may = ALLOWED[own!];
    if (!may) {
      return {
        Program(node) {
          context.report({
            node,
            message:
              `@riker/${own} has no line in ALLOWED ` +
              "(packages/cli/script/lint-rules.ts): say what it may import",
          });
        },
      };
    }
    let deps: string[] | null = null;
    const problem = (spec: string): string | null => {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(context.filename), spec);
        if (!target.startsWith(`${packages}/`)) {
          return null;
        }
        const other = target.slice(packages!.length + 1).split("/")[0];
        return other === own
          ? null
          : `"${spec}" reaches into packages/${other} by path: import ` +
              `@riker/${other} by name`;
      }
      const other = /^@riker\/([^/]+)/.exec(spec)?.[1];
      if (!other || other === own) {
        return null;
      }
      if (!may.includes(other)) {
        return (
          `@riker/${own} may not import "${spec}": ALLOWED ` +
          "(packages/cli/script/lint-rules.ts) gives it " +
          (may.join(", ") || "no other package")
        );
      }
      if (tree !== "src") {
        return null;
      }
      deps ??= dependencies(`${packages}/${own}`);
      return deps.includes(`@riker/${other}`)
        ? null
        : `"${spec}" is not in packages/${own}/package.json: add ` +
            `@riker/${other} to its dependencies`;
    };
    const look = (source: Expression | null) => {
      if (source?.type !== "Literal" || typeof source.value !== "string") {
        return;
      }
      const message = problem(source.value);
      if (message) {
        context.report({ node: source, message });
      }
    };
    return {
      ImportDeclaration: (node) => look(node.source),
      ImportExpression: (node) => look(node.source),
      ExportNamedDeclaration: (node) => look(node.source),
      ExportAllDeclaration: (node) => look(node.source),
      TSImportType: (node) => look(node.source),
    };
  },
};

export default {
  meta: { name: "riker" },
  rules: {
    "package-boundaries": packageBoundaries,
    "no-wall-clock": noWallClock,
    "no-unyielded-effect": noUnyieldedEffect,
    "no-detached-fiber": noDetachedFiber,
    "no-raw-void": noRawVoid,
    "no-raw-timer": noRawTimer,
    "no-raw-clock": noRawClock,
    "no-raw-world": noRawWorld,
  },
};
