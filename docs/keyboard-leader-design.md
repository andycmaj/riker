# Keyboard: a which-key leader

Status: agreed with the owner; building (opentui-app first, then Riker).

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
   inside tmux (newline, vim-tmux-navigator); AGENTS.md forbids them.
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
3. **Navigation is vim-style `g` sequences**: `g,r` rail, `g,c` Canvas,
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
   sequences: the which-key popup after `keys.whichKeyMs` (300) lists the
   next keys relevant here, grouped by prefix label; once up it waits for
   a key, Esc cancels, Backspace steps back. A key that is a command and
   a prefix both runs its command after `keys.sequenceMs` (1000).
7. **Config** maps command to key, one key per command, replacing the
   default; `null` unbinds. `relevant` is code, not config.

   ```json
   "keys": {
     "bind": { "goto.rail": "g,r", "filter.started": "F", "task.ignore": null },
     "escapeMs": 180, "whichKeyMs": 300, "sequenceMs": 1000
   }
   ```

   Applied at start. A bad key, or one that clashes with another command
   in a scope it lands in, is refused with a toast and both keep their
   defaults. Ids are the `Commands` strings, listed in keyboard.html.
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

Columns: key, command, what it does. `j`/`k`/`h`/`l`/`g`/`G`/`n`/`N` are
movement, so no group uses them as a prefix.

### Single keys: movement and the generic list moves

| Key | Command | Does |
| --- | --- | --- |
| j / down, k / up | nav.down, nav.up | move in the focused list |
| g,g / G | nav.top, nav.bottom | top, bottom |
| pgup / pgdn | scroll.pageup, scroll.pagedown | page |
| h / left, l / right | nav.left, nav.right | Board columns; Wins day earlier / later |
| n / N | walk.next, walk.prev | walk the rail: next / previous row in rail order |
| [ / ] | history.back, history.forward | back / forward (closes a dialog first) |
| return | select | the row's primary: select, expand, open, ok |
| space | toggle | fold a project, a Q/A card, a +N row; page in a reader |
| escape | cancel | dismiss toast, close dialog, leave the box, Canvas to rail |
| tab | focus.next | next pane |
| / | search | search here: the rail goes to anything; Inbox, Docs their list |
| : | palette.open | command palette |
| ? | help.open | keyboard help |

### Chords

| Key | Command | Does |
| --- | --- | --- |
| ctrl+\ | terminal.detach | detach from the attached terminal |
| ctrl+e | sidebar.toggle | show / hide the rail (attached too) |
| ctrl+z | undo | undo the last move |
| ctrl+g | input.editor | (box) write it in $EDITOR |
| alt+j / alt+k | card.down, card.up | (box) next / previous Q/A card |
| ctrl+c | app.quit | quit |

### Escape sequences (box and attached agent too)

| Key | Command | Does |
| --- | --- | --- |
| k,j | escape.rail | leave the box or the agent for the rail |

### g: go to

| Key | Command | Does |
| --- | --- | --- |
| g,r | goto.rail | the rail |
| g,c | goto.canvas | the Canvas |
| g,h | goto.home | Home, the Assistant |
| g,b / g,n / g,u | goto.brief / notes / updates | the Canvas's tabs |
| g,w / g,o / g,k / g,i / g,$ / g,d | goto.wins / columns / knowledge / inbox / cost / docs | the Board's tabs |
| g,v | view.toggle | Chat / Board |
| g,t | goto.task | the task this Inbox, Wins or Docs row belongs to |
| g,a | agent.jump | your tmux client to the agent's or project's window |

### t: task

| Key | Command | Does |
| --- | --- | --- |
| t,n | task.new | new task |
| t,d | task.done | mark done |
| t,o | task.reopen | reopen |
| t,r | task.remind | remind me later |
| t,w | task.win | pin as one of today's Wins / unpin |
| t,p | task.priority | cycle priority |
| t,k | task.kind | change kind |
| t,m | task.move | move to a project |
| t,W | task.waitOn | hand to a person |
| t,e | task.editBrief | edit the brief (before it starts) |
| t,i | task.info | everything Riker knows about the row |
| t,s | task.story | story on / off |

### x: clear off the rail

| Key | Command | Does |
| --- | --- | --- |
| x,i | task.ignore | ignore: not work, dropped |
| x,a | project.archive | archive the project |

### a: agent

