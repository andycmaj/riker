# Review evals plan

The spec for the REVIEW-EVALS project: measure Riker's code review with evals,
so a change to its model, prompt, context, tools or pipeline is decided by a
score rather than a guess.

## The two review paths

Evals follow the review pipelines Riker actually runs.

- **The headless guide** (`@riker/code-review-plannotator`, the `guide` task
  action): the guided review offered when a review task arrives. It plans the
  patch into batches, asks `claude -p` once per batch and saves a guide with
  its findings into Plannotator.
- **The code-review agent**: starting a review task runs interactive claude
  following the `riker:code-review` skill
  (`packages/core/plugin/skills/code-review/SKILL.md`). It writes its own guide
  (`plannotator guide import --pr`) and posts its findings through
  Plannotator's live annotation API.

The harness (`packages/code-review-plannotator/src/eval/`, `evals/README.md`)
covers only the guide so far.

## Steps, in order

1. **Precision.** The judge rates every finding against the code it was
   written on: a real bug, a risk, a nit, or wrong. The report shows precision
   ((bug + risk) / rated) and nit rate per cell and per model and budget.
   Rescore the saved runs (`eval rescore`, cents, no review run again) and say
   whether opus's extra findings are worth reading.
2. **Escaped-bug corpus.** A path-agnostic corpus mined from history: fix
   commits that change lines an earlier PR added. Replay that PR at its merge;
   the later fix is the answer key. Scoring reads findings as file, lines and
   text only, so it does not depend on the guide's output format.
3. **The code-review agent path.** A headless variant of the agent's review
   that scores the guide it saves and the comments it posts, on the same cases
   as the guide, so the two paths compare on one table.
4. **Regression check and noise floor.** A fixed cheap slice (sonnet at 100k,
   4 cases, about 1 USD) run when a trigger file changes, plus 3x repeats of it
   to set the noise floor a difference must clear. Triggers: the guide's files
   (`skill/SKILL.md`, `run.ts`, `batches.ts`, `guide.ts`), the code-review
   `SKILL.md`, `core/agents.ts` and `core/guide-turn.ts`.
5. **A bigger codebase.** Evals on a larger, realistic codebase, run outside
   this repo.

## Constraints for every step

- Each run stays under `--max-usd 10` unless the owner raises it.
- The planter and the judge run with no tools: everything they read is in
  their prompt.
- Nothing committed holds a local path or a credential: a home directory is
  written `~`, a temporary one `<tmp>`.

## Known limits

- One sample per cell, and the judge flips about one verdict in 40: a
  one-bug difference between cells is noise until step 4 measures it.
- The planter favours inverted comparisons; step 2 brings bugs people
  actually wrote.
- The eval gives the guide no PR description, threads or issues, and the
  incremental path (a review asked again) is not evaluated.
