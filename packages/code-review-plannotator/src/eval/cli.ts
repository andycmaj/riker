// code-review-plannotator eval: make the corpus, run the matrix (cases x
// models x batch budgets), and report it. Everything lands under --evals
// (the repo's evals/ by default), to be committed and read there.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { claudeAsk } from "../ask";
import { BATCH_CHARS } from "../batches";
import {
  BUGS_PER_CASE,
  caseId,
  DEFAULT_SET,
  EDIT_SCHEMA,
  listCases,
  listMerges,
  pickMerges,
  PLANT_SCHEMA,
  PLANT_SYSTEM,
  plantCase,
  PlantStyle,
  plantTarget,
  readCase,
  writeCase,
} from "./corpus";
import {
  CellStatus,
  planMatrix,
  readMatrix,
  RATE_MODEL,
  rejudgeMatrix,
  runDir,
  runMatrix,
  saveMatrix,
  type Matrix,
} from "./matrix";
import { writeReport } from "./report";

const USAGE = `usage: code-review-plannotator eval <corpus|run|report> [options]

  corpus                plant bugs in each picked PR and freeze it as a case
    --style <s>         edited: up to --bugs of the PR's own lines rewritten
                        wrong, one per file (default); added: one bug in a
                        new change beside the PR's
    --bugs <n>          bugs per edited case (default: ${BUGS_PER_CASE})
    --prs <n,n,...>     these PR numbers (default: --count spread over size)
    --count <n>         how many PRs to pick (default: 8)
    --ref <ref>         whose first-parent merges to read (default: origin/main)
    --plant-model <m>   the model that plants (default: sonnet; haiku for added)
    --force             plant again over a case that exists

  run                   every case x model x batch budget, then judge and report
    --name <name>       the run's directory under runs/; an existing one goes on
                        where it stopped (default: today's date and time)
    --cases <id,...>    these cases (default: every case in the set)
    --models <m,...>    (default: sonnet,opus)
    --batch-chars <n,...>  (default: 25000,50000,${BATCH_CHARS})
    --max-usd <n>       start no cell past this spend (default: 10)
    --jobs <n>          cells at a time within a case (default: 2)
    --judge-model <m>   the judge (default: haiku)
    --rate-model <m>    rates each finding against the code: bug, risk,
                        nit or wrong (default: ${RATE_MODEL})
    --no-rate           rate no finding
    --no-judge          score by the line window only, rate nothing
    --dry-run           plan and estimate; spend nothing

  rescore <run-dir>     judge every cell that ran again from its files (no review
                        runs again), then report: after the scoring changed
    --judge-model <m>   (default: the run's judge)
    --rate-model <m>    (default: the run's rater, else ${RATE_MODEL})
    --no-rate           rate no finding
    --max-usd <n>       start no case past this pass's spend (default: 10)

  report <run-dir>      rebuild report.md and report.json from a run's files

  --repo <dir>          the git repo the cases come from (default: .)
  --evals <dir>         where corpus/ and runs/ live (default: <repo>/evals)
  --corpus <set>        the case set under corpus/ (default: plant-edited;
                        corpus --style added: plant-added)
  --claude <bin>        the claude binary (default: claude on PATH)
`;

const list = (v: string | undefined, fallback: string[]) =>
  v
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : fallback;

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function planLines(m: Matrix): string[] {
  const est = m.cells.reduce(
    (n, c) => n + (c.status === CellStatus.same ? 0 : c.estimateUsd),
    0,
  );
  return [
    ...m.cells.map(
      (c) =>
        `${c.case.padEnd(8)} ${c.key.padEnd(14)} ${String(c.batches).padStart(2)} batch ${String(Math.round(c.chars / 1000)).padStart(4)}k chars  ${
          c.sameAs ? `= ${c.sameAs}` : `~$${c.estimateUsd.toFixed(2)}`
        }`,
    ),
    `${m.cells.filter((c) => !c.sameAs).length} cells to run (${m.cells.filter((c) => c.sameAs).length} the same as another), rough estimate $${est.toFixed(2)}, cap $${m.maxUsd}`,
  ];
}

