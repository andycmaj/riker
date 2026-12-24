// Riker's oxlint rules as `bun run lint` runs them: real oxlint, the plugin
// from .oxlintrc.json, one file per case. oxlint's RuleTester refuses Bun.

import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BASELINE, rawCounts } from "../script/raw-baseline";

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

// `place` puts case i at a path under the scratch dir: the raw rules read
// only packages/<name>/src/.
function lint(
  cases: string[],
  rule = "no-wall-clock",
  prefix = "",
  place: (i: number) => string = (i) => `case${i}.ts`,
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
    const file = join(dir, place(i));
    mkdirSync(dirname(file), { recursive: true });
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

const inSrc = (i: number) => `packages/demo/src/case${i}.ts`;

const RUN = "Effect.runPromise(Effect.sleep(1));";

describe("riker/no-detached-fiber", () => {
  test("flags forkDetach anywhere", () => {
    const code = "const f = Effect.sleep(1).pipe(Effect.forkDetach);";
    const call = "Effect.forkDetach(Effect.sleep(1));";
    for (const [c, hits] of lint(
      [code, call],
      "no-detached-fiber",
      IMPORTS,
      (i) => `packages/tui/src/context/riker${i}.tsx`,
    )) {
      expect({ c, hits }).toEqual({ c, hits: 1 });
    }
  });

  test("flags Effect.run* in src off the edges, not at one or in a test", () => {
    const places = [
      "packages/core/src/desk.ts",
      "packages/core/src/engine-layer.ts",
      "packages/tui/src/context/riker.tsx",
      "packages/core/src/desk.test.ts",
      "packages/demo/script/x.ts",
    ];
    const hits = lint(
      places.map((_, i) => `${RUN} // ${i}`),
      "no-detached-fiber",
      IMPORTS,
      (i) => places[i]!,
    );
    expect([...hits.values()]).toEqual([1, 0, 0, 0, 0]);
  });

  test("lint turns it on", () => {
    const rc = readFileSync(join(ROOT, ".oxlintrc.json"), "utf8");
    expect(rc).toContain('"riker/no-detached-fiber": "error"');
  });
});

const RAW: Record<string, { flagged: string[]; allowed: string[] }> = {
  "no-raw-timer": {
    flagged: [
      "setTimeout(() => {}, 1);",
      "setInterval(() => {}, 1);",
      "setImmediate(() => {});",
      "globalThis.setTimeout(() => {}, 1);",
      "await Bun.sleep(1);",
    ],
    allowed: [
      "runner.after(1, () => {});",
      "clearTimeout(t);",
      "queue.setTimeout(1);",
    ],
  },
  "no-raw-clock": {
    flagged: [
      "const t = Date.now();",
      "const d = new Date();",
      "const s = Date();",
      "const p = performance.now();",
    ],
    allowed: [
      'const d = new Date("2026-11-13T09:00:00Z");',
      "const t = runner.now();",
      "const p = Date.parse(s);",
    ],
  },
  "no-raw-world": {
    flagged: [
      'Bun.spawn(["ls"]);',
      'Bun.spawnSync(["ls"]);',
      "await fetch(url);",
      'import { spawn } from "node:child_process";',
    ],
    allowed: ["await mux().state();", "store.fetch(1);", "Bun.file(path);"],
  },
  "no-raw-void": {
    flagged: [
      "void poll();",
      "const tick = () => void poll();",
      "function f() { return void poll(); }",
      "void (async () => {})();",
    ],
    allowed: [
      'runner.spawn("poll", () => poll());',
      "const nothing = void 0;",
      "type F = () => void;",
    ],
  },
};

describe("riker/no-raw-timer, no-raw-clock, no-raw-world, no-raw-void", () => {
  for (const [rule, { flagged, allowed }] of Object.entries(RAW)) {
    test(`${rule} flags a raw site in src`, () => {
      for (const [code, hits] of lint(flagged, rule, "", inSrc)) {
        expect({ code, hits }).toEqual({ code, hits: 1 });
      }
    });

    test(`${rule} leaves ports and look-alikes alone`, () => {
      for (const [code, hits] of lint(allowed, rule, "", inSrc)) {
        expect({ code, hits }).toEqual({ code, hits: 0 });
      }
    });
  }

  test("only src is held: a script, a test and core/runner.ts are not", () => {
    const places = [
      "packages/demo/script/x.ts",
      "packages/demo/src/x.test.ts",
      "packages/core/src/runner.ts",
    ];
    const hits = lint(
      places.map((_, i) => `setTimeout(() => {}, ${i});`),
      "no-raw-timer",
      "",
      (i) => places[i]!,
    );
    expect([...hits.values()]).toEqual([0, 0, 0]);
  });

  test("a one-door module may drop its own process's promises", () => {
    const hits = lint(
      ["void proc.stdin.flush();"],
      "no-raw-void",
      "",
      () => "packages/slack/src/claude-mcp.ts",
    );
    expect([...hits.values()]).toEqual([0]);
  });

  test("a one-door module may spawn", () => {
    const hits = lint(
      ['Bun.spawn(["tmux"]);'],
      "no-raw-world",
      "",
      () => "packages/core/src/mux.ts",
    );
    expect([...hits.values()]).toEqual([0]);
  });

  test("a file may keep its baseline's count, and one more names every site", () => {
    const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<
      string,
      Record<string, number>
    >;
    const [file, n] = Object.entries(baseline)
      .map(([f, rules]) => [f, rules["no-raw-timer"] ?? 0] as const)
      .find(([, count]) => count > 0)!;
    const timers = (count: number) =>
      Array.from({ length: count }, () => "setTimeout(() => {}, 1);").join(
        "\n",
      );
    const hits = lint(
      [timers(n), timers(n + 1)],
      "no-raw-timer",
      "",
      (i) => `${i}/${file}`,
    );
    expect([...hits.values()]).toEqual([0, n + 1]);
  });

  test("the baseline is today's count, so a file that lost a site lowers it", () => {
    const committed = JSON.parse(readFileSync(BASELINE, "utf8")) as unknown;
    expect(rawCounts()).toEqual(committed as ReturnType<typeof rawCounts>);
    // A folder left behind fails another run's leak check.
    const left = readdirSync(tmpdir()).filter((f) =>
      f.startsWith("riker-baseline-"),
    );
    expect(left).toEqual([]);
  });

  test("lint turns them on", () => {
    const rc = readFileSync(join(ROOT, ".oxlintrc.json"), "utf8");
    for (const rule of Object.keys(RAW)) {
      expect(rc).toContain(`"riker/${rule}": "error"`);
    }
  });
});

// The repo's own config on a scratch tree of packages: what `bun run lint`
// says of one file. Type-aware rules are off, since they need a tsconfig.
function lintRepo(file: string, code: string): string[] {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "riker-lint-")));
  const rc = readFileSync(join(ROOT, ".oxlintrc.json"), "utf8")
    .replace("./packages/cli/script/lint-rules.ts", PLUGIN)
    .replace('"typeAware": true', '"typeAware": false');
  writeFileSync(join(dir, ".oxlintrc.json"), rc);
  const own = file.split("/")[1]!;
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(
    join(dir, "packages", own, "package.json"),
    JSON.stringify({ dependencies: { "@riker/core": "workspace:*" } }),
  );
  writeFileSync(join(dir, file), `${code}\n`);
  const out = Bun.spawnSync([OXLINT, "--format", "unix", "packages"], {
    cwd: dir,
  });
  const lines = out.stdout
    .toString()
    .split("\n")
    .filter((l) => l.startsWith(`${file}:`) || l.startsWith(`${dir}/${file}:`));
  expect(out.exitCode).toBe(lines.length > 0 ? 1 : 0);
  return lines;
}

