# The TUI

Rail rows, Board tabs, the keymap and the embedded terminal. `core/x.ts` means
`packages/core/src/x.ts`. The app shell is
[`@andycmaj/opentui-app`](https://github.com/andycmaj/opentui-app) (boot, focus,
keymap, theme, toast, modals, palette, help). The embedded terminal is copied
from `kube-tui/src/terminal`.

- **The rail has a cursor and a selection** (`cursorKey` and `selectedKey`
  in `context/riker.tsx`). The selected row shows on the Canvas
  (`components/canvas.tsx`, focus pane `canvas`), Chat's main pane. Say "the
  Canvas" and "selected", never "the table", "content" or "on the table".
  Task actions (`components/task-actions.ts`, the key handlers on a row) act
  on the cursor row from the rail and on the selected row from the Canvas,
  and `select()` moves both. A Win or Due task has a second row under
  its heading (`t<id>@wins`, `copy: true`), and a task's PR child rows
  are copies too (`t<id>/<PR key>`, `pr` set): `selectedKey` is always the
  task's `t<id>`, the cursor a row key, so find rows with `rowFor` and
  compare with `baseKey`, and leave copies out of anything that counts or
  lists tasks (rail-status-design.md, Listed twice).
- **What a rail row says is `docs/rail-status-design.md`**: four axes,
  the task's lifecycle (`status` plus a phase derived from `merged_at`,
  `pr_status` and `task_blockers`: `phaseOf`), the agent's state, rail
  grouping (`laneOf` in `core/lanes.ts`, whose order is the rule) and tags
  (priority, Wins). A new lane gets a filter pill in
  `RAIL_FILTERS` or a place in `UNFILTERED_LANES`; `packages/core/test/rail.test.ts`
  fails otherwise.
- **Wins history is `task_events`** (triggers in `core/db.ts`, read by
  `core/wins-board.ts`): what happened to a task, kept after its columns
  move on; `blocked` and `unblocked` come from `task_blockers`. The Board's tab 1 (`components/wins-tab.tsx`) shows a day's
  Wins and what else got done (docs/rail-status-design.md, Wins).
- **Docs is the Board's tab 6** (`core/documents.ts`,
  `components/docs-tab.tsx`): every link and doc Riker holds (task links,
  project docs and journals, each task's thread and PR, files agents made,
  URLs in notes and messages filed on tasks, the brain docs), one row per
  address with all its owners, read from what is stored and never fetched.
  A link is an http(s) URL or a file on disk (`core/links.ts`): a web
  address opens through the system opener; a file a browser shows
  (`opensInBrowser`: pages, most images, PDFs, web video) asks whether
  terminal-browser (`use-browser.tsx`) or the opener takes it, and goes
  to the opener when terminal-browser is not on PATH or the terminal does
  not answer the kitty graphics probe (`terminal/graphics.ts`, wrapped for
  tmux, since opentui says no there); another image or
  recording (`opensInViewer`, a fixed list) opens through the opener, any
  other file in $EDITOR, nothing else opens. The Inbox, Wins and Docs tabs share one list
  (`components/expand-list.tsx`); a new list view uses it.