| Key | Command | Does |
| --- | --- | --- |
| a,s | agent.start | start / continue |
| a,S | agent.stop | stop and save |
| a,u | agent.nudge | nudge to read new reviews / CI |
| a,i | agent.type | type to the agent (chat tasks) |
| a,a | actions.pick | the task actions picker |
| a,{x} | actions.{name} | a task action's own key (`actions.<name>.key`) |

### d: draft

| Key | Command | Does |
| --- | --- | --- |
| d,y | draft.send | send (asks first) |
| d,e | draft.edit | edit in $EDITOR |
| d,r | draft.redraft | ask for a different draft |

### o: open

| Key | Command | Does |
| --- | --- | --- |
| o,o | open.link | the link, or pick one |
| o,f | open.file | a file the agent made, in $EDITOR |
| o,p | open.pr | the PR in ghdash on the Canvas |
| o,s | open.story | read the task's story |
| o,j | open.journal | read the project's journal |

### p: project

| Key | Command | Does |
| --- | --- | --- |
| p,e | project.edit | edit brief, goals, repos, docs |
| p,i | project.talk | talk to the manager |
| p,j | project.journal | journal on / off |
| p,A | project.adopt | adopt a tmux session or stray claude |

### y: a System task's proposal

| Key | Command | Does |
| --- | --- | --- |
| y,y | system.accept | accept |
| y,n | system.reject | reject |
| y,d | system.diff | read the diff in revdiff |

### f: rail filter

| Key | Command | Does |
| --- | --- | --- |
| f,1 ... f,9 | filter.1 ... filter.9 | toggle that pill |
| f,0 | filter.clear | every status |
| f,f | filter.cycle | the next status with tasks |
| f,s | filter.started | only started tasks |

### i: Inbox row

| Key | Command | Does |
| --- | --- | --- |
| i,m | inbox.make | make it a task (an idea: approve) |
| i,x | inbox.read | dismiss (read) |
| i,d | inbox.dismissIdea | dismiss the Advisor idea |
| i,X | inbox.ignore | ignore: drop the task it made |
| i,n | inbox.noise | noise filter from it |
| i,u | inbox.retriage | re-run triage |
| i,b | inbox.body | whole message / capped |
| i,f | inbox.filter | next filter |
| i,o | inbox.open | open the message's link |

### w: Wins

| Key | Command | Does |
| --- | --- | --- |
| w,t | wins.today | back to today |
| w,c | wins.carry | pin an earlier day's open Win as today's |

### D: Docs tab

| Key | Command | Does |
| --- | --- | --- |
| D,o | docs.open | open it |
| D,y | docs.copy | copy the address |
| D,a | docs.attach | attach to another task |
| D,x | docs.remove | take it off |
| D,k | docs.kind | next kind |
| D,p | docs.project | next project |
| D,g | docs.group | group by project / one list |

### r: Riker

| Key | Command | Does |
| --- | --- | --- |
| r,p | poll.now | check GitHub and Slack now |
| r,d | docs.brain | edit PERSONA / JOB / LEARNED |
| r,c | status.open | connections and Advisor |
| r,r | repos.open | repos and checkouts |
| r,k | knowledge.write | write a knowledge entry |

### Modals

Each modal is its own scope: return ok, escape cancel, j/k move, and its
own single letters (y copy, e edit in the reader, a/r in status). Same
rule: unique in its scope, configurable by id.

## Footer and help

- **At rest** the footer lists the movement keys that apply, then each
  sequence starter with something relevant on this row, by its group
  label: `g go  t task  a agent  d draft  o open  x clear  ? help`. A
  group whose only relevant continuation is one command shows that
  command instead (`x,a archive` on a project).
- **Pending** (a starter pressed), the footer shows the keys so far
  (`g…`) at once, before the popup's `whichKeyMs`, so a fast sequence
  never flashes a popup but always shows where you are.
- **The popup** sits bottom-right above the footer: the relevant
  continuations as `key  desc`, sub-groups marked `+`, in table order.
- **`?` help** lists bindings grouped by prefix (one section per group,
  then chords, then movement), only the relevant ones, as the footer.
- **The palette** shows each command's key beside it (`t,d  mark done`),
  so it teaches the sequences.
- **keyboard.html** has, per place (`PLACES`), the footer at rest and
  each group's popup, plus the old-to-new table.

## Settled in review

- `q` quits today with no confirm; the draft keeps only `ctrl+c`.
- `escape.rail` (`k,j`) and `goto.rail` (`g,r`) are two commands: one
  leaves text, one moves focus from a pane.
- Go-to-anything has no key of its own: `/` on the rail is it; attached,
  `ctrl+\` then `/`.