describe("riker/package-boundaries", () => {
  const refused: [why: string, file: string, code: string, says: string][] = [
    [
      "a plugin importing another",
      "packages/github/src/a.ts",
      'export { x } from "@riker/slack/x";',
      '@riker/github may not import "@riker/slack/x"',
    ],
    [
      "core importing a plugin, in a test too",
      "packages/core/test/a.ts",
      'import "@riker/triage";',
      '@riker/core may not import "@riker/triage"',
    ],
    [
      "a dynamic import",
      "packages/core/script/a.ts",
      'await import("@riker/tui/index");',
      '@riker/core may not import "@riker/tui/index"',
    ],
    [
      "an import type",
      "packages/core/src/a.ts",
      'export type X = import("@riker/tui/x").X;',
      '@riker/core may not import "@riker/tui/x"',
    ],
    [
      "export * from a package above",
      "packages/core/src/a.ts",
      'export * from "@riker/cli/x";',
      '@riker/core may not import "@riker/cli/x"',
    ],
    [
      "a path into a sibling package, though ALLOWED has it",
      "packages/tui/src/deep/a.tsx",
      'import "../../../core/src/x";',
      '"../../../core/src/x" reaches into packages/core by path',
    ],
    [
      "a path through packages/",
      "packages/tui/src/a.ts",
      'import "../../../packages/core/src/x";',
      '"../../../packages/core/src/x" reaches into packages/core by path',
    ],
    [
      "a package its package.json leaves out",
      "packages/tui/src/a.ts",
      'import "@riker/github";',
      '"@riker/github" is not in packages/tui/package.json',
    ],
    [
      "a package with no line in ALLOWED",
      "packages/fresh/src/a.ts",
      "export const x = 1;",
      "@riker/fresh has no line in ALLOWED",
    ],
    [
      "a plugin importing core's logger",
      "packages/slack/src/a.ts",
      'import { logger } from "@riker/core/log";\nlogger("x");',
      "'logger' import from '@riker/core/log' is restricted",
    ],
  ];
  for (const [why, file, code, says] of refused) {
    test(`lint refuses ${why}, naming the file and the import`, () => {
      const lines = lintRepo(file, code);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(says);
    });
  }

  const fine: [why: string, file: string, code: string][] = [
    ["a package below", "packages/tui/src/a.ts", 'import "@riker/core/x";'],
    ["itself by name", "packages/core/test/a.ts", 'import "@riker/core/x";'],
    ["its own files", "packages/core/test/deep/a.ts", 'import "../../src/x";'],
    [
      "the root package.json",
      "packages/core/src/a.ts",
      'import "../../../package.json";',
    ],
    [
      "a test's import that package.json leaves out",
      "packages/tui/test/a.ts",
      'import "@riker/github";',
    ],
    [
      "a plugin's import of the rest of core/log",
      "packages/slack/src/a.ts",
      'import { errorMessage, type Logger } from "@riker/core/log";\nexport const f = (l: Logger) => errorMessage(l);',
    ],
  ];
  for (const [why, file, code] of fine) {
    test(`lint allows ${why}`, () => {
      expect(lintRepo(file, code)).toEqual([]);
    });
  }
});
