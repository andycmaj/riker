// Riker's oxlint rules as `bun run lint` runs them: real oxlint, the plugin
// from .oxlintrc.json, one file per case. oxlint's RuleTester refuses Bun.

import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const PLUGIN = join(ROOT, "packages/cli/script/lint-rules.ts");
const OXLINT = join(ROOT, "node_modules/.bin/oxlint");

const ALLOWED = [
  'const at = new Date("2026-11-13T09:00:00Z");',
  "const later = new Date(at.getTime() + 60_000);",
  "const end = performance.now() + 3000;",
  "const parsed = Date.parse(seen);",
  "const n = clock.now();",
  "const d = Date[now]();",
];

const FLAGGED = [
  "const at = new Date();",
  "const at = new Date;",
  "const s = Date();",
  "const end = Date.now() + 3000;",
  "const at = new Date(Date.now() - 1000);",
];

const IMPORTS = 'import { Effect, FiberSet } from "effect";\n';

const EFFECT_ALLOWED = [
  "const sleep = Effect.sleep(1);",
  "export const go = Effect.gen(function* () { yield* Effect.sleep(1); });",
  "const go = () => Effect.sleep(1);",
  "Effect.runFork(Effect.sleep(1));",
  "void Effect.runPromise(Effect.sleep(1));",
  "forkLoop(Effect.sleep(1));",
  "Other.sleep(1);",
];

const EFFECT_FLAGGED = [
  "Effect.sleep(1);",
  "export const go = Effect.gen(function* () { Effect.sleep(1); });",
  'Effect.sleep(1).pipe(Effect.delay("1 second"));',
  "FiberSet.clear(set);",
];

function lint(
  cases: string[],
  rule = "no-wall-clock",
  prefix = "",
): Map<string, number> {
  // oxlint names files by their real path, and macOS's tmpdir is a link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "riker-lint-")));
  const config = join(dir, "oxlintrc.json");
  writeFileSync(
    config,
    JSON.stringify({
      jsPlugins: [PLUGIN],
      rules: { [`riker/${rule}`]: "error" },
    }),
  );
  const files = cases.map((code, i) => {
    const file = join(dir, `case${i}.ts`);
    writeFileSync(file, `${prefix}${code}\n`);
    return file;
  });
  const out = Bun.spawnSync([
    OXLINT,
    "-c",
    config,
    "--format",
    "unix",
    ...files,
  ])
    .stdout.toString()
    .split("\n")
    .filter((l) => l.includes(`riker(${rule})`));
  return new Map(
    cases.map((code, i) => [
      code,
      out.filter((l) => l.startsWith(`${files[i]}:`)).length,
    ]),
  );
}

describe("riker/no-wall-clock", () => {
  test("flags reading the clock", () => {
    for (const [code, hits] of lint(FLAGGED)) {
      expect({ code, hits }).toEqual({ code, hits: 1 });
    }
  });

  test("leaves named dates, Date.parse and performance.now alone", () => {
    for (const [code, hits] of lint(ALLOWED)) {
      expect({ code, hits }).toEqual({ code, hits: 0 });
    }
  });

  test("lint turns it on for every package's tests", () => {
    const rc = readFileSync(join(ROOT, ".oxlintrc.json"), "utf8");
    expect(rc).toContain('"./packages/cli/script/lint-rules.ts"');
    expect(rc).toMatch(
      /"files": \["packages\/\*\/test\/\*\*"\],\s*"rules": \{ "riker\/no-wall-clock": "error" \}/,
    );
  });
});

describe("riker/no-unyielded-effect", () => {
  test("flags an Effect built as a statement and dropped", () => {
    for (const [code, hits] of lint(
      EFFECT_FLAGGED,
      "no-unyielded-effect",
      IMPORTS,
    )) {
      expect({ code, hits }).toEqual({ code, hits: 1 });
    }
  });

  test("leaves yielded, returned, run and non-effect calls alone", () => {
    for (const [code, hits] of lint(
      EFFECT_ALLOWED,
      "no-unyielded-effect",
      IMPORTS,
    )) {
      expect({ code, hits }).toEqual({ code, hits: 0 });
    }
  });

  test("lint turns it on everywhere", () => {
    const rc = readFileSync(join(ROOT, ".oxlintrc.json"), "utf8");
    expect(rc).toContain('"riker/no-unyielded-effect": "error"');
  });
});
