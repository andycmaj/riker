# Guide evals

The guided review (`@riker/code-review-plannotator`) run on the same changes at
several models and batch budgets, so its reviews can be compared. The code is
`packages/code-review-plannotator/src/eval/`; everything it writes is here and
committed.

## The corpus

`corpus/<set>/<id>/` is one case: a PR merged on main, replayed at its merge
(`case.json`: `merge`, `base` = its first parent), with bugs a model planted in
files the PR changes (`plant.patch`, over the merge; `case.json` `bugs`: file,
line in the planted file, the line, what is wrong). A case is frozen: every run
faces the same bugs. A set holds one way of planting:

- `plant-edited` (the default): up to 3 bugs per case, each one of the PR's own
  added lines rewritten wrong (`was` is the line as the PR wrote it), in
  different files, every line kept where it was. Nothing in the diff stands out
  as new, and recall over several bugs is a fraction. Sonnet plants them.
- `plant-added`: one bug in a small new change haiku writes beside the PR's.
  Too easy: every model and budget found every one (runs/2026-11-26-baseline).

```
bun run eval:review corpus [--style edited|added] [--bugs 3] \
  [--count 8 | --prs 40,47] [--plant-model sonnet] [--corpus <set>]
```

It picks PRs spread over size (5k to 250k diff chars) that have a source file
to plant in. A plant is tried again when its line is not one the PR (edited) or
the plant (added) added, its old text does not match, or its file does not
parse. A small PR may have fewer files to plant in than bugs asked for.

## A run

```
bun run eval:review run --name <name> [--corpus plant-edited] \
  [--models sonnet,opus] [--batch-chars 25000,50000,100000] \
  [--max-usd 10] [--jobs 2] [--dry-run]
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

- `matrix.json`: the plan and its corpus set, each cell's status and cost, the
  run's spend.
- `<case>/<model>-<budget>/`: `guide.json` (the Plannotator snapshot: open it
  with `plannotator guide import --snapshot`), `guide-findings.json` (the notes
  pinned to a hunk), `guide-answered.json` (every note as the calls wrote it),
  `usage.json` (each call's cost, tokens, time, the resolved model id) and
  `score.json` (per bug).
- `<case>/groups.json`: every finding of the case's cells, grouped into issues.
- `report.md`, `report.json`: rebuilt from the files by
  `bun run eval:review report runs/<name>`.

`bun run eval:review rescore runs/<name>` judges every cell that ran again from
its files, with no review run again (cents, on haiku): for when the scoring
changes.

## Reading the report

- **bugs found**: planted bugs a note names, by the judge (haiku,
  `--judge-model`) reading every note the cell wrote, on any file, pinned or
  not: a reviewer may name a bug on the file that shows it (a binding, a
  caller). With `--no-judge`, a note within 3 lines of the bug. Haiku can go
  either way on a note that gives a bug's effect but the wrong cause (about one
  verdict in 40 changed between two judgings), so read a one-bug difference
  between cells as noise.
- **pinned**: a note that names it is pinned within 3 lines of it: what the
  owner sees on the line.
- **near**: some note is within 3 lines, whatever it says.
- **unpinned**: notes the calls wrote that fitting dropped (no hunk under them).
- **issues / unique**: the cell's findings grouped with the other cells' of the
  case (by the judge); unique is what no other cell raised. The PR's own real
  bugs count here too, so a cell with many unique issues is either thorough or
  noisy: read its `guide-findings.json`.
- Under each case with several bugs, a table of which cell found which.

What the runs chose: the guide runs on sonnet at 100k (its defaults). Opus found
every bug sonnet missed (21/21 against 17/21 in runs/2026-11-26-edited) at
about twice the cost per bug found; a deployment that wants that sets
`actions.guide.model` to `opus`. No budget found more bugs than 100k;
`actions.guide.batchChars` changes it.
