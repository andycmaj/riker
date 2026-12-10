// Riker's own oxlint rules, loaded through .oxlintrc.json's jsPlugins.
//
// riker/no-wall-clock: a test reads no clock. `new Date()`, `Date()` and
// `Date.now()` make a test pass or fail by the day it runs (a fixed `seen:`
// date ages past a 30-day window), so a test names its dates
// (`new Date("2026-11-13T09:00:00Z")`), or freezes the clock with bun:test's
// `setSystemTime` where the code under test reads it. A wait loop's deadline
// is elapsed time, not a date: `performance.now()`.
import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];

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

export default {
  meta: { name: "riker" },
  rules: { "no-wall-clock": noWallClock },
};
