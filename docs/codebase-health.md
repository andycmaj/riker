# Codebase health

[fallow](https://fallow.tools/docs/) reads the code without running it. It
finds dead code, code that is copied in more than one place, and functions
that are hard to follow. The repo pins it as a dev dependency, and its
configuration is `.fallowrc.json` at the repo root. A full run of the repo
takes about two seconds.

## The scripts

| Script | What it does |
|---|---|
| `bun run deadcode` | The gate. It fails only on dead code that is not in the baseline. `bun run check` runs it. |
| `bun run health` | The full report: dead code, copied code and complexity, with every finding. It never gates anything. |
| `bun run deadcode:baseline` | Saves today's dead code findings as the baseline. |

If `bun run health` finds something, it exits with code 1. For fallow,
code 1 means findings, not a broken run. Code 2 means a broken run.

## What the gate checks

The gate is `fallow dead-code`. It reports these problems:

- A file that no entry point reaches.
- An export or an exported type that no other file imports.
- A package that the code imports but its `package.json` does not list.
- A package that `package.json` lists but no code imports.
- A circular import between files in one package.

An entry point is a file that starts a run, such as a test, a script or a
package's main file. Each package exports `"./*"`, so every file in `src/`
is an entry point. The configuration still asks every export for an
importer (`includeEntryExports`), because nothing outside this repo imports
the packages.

## The baseline

The baseline is `packages/cli/script/fallow-baseline.json`. It lists the
findings from the first run of the gate. The gate does not fail on them.
A finding is named by its file and its symbol, not by its line, so an
edit above it does not make it new.

The baseline works like the lint ratchet (`raw-baseline.json`):

- If the gate names a new finding, delete the dead code.
- If you delete a finding from the baseline list, run
  `bun run deadcode:baseline` and commit the smaller file.
- Never re-save the baseline to get past a new finding.

## A false positive

A false positive is a finding about code that something does use. If you
find one, change `.fallowrc.json` and write the reason beside the setting.
To hide one line only, put a comment above it:

```ts
// fallow-ignore-next-line unused-export
```

The configuration already turns off two rules:

- `unused-class-members`: the TUI calls `Desk` and `Engine` methods through
  its Solid context. fallow cannot follow that without type data.
- `package-cycle`: the lint rule `riker/package-boundaries` holds the
  direction between packages. Every cycle that fallow found ran through a
  script in `packages/*/script/`.

## Why only dead code gates the check

The dead code gate takes less than a second. With the two rules above
turned off, the first run found no false positives. A new finding is
almost always code to delete.

Complexity and copied code stay in `bun run health`. The first run found
200 functions over the complexity limits, and a limit is a matter of
judgment. Read the report from time to time and pick what to refactor.