export async function evalMain(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      evals: { type: "string" },
      claude: { type: "string" },
      prs: { type: "string" },
      count: { type: "string" },
      ref: { type: "string" },
      "plant-model": { type: "string" },
      force: { type: "boolean" },
      style: { type: "string" },
      bugs: { type: "string" },
      corpus: { type: "string" },
      name: { type: "string" },
      cases: { type: "string" },
      models: { type: "string" },
      "batch-chars": { type: "string" },
      "max-usd": { type: "string" },
      jobs: { type: "string" },
      "judge-model": { type: "string" },
      "no-judge": { type: "boolean" },
      "rate-model": { type: "string" },
      "no-rate": { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const say = (line: string) => process.stderr.write(`${line}\n`);
  const [command, arg] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return values.help ? 0 : 1;
  }
  const repo = resolve(values.repo ?? ".");
  const evals = resolve(values.evals ?? join(repo, "evals"));

  if (command === "corpus") {
    const style = values.style ?? PlantStyle.edited;
    if (style !== PlantStyle.edited && style !== PlantStyle.added) {
      say("--style wants edited or added");
      return 1;
    }
    const set = values.corpus ?? DEFAULT_SET[style];
    // Subtle edits need a stronger planter than a whole new helper does.
    const model =
      values["plant-model"] ??
      (style === PlantStyle.edited ? "sonnet" : "haiku");
    const bugs = Number(values.bugs ?? BUGS_PER_CASE);
    const merges = listMerges(repo, values.ref ?? "origin/main");
    const wanted = values.prs ? list(values.prs, []).map(Number) : null;
    const picked = wanted
      ? merges.filter((m) => m.pr !== null && wanted.includes(m.pr))
      : pickMerges(
          merges.filter((m) => plantTarget(repo, m, style) !== null),
          Number(values.count ?? 8),
        );
    if (wanted && picked.length !== wanted.length) {
      say(
        `not merged on ${values.ref ?? "origin/main"}: ${wanted.filter((n) => !picked.some((m) => m.pr === n)).join(", ")}`,
      );
    }
    const planter = claudeAsk({
      cwd: repo,
      model,
      claude: values.claude,
      system: PLANT_SYSTEM,
      allow: [],
      schema: style === PlantStyle.edited ? EDIT_SCHEMA : PLANT_SCHEMA,
    });
    let failed = 0;
    for (const merge of picked) {
      const id = caseId(merge);
      if (!values.force && readCase(evals, set, id)) {
        say(`${id}: kept (--force plants again)`);
        continue;
      }
      say(
        `${id}: planting (${Math.round(merge.chars / 1000)}k chars, ${merge.files} files)...`,
      );
      const made = await plantCase({
        repo,
        merge,
        ask: (prompt, label) => planter.json(prompt, label),
        model,
        style,
        bugs,
        log: say,
      });
      if ("error" in made) {
        failed++;
        say(`${id}: ${made.error}`);
        continue;
      }
      writeCase(evals, set, made.case, made.patch);
      for (const b of made.case.bugs) {
        say(`${id}: ${b.file}:${b.line}: ${b.what}`);
      }
    }
    say(
      `planting cost $${planter.total().costUsd.toFixed(4)}; ${listCases(evals, set).length} cases in ${join(evals, "corpus", set)}`,
    );
    return failed ? 1 : 0;
  }

  if (command === "run") {
    const name = values.name ?? stamp();
    const maxUsd = Number(values["max-usd"] ?? 10);
    if (!(maxUsd > 0)) {
      say("--max-usd wants a positive number");
      return 1;
    }
    const budgets = list(values["batch-chars"], [
      "25000",
      "50000",
      String(BATCH_CHARS),
    ]).map(Number);
    if (budgets.some((b) => !(b > 0))) {
      say("--batch-chars wants positive numbers");
      return 1;
    }
    const existing = existsSync(join(runDir(evals, name), "matrix.json"));
    let m: Matrix;
    if (existing) {
      m = readMatrix(runDir(evals, name));
      m.maxUsd = maxUsd;
      say(
        `${name}: going on where it stopped ($${m.spentUsd.toFixed(3)} spent)`,
      );
    } else {
      const corpus = values.corpus ?? DEFAULT_SET.edited;
      const cases = list(
        values.cases,
        listCases(evals, corpus).map((c) => c.id),
      );
      if (!cases.length) {
        say(
          `no cases in ${join(evals, "corpus", corpus)}: run \`eval corpus\` first`,
        );
        return 1;
      }
      m = planMatrix({
        repo,
        evals,
        name,
        cases,
        models: list(values.models, ["sonnet", "opus"]),
        batchChars: budgets,
        maxUsd,
        judgeModel: values["no-judge"]
          ? null
          : (values["judge-model"] ?? "haiku"),
        rateModel:
          values["no-judge"] || values["no-rate"]
            ? null
            : (values["rate-model"] ?? RATE_MODEL),
        corpus,
      });
    }
    for (const line of planLines(m)) {
      say(line);
    }
    if (values["dry-run"]) {
      return 0;
    }
    await runMatrix(
      {
        repo,
        evals,
        name,
        cases: m.cases,
        models: m.models,
        batchChars: m.batchChars,
        maxUsd,
        judgeModel: m.judgeModel,
        rateModel: m.rateModel ?? null,
        corpus: m.corpus,
        jobs: Number(values.jobs ?? 2),
        claude: values.claude,
        log: say,
      },
      m,
    );
    saveMatrix(evals, m);
    process.stdout.write(writeReport(evals, runDir(evals, name)));
    say(`spent $${m.spentUsd.toFixed(3)}; files in ${runDir(evals, name)}`);
    return 0;
  }

  if (command === "rescore") {
    const dir = resolve(arg ?? "");
    if (!arg || !existsSync(join(dir, "matrix.json"))) {
      say("rescore wants a run's directory (evals/runs/<name>)");
      return 1;
    }
    const at = values.evals ? evals : resolve(dir, "../..");
    const rescoreUsd = Number(values["max-usd"] ?? 10);
    if (!(rescoreUsd > 0)) {
      say("--max-usd wants a positive number");
      return 1;
    }
    const m = readMatrix(dir);
    const before = m.judgeUsd;
    await rejudgeMatrix(
      {
        repo,
        evals: at,
        judgeModel: values["no-judge"]
          ? null
          : (values["judge-model"] ?? m.judgeModel ?? "haiku"),
        rateModel:
          values["no-judge"] || values["no-rate"]
            ? null
            : (values["rate-model"] ?? m.rateModel ?? RATE_MODEL),
        maxUsd: rescoreUsd,
        claude: values.claude,
        log: say,
      },
      m,
    );
    process.stdout.write(writeReport(at, dir));
    say(
      `judging again cost $${(m.judgeUsd - before).toFixed(4)} ($${m.judgeUsd.toFixed(4)} in all for this run)`,
    );
    return 0;
  }

  if (command === "report") {
    const dir = resolve(arg ?? "");
    if (!arg || !existsSync(join(dir, "matrix.json"))) {
      say("report wants a run's directory (evals/runs/<name>)");
      return 1;
    }
    // A run's directory is <evals>/runs/<name>.
    process.stdout.write(
      writeReport(values.evals ? evals : resolve(dir, "../.."), dir),
    );
    return 0;
  }

  process.stdout.write(USAGE);
  return 1;
}
