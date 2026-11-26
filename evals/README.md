# Guide evals

The guided review (`@riker/code-review-plannotator`) run on the same changes at
several models and batch budgets, so its reviews can be compared. The code is
`packages/code-review-plannotator/src/eval/`; everything it writes is here and
committed.

## The corpus

`corpus/<id>/` is one case: a PR merged on main, replayed at its merge
(`case.json`: `merge`, `base` = its first parent), with one bug a model planted
in the source file the PR changes most (`plant.patch`, over the merge;
`case.json` `bug`: file, line in the planted file, the line, what is wrong). A
case is frozen: every run faces the same bug. Make more with

```
bun run eval:review corpus [--count 8 | --prs 40,47] [--plant-model haiku]
```

It picks PRs spread over size (5k to 250k diff chars) that have a source file
to plant in; a plant whose bug is not on a line it added, or whose file does
not parse, is tried again.

## A run

```
bun run eval:review run --name <name> [--models sonnet,opus] \
  [--batch-chars 25000,50000,100000] [--max-usd 10] [--jobs 2] [--dry-run]
```

Every case × model × budget is a cell. The run plans them first: a budget that
cuts a case into the same batches as a smaller one is the same cell (`=` in the
report), not run twice. It prints each cell's rough cost (scaled by what earlier
runs here actually cost); `--dry-run` stops there. Cells run case by case, each a
fresh read-only `claude -p` in a detached worktree of the case, and none starts
once its estimate would take the spend past `--max-usd`. Run again with the same
`--name` and a higher cap to go on: what ran is kept, what was skipped or failed
runs.

`runs/<name>/`:

- `matrix.json`: the plan, each cell's status and cost, the run's spend.
- `<case>/<model>-<budget>/`: `guide.json` (the Plannotator snapshot: open it
  with `plannotator guide import --snapshot`), `guide-findings.json` (the notes
  pinned to a hunk), `guide-answered.json` (every note as the calls wrote it),
  `usage.json` (each call's cost, tokens, time, the resolved model id) and
  `score.json`.
- `<case>/groups.json`: every finding of the case's cells, grouped into issues.
- `report.md`, `report.json`: rebuilt from the files by
  `bun run eval:review report runs/<name>`.

## Reading the report

- **found**: a note names the planted bug, by the judge (haiku, `--judge-model`)
  reading every note on the bug's file, pinned or not. With `--no-judge`, a note
  within 3 lines of the bug.
- **pinned**: a note that names it is pinned within 3 lines of it: what the
  owner sees on the line.
- **near**: some note is within 3 lines, whatever it says.
- **unpinned**: notes the calls wrote that fitting dropped (no hunk under them).
- **issues / unique**: the cell's findings grouped with the other cells' of the
  case (by the judge); unique is what no other cell raised. The PR's own real
  bugs count here too, so a cell with many unique issues is either thorough or
  noisy: read its `guide-findings.json`.

The budget that wins goes in config as `actions.guide.batchChars`.
