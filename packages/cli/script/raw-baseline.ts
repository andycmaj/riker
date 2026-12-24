// raw-baseline.json: how many raw timers, clock reads, world calls and
// dropped promises each src file has (riker/no-raw-*, lint-rules.ts),
// counted by real oxlint with the baseline off. `bun run lint:baseline` writes it after a file loses
// some; lint fails a file that gains one, so the counts only go down.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const PLUGIN = join(import.meta.dir, "lint-rules.ts");
const OXLINT = join(ROOT, "node_modules/.bin/oxlint");
export const BASELINE = join(import.meta.dir, "raw-baseline.json");
export const RAW_RULES = [
  "no-raw-timer",
  "no-raw-clock",
  "no-raw-world",
  "no-raw-void",
];

export type Counts = Record<string, Record<string, number>>;

export function rawCounts(): Counts {
  const dir = mkdtempSync(join(tmpdir(), "riker-baseline-"));
  try {
    return countIn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function countIn(dir: string): Counts {
  const config = join(dir, "oxlintrc.json");
  writeFileSync(
    config,
    JSON.stringify({
      jsPlugins: [PLUGIN],
      rules: Object.fromEntries(RAW_RULES.map((r) => [`riker/${r}`, "error"])),
    }),
  );
  const out = Bun.spawnSync(
    [OXLINT, "-c", config, "--format", "unix", "packages"],
    { cwd: ROOT, env: { ...process.env, RIKER_LINT_NO_BASELINE: "1" } },
  ).stdout.toString();
  const counts: Counts = {};
  for (const line of out.split("\n")) {
    const m = /^(.+?):\d+:\d+: .*riker\((no-raw-[a-z]+)\)/.exec(line);
    if (!m) {
      continue;
    }
    const file = relative(ROOT, join(ROOT, m[1]!));
    const rule = m[2]!;
    counts[file] ??= {};
    counts[file][rule] = (counts[file][rule] ?? 0) + 1;
  }
  return sorted(counts);
}

function sorted(counts: Counts): Counts {
  return Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((file) => [
        file,
        Object.fromEntries(
          Object.keys(counts[file]!)
            .sort()
            .map((rule) => [rule, counts[file]![rule]!]),
        ),
      ]),
  );
}

if (import.meta.main) {
  const counts = rawCounts();
  writeFileSync(BASELINE, `${JSON.stringify(counts, null, 2)}\n`);
  const total = Object.values(counts)
    .flatMap((r) => Object.values(r))
    .reduce((a, b) => a + b, 0);
  console.log(
    `raw-baseline.json: ${total} sites in ${Object.keys(counts).length} files`,
  );
}
