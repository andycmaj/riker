# Public docs

The two pages published to GitHub Pages, and when a change must update them.

- **`docs/architecture.html` is the public architecture walkthrough**
  (standalone HTML, hosted as is). A change to what it shows (a package or
  `RikerPlugin` field, a triage rule, a lifecycle transition, a move verb,
  a task action, a table, a one-door file, a source file) updates the page
  in the same branch, and its footer's commit stamp: replace the commit,
  never add what changed (that is the commit message; a test holds the
  stamp to one sentence). Done when headless
  Chrome's `--dump-dom` shows every section filled and no console errors.
- **`docs/keyboard.html` is the keyboard reference** (standalone, beside
  it): what the footer lists in each place and every binding by scope, as
  JSON that `packages/tui/src/keys-doc.ts` makes from the keymap through
  `helpBindings`. A key change runs `bun run docs:keys`;
  `packages/tui/test/keys-doc.test.ts` fails until it does. A new place to
  stand (a pane, a Board tab) is one entry in its `PLACES`.
- **Both pages are published to GitHub Pages**
  (https://andycmaj.github.io/riker/) by `.github/workflows/pages.yml` on
  every push to main. `bun run docs:site` (`packages/tui/src/site.ts`)
  builds `_site/`: the two pages with a shared nav, the keyboard data
  rebuilt from the keymap, and an index. Nothing else under `docs/` is
  published; a new public page is one entry in `SITE_PAGES`.
  `packages/tui/test/site.test.ts` fails on anything that reads like a
  token, a home path, an email or a Slack id.
