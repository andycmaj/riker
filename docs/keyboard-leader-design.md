# Keyboard: a which-key leader

Status: built. opentui-app branch keyboard-sequences-which-key, Riker branch keyboard-upgrade-which-key-style-leader.

## What Riker binds today

126 bindings in `packages/tui/src/keymap.ts` and `rail-child.ts`, plus
modal tables in `components/modals.tsx` and opentui-app's base set, plus
one mechanism outside the table (`rail-chord.ts`).

| Kind | Keys |
| --- | --- |
| Movement (opentui-app `navBindings`) | j k up down g G pgup pgdn; h l left right on the Board |
| Plain letters, row verbs | y e s d r w x p t o i u . m z c f |
| Plain letters, app-wide | v a n b q / : ? [ ] |
| Shifted letters (20) | A B C D E F G I J L M N O P R S T U V W X |
| ctrl chords (12) | ctrl+\ goTo, ctrl+] detach / to rail, ctrl+o and ctrl+[ back, ctrl+a Home, ctrl+z undo, ctrl+r poll, ctrl+e rail, ctrl+t tmux (attached), ctrl+g $EDITOR (box), ctrl+p palette, ctrl+c quit |
| alt chords | alt+j alt+k (cards, from the box) |
| Digits | 1-9 rail pills, 1-3 Canvas tabs, 1-6 Board tabs, 0 clear / today |
| Timed two-letter chord | jk / kj (box or attached agent to the rail), not a binding, not in help |
| Modals | j k, ctrl+j ctrl+k (list modals), y / c copy, n cancel, a r (status), e (reader), tab (search) |

## Conflicts and inconsistencies

1. **One letter, many meanings by row.** Intended (`relevant` picks one),
   but hard to learn: `e` (draft, brief, doc diff, project), `x` (ignore,
   archive, System reject, Inbox dismiss, Docs remove, idea dismiss), `y`
   (send, System accept, Docs copy), `t` (kind on the rail, "go to task"
   on Board tabs), `f` (rail filter, Docs kind, Inbox filter), `p`
   (priority, Docs project), `P` (ghdash, Docs group), `F` (started
   filter, Inbox noise), `space` (fold, card, +N), `h`/`l` (columns, Wins
   days), `0` (filter clear, Wins today), digits (pills, tabs).
2. **One move, many keys by place.** tmux jump is `T` detached and
   `ctrl+t` attached. To the rail is `escape` (Canvas), `ctrl+]` (box,
   terminal) and `jk`/`kj`. Home is `a` and `ctrl+a`. Back is `ctrl+o`,
   `ctrl+[` and `[` (two different commands: `GO_BACK` leaves the box or
   modal first, `HISTORY_BACK` does not). Palette is `:` and `ctrl+p`.
3. **ctrl chords taken from the agent.** Attached, Riker keeps
   `ctrl+o` (claude's transcript), `ctrl+a` (start of line), `ctrl+e` (end
   of line), `ctrl+t` (claude's todo list).
4. **A modal rule broken by the framework.** opentui-app's
   `modalNavBindings` binds `ctrl+j`/`ctrl+k`, which never reach Riker
   inside tmux (newline, vim-tmux-navigator); `docs/agents/tui.md` forbids them.
5. **Twenty shifted letters** with no theme: `S` stop, `T` jump, `M`
   move, `W` wait on, `J` story switch, `V` story read, `I` info, `O`
   edit file, `P` ghdash, `D` docs, `C` status, `R` repos, `N` new task,
   `A` adopt, `B` Inbox body, `U` re-triage, `L` attach, `X` ignore, `E`
   redraft, `F` started/noise.
6. **Duplicated scopes.** The Board repeats `s S T u d . M P` from the
   rail's `taskActions`, with drifting descriptions.
7. **jk/kj is invisible**: two letters on a timer, outside the table, so
   neither the footer, `?` nor the palette can show it.
8. **`v` toggles the view, `V` reads a story**: unrelated moves on one
   letter.

## What the engine already has

`@opentui/keymap` 0.5.12 (under opentui-app) does multi-key sequences,
`<leader>` tokens (`registerLeader`, `registerTimedLeader`), Esc clearing
and Backspace popping a pending sequence, Neovim-style exact-vs-prefix
timeouts, `getPendingSequence` / `pendingSequence` events, and
`getActiveKeys()` (each next key, whether it `continues`, its attrs).
A which-key popup is a view over those, so the chord engine itself needs
no new code: opentui-app needs the schema, the popup, overrides and the
passthrough fix (an attached terminal must not eat the keys after a
leader).

## Design (agreed with the owner)

1. **One way per command.** Every command has exactly one key, the same
   in every place it applies. No aliases (`:` and `ctrl+p`, `q` and
   `ctrl+c`, `ctrl+o` and `[`).
2. **Three mechanisms**, any of which can bind any command:
   - chord: `{modifier}+{key}`, `ctrl+\`
   - single key: `:`, `F` (an uppercase letter is a key, not a modifier)
   - sequence: `{key},{key}` within a window, `g,r`, `f,1`, `k,j`
3. **Navigation is vim-style `g` sequences**: `g,r` rail, `g,a` Canvas,
   `g,i` Inbox, ... Detaching from an attached terminal is `ctrl+\`.
4. **Unique keys per scope.** No key is bound to two commands in one
   scope; a move that today shares a letter by row gets its own sequence
   (`x,i` ignore, `x,a` archive). `relevant` still hides what does not
   apply from the footer, `?` and the popup, so on a project `x` lists
   only `a archive`. Generic list moves are one command each whose list
   decides the meaning (down, left, select, toggle, search here).
5. **While typing or attached**, only chords reach Riker (an attached
   terminal: only the chords its scope reserves), plus sequences flagged
   `escape` (`k,j`): their first letter is held for the window and typed
   if no second key comes. Single keys and other sequences never fire
   there.
6. **Timing.** Escape sequences: `keys.escapeMs` (180), no popup. Other
   sequences: the which-key popup after `keys.whichKeyMs` (200) lists the
   next keys relevant here, grouped by prefix label; once up it waits for
   a key, Esc cancels, Backspace steps back. A sequence runs on its last
   key. A key that is a command and a prefix both would run its command
   after `keys.sequenceMs` (500), so neither the table nor config may make
   one (config's is refused); a prefix whose sequences are all inactive
   here (a key that types while the box has focus) does not wait
   (`tui/src/live-prefixes.ts`).
7. **Config** maps command to key, one key per command, replacing the
   default; `null` unbinds. `relevant` is code, not config.

   ```json
   "keys": {
     "bind": { "goto.rail": "g,r", "filter.started": "F", "task.ignore": null },
     "escapeMs": 180, "whichKeyMs": 200, "sequenceMs": 500
   }
   ```

   Applied at start. A bad key, one that clashes with another command
   in a scope it lands in, or one that would be both a command and the
   start of a sequence in a pane, is refused with a toast and both keep
   their defaults. Ids are the `Commands` strings, listed in keyboard.html.
   `keys.terminal` maps a key to `"riker"` or `"pass"`: whether an
   attached terminal leaves it to Riker (its app or Canvas command) or
   gets it, over the terminal scope's `ctrl+\` and `ctrl+e`. The last
   detach key never passes.
8. **Hard cutover.** Old keys stop working in the release that ships
   this. keyboard.html and the release notes carry an old-to-new table;
   the first start after the upgrade toasts that the keys changed. Old
   config (`keys.goTo/back/forward/railChord/railChordMs`) is mapped onto
   `keys.bind` once, with a toast.
9. **Split.** opentui-app (its own PR, a minor release): `k,j` spelling
   to the engine's `k j` (`comma` names the key), `KeymapProvider` timing
   (Esc-clears, Backspace-pops, nvim disambiguation), `BindingSpec.escape`
   (held letters in inputs and `useKeyPassthrough`; rail-chord.ts moves
   here), table group labels, a `<WhichKey>` popup over the pending
   sequence and `getActiveKeys` filtered by `relevant(ctx)`,
   `applyKeyOverrides(table, bind)`, sequences in Footer and KeyboardHelp,
   `modalNavBindings` drops `ctrl+j/k` (up/down only, since a filter
   input takes every letter; inside tmux ctrl+j/k never arrive). `baseAppBindings` stays as it is, so ghdash,
   tilt-tui and kube-tui change only when they opt in. Riker: its table,
   groups, relevance, `keys.bind`, the old-config mapping, keyboard.html;
   drops rail-chord.ts and `baseAppBindings`.

## Default keymap

The table is `packages/tui/src/keymap.ts`; docs/keyboard.html is generated
from it (`bun run docs:keys`) and lists every binding with its command id,
the footer in each place, each group's keys, and the old keys beside the
new. In short:

- Single keys: `j/k` (and arrows), `G`, `h/l` on the Board, `n/N` walk the
  rail, `[`/`]` history, Enter, space, Esc, Tab, `/` search (go to
  anything; the Inbox and Docs search their list), `:` palette, `?` help.
- Chords: `ctrl+\` detach, `ctrl+e` rail, `ctrl+z` undo, `ctrl+c` quit;
  in the box `ctrl+g` ($EDITOR) and `alt+j/k` (cards).
- Typed fast: `k,j` from the box or an attached agent to the rail.
- Groups: `g` go to (`g,g` top, `g,r` rail, `g,a` Canvas, `g,h` Home,
  `g,v` view, `g,b/n/u` Canvas tabs, `g,w/o/k/i/$/d` Board tabs, `g,t` a
  row's task, `g,s` tmux), `t` task, `x` clear (`x,i` ignore, `x,a`
  archive), `a` agent, `d` draft, `o` open, `p` project, `y` a System
  task's proposal, `f` rail filter, `i` Inbox, `w` Wins, `D` Docs tab, `r`
  Riker, `l` links (the rail and the Canvas only, since `l` moves right on
  the Board: `l,1` to `l,9`, then `l,0`, a task's or project's links; `l,m`
  past ten). Which-key names each digit by its link's title (a binding's
  `label(ctx)`), and says "no links" on a row with none (`KEY_GROUP_EMPTY`).
- Modals keep their own single keys (Enter, Esc, `j/k`, `y` copy, ...).
- Enter, `/`, `h/l` and `g,t` on the Board are one command each; the
  handler asks the tab which list it means.

## Footer and help

- **At rest** the footer lists the movement keys that apply, then each
  sequence starter with something relevant on this row, by its group
  label: `g go  t task  a agent  d draft  o open  x clear  ? help`. A
  group whose only relevant continuation is one command shows that
  command instead (`x,a archive` on a project).
- **Pending** (a starter pressed), the footer shows the keys so far
  (`g…`) at once, before the popup's `whichKeyMs`, so a fast sequence
  never flashes a popup but always shows where you are.
- **The popup** floats over the Canvas's bottom left, above the footer
  (`<WhichKey left>`): the relevant continuations as `key  desc`,
  sub-groups marked `+`, in table order. A terminal too narrow to hold it
  there pulls it left over the rail.
- **`?` help** lists bindings grouped by prefix (one section per group,
  then chords, then movement), only the relevant ones, as the footer.
- **The palette** shows each command's key beside it (`t,d  mark done`),
  so it teaches the sequences.
- **keyboard.html** has, per place (`PLACES`), the footer at rest and
  each group's popup, plus the old-to-new table.

## Settled in review

- `q` no longer quits: `ctrl+c` does.
- `escape.rail` (`k,j`, leaving text) and `goto.rail` (`g,r`, from a pane)
  are two commands.
- Go-to-anything is `/`; attached, `ctrl+\` then `/`.
- A new home never sees the "keys changed" toast: the onboarding offer,
  the fixture day and the sim mark it seen (`core/notices.ts`).
