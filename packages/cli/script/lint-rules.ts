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
import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
// The plugin API does not export its AST types; read them off a visitor.
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type Expression = Parameters<
  NonNullable<Visitor["ExpressionStatement"]>
>[0]["expression"];
type CallExpression = Extract<Expression, { type: "CallExpression" }>;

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

export default {
  meta: { name: "riker" },
  rules: {
    "no-wall-clock": noWallClock,
    "no-unyielded-effect": noUnyieldedEffect,
  },
};