- `packages/tui/src/keymap.ts` is the single binding table
  (docs/keyboard-leader-design.md). Every command has one key, the same
  wherever it applies: single keys are movement and a list's own moves
  (`j/k`, `G`, `h/l`, `n/N`, `[`/`]`, Enter, space, Esc, `/`, `:`, `?`);
  every other command is a sequence under a labeled group (`KEY_GROUPS`:
  `g,r` go to the rail, `t,d` done, `x,i` ignore) or a chord. No key is
  bound to two commands in a pane, so a move that differs by row gets its
  own sequence and `relevant` only hides it where it does nothing;
  `packages/tui/test/keymap.test.ts` checks both, and that no group starts
  with a movement key (`l` moves only on the Board, so it is the links
  group on the rail and the Canvas: `l,1`..`l,0`, `link-keys.ts`, each
  named in which-key by its binding's `label`). A key that does one thing
  per Board tab (Enter, `/`, `h/l`, `g,t`) is one command whose handler asks the tab (`first` in
  `board-mode.tsx`). Each mode (Chat, Board) has its own `FocusProvider`.
  `TerminalsProvider` sits above both, so PTYs survive the switch. A view's
  own `KeyHints` read the key from the live table (`useKeyFor`), so an
  override shows there too.
- The chord engine is opentui-app's (`@opentui/keymap` underneath): keys
  spelled `ctrl+\`, `F` (shift+f), `g,r`; `KeymapProvider` takes the groups
  and timing (`keys.escapeMs`, `whichKeyMs`, `sequenceMs`); `<WhichKey>`
  lists a pending sequence's next keys, from `left` at the Canvas's bottom
  left; `applyKeyOverrides` lays config's `keys.bind` (command id to key,
  `null` unbinds) over the table, and
  `KeyNotices` in `app.tsx` toasts what it refused. An older config's
  `keys.goTo/back/forward/railChord` are read as `keys.bind`
  (`legacyBinds`).
- The footer and the `?` help (`components/focus-help.tsx`) show the same
  thing: the bindings reachable from the focused pane, through
  `helpBindings` in `keymap.ts` (relevant to `HelpCtx` first, then the first
  binding per key; only the `terminal` scope while one is attached). The
  footer folds each group into its prefix (`g go to`), or names the one
  move a group has for the row; a sequence typed so far leads it (`g…`).
  `?` lists each group's keys, then each scope's. A binding that applies
  only sometimes says so with `relevant`, or both will list it where it
  does nothing. The Board's tab is `HelpCtx.board`.
  The `:` palette lists the same set (`packages/tui/src/palette.ts`: one entry per
  command, movement left out, a binding about the row is the one whose
  `relevant` declines with no row) plus the moves with no key, and runs a
  key's command through `keymap.dispatchCommand` on the pane under it.
  It opens on Context (the pane's and the row's, flat, titled for the row:
  each view's `subject`); tab shows All (app-wide and keyless too,
  grouped). The mode is `paletteMode` on the Riker context, one per session.
- Keymap layers run before a focused `<input>`, but a key that types never
  dispatches while one has focus (opentui-app's typing guard; `typing: true`
  keeps one on, like the box's space). Any other handler reachable from the
  chat box must decline (`unlessTyping`).
- A key listed in the `terminal` scope gets past an attached terminal (an
  agent, the editor, ghdash; the passthrough lets that scope's keys
  through): `ctrl+\` detaches and `ctrl+e` shows or hides the rail and
  stays attached. Every other key goes to the terminal, so everything else
  is detach, then its key. Config's `keys.terminal` (`terminalKeys` in
  `keymap.ts`) keeps more keys for Riker (`"ctrl+z": "riker"`, a binding
  there naming the command the key runs on the app or Canvas) or sends a
  default on (`"ctrl+e": "pass"`); the last detach key never passes.
- A full-screen terminal (`fullScreen`, terminal-browser) is never drawn
  by the emulator, which drops kitty graphics: attached, it gets the real
  terminal (`terminal/handoff.ts`). Riker suspends its renderer, copies
  stdin and stdout raw to the PTY and keeps only ctrl+\ (fixed: no
  keymap reads raw bytes); output while detached is dropped, and the
  modes the program set are put back on attach and undone on detach.
- k,j typed fast (an escape sequence, `escape: true` in the `input`,
  `canvas`, `board` and `terminal` scopes) goes back to the rail from
  everywhere but vim. The engine never sees it: the box types the k and
  takes it back out (`useInputEscapes`), the Canvas and the Board move on
  the k at once and take the j (`usePaneEscapes`), and a terminal's
  passthrough holds the k and sends it on a timeout or a break. Only vim
  gets k,j raw: a terminal where vim or nvim has the keys (the editor, the
  vim claude opens with ctrl+g, annodiff's nvim split off the agent), so
  its j and k never wait. The host asks while attached (`VimFocus` in
  `core/vim-keys.ts`: a key asks when the last answer is 500 ms old and a
  held k goes once the answer says vim; an idle terminal asks every 5 s,
  every 500 ms while vim has the keys; vim in the tty's foreground group,
  by ps; an
  agent's through `Mux.vimFocused` on its window's active pane), never
  tmux's `pane_current_command`, which names only the group's leader.
- `[` goes back (closing a dialog with no text box, leaving the Canvas
  first: a layer with no target under every other, `shell.tsx`) and `g,h`
  goes Home.
- A task's tab (`g,b`, `g,n`, `g,u`) shows over its live agent's terminal
  instead of attaching to it (`tabsOverAgent`, `task-tabs.tsx`), and the
  tab bar offers the agent back: `g,a` shows it again, attached.
- A default ctrl chord must reach Riker inside tmux with `extended-keys`
  off: never `ctrl+j/m/i/h` (the newline, Enter, Tab and Backspace bytes),
  `ctrl+b` (tmux's prefix), `ctrl+h/j/k/l` (vim-tmux-navigator) or `ctrl+[`
  (Esc). `packages/tui/test/keymap.test.ts` fails on one.
- A one-off note about an upgrade (the keys changed) is `core/notices.ts`:
  said once per home, and a new home (the onboarding offer, the fixture
  day, the sim) starts with every one seen.
- Navigation history is `core/nav-history.ts`, held by the Riker context:
  every change of the selected row or the view is a visit (recorded once per
  handler, so a switch plus a select is one), `[`/`]` go back and forward,
  and the go-to list puts the recent rows first.
- A `Pane` is `flexShrink=0`, so a growing child (scrollbox, terminal host)
  needs `flexBasis={0}` or it pushes the footer off-screen.
- Read Solid props lazily. Annotate `<Show>`/`<Match>` accessor children (they
  do not infer here).
