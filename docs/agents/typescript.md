# TypeScript

Lint, the ratchet on raw timers, clocks and spawns, and the type rules.

- `bun run lint` is oxlint then `oxfmt --check`; show it passing beside
  `bun run typecheck` (`bun run check` runs both, then dead code and the
  tests). oxlint (`.oxlintrc.json`) runs its correctness
  rules (no unused imports or variables, among them; `no-control-regex` is
  off, since terminal code matches escapes), wants every `if`, `else`,
  `for` and `while` body braced, nested ones too, and runs type-aware rules
  on the real compiler: no floating or misused promises, no `await` on a
  non-promise, no switch that misses a case of its union without a
  `default`. oxfmt (`.oxfmtrc.json`) is prettier's style at 80 columns and
  leaves Markdown and template literal contents alone. `bun run format`
  fixes the braces and the formatting; the rest is by hand.
- `packages/*/src` reaches time and the world through ports, so a test
  can hold them. `riker/no-raw-timer` refuses `setTimeout`,
  `setInterval`, `setImmediate` and `Bun.sleep` (use the engine's
  `Runner`, [effect.md](effect.md)). `riker/no-raw-clock` refuses `Date.now()`, `new
  Date()` and `performance.now()` (take `at` from the caller, or
  `runner.now()`). `riker/no-raw-world` refuses `Bun.spawn`, `fetch` and
  `child_process` outside the one-door modules (`DOORS` in
  `packages/cli/script/lint-rules.ts`: mux, brain, embed, the gh client,
  the Slack transports, the PTY).
- **These three rules are a ratchet.** The 236 sites from before them
  stay, but none is added. `packages/cli/script/raw-baseline.json` holds
  each file's count per rule. A file may keep its count, and one more
  site fails lint, naming every site in the file, since the rule cannot
  tell which one is new.
  - If lint names one, move your new site onto the port: the runner, an
    `at` parameter, or a door's function. If the file really is a door,
    add it to `DOORS`.
  - Never raise a count to get past lint, and never hand-edit the file.
  - If you move a site onto a port, run `bun run lint:baseline` and
    commit the lower count in the same branch.
    `packages/cli/test/lint-rules.test.ts` fails until the file matches
    today's count, so a count only goes down.
  - A file you are already changing for other work is a good place to
    move one more site.
- `riker/package-boundaries` (`packages/cli/script/lint-rules.ts`) holds
  the one-way packages ([packages.md](packages.md)) in `src`, `test` and
  `script`. It refuses an import that `ALLOWED` in that file does not give
  the package, an import by relative path into another package, and an
  import in `src` of a package that `package.json` leaves out. To let a
  package import another, change `ALLOWED`, the only list of who may import
  whom.
- `no-restricted-imports` (`.oxlintrc.json`) refuses core's `logger` in a
  plugin's `src`: a plugin takes it from its layer
  ([effect.md](effect.md)).
- `bun run deadcode` (fallow, `.fallowrc.json`) fails on an unused file,
  export, type or dependency, or an import cycle, that is not in
  `packages/cli/script/fallow-baseline.json`. Delete what nothing uses;
  a false positive gets a setting with its reason in `.fallowrc.json`.
  Never re-save the baseline to get past one. When you delete a finding
  the baseline lists, run `bun run deadcode:baseline` and commit the
  shorter file. `bun run health` is the full report (copies and
  complexity too), never a gate.
  [codebase-health.md](../codebase-health.md) says more.
- Never use `any`. Node/Bun types only.
- Comments follow [comments.md](comments.md). No JSDoc.
- Enums as `const X = {...} as const`, never TS `enum`.
