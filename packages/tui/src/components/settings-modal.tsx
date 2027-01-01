// Settings: every key of config.json, core's and each plugin's, in one
// grouped list built from their description (settings-rows.ts). ↵ edits a
// value in place or drills into a list, a map, the keys or the grants; esc
// comes back up. A write is one key (core/config.ts set), so everything
// else keeps following its default. A text or a pick takes the modal's
// place while it is open, since a letter typed into it must not reach the
// list's keys.

import {
  createMemo,
  createSignal,
  For,
  Show,
  type Accessor,
  type JSX,
} from "solid-js";
import {
  contrastingForeground,
  keyProblem,
  Modal,
  ModalCommands,
  ModalHeader,
  modalListRows,
  modalNavBindings,
  truncate,
  useTheme,
  type BindingSpec,
} from "@andycmaj/opentui-app";
import { useTerminalDimensions } from "@opentui/solid";
import { errorMessage } from "@riker/core/log";
import {
  SettingKind,
  settingProblem,
  showValue,
  type SettingNode,
} from "@riker/core/settings";
import { useRiker } from "../context/riker";
import { useToast } from "../context/toast";
import { buildKeymap, keymap } from "../keymap";
import {
  currentAt,
  defaultAt,
  entryList,
  GRANT_ROLES,
  isRecordView,
  needsRestartAt,
  settingsRows,
  textOf,
  viewTitle,
  writeTarget,
  type CommandKeys,
  type SettingsCtx,
  type SettingsRow,
  type SettingsView,
} from "../settings-rows";
import { ChoiceModal, PromptModal, type Choice } from "./modals";
import { onPress } from "./ui";

const Cmd = {
  filter: "settings.filter",
  reset: "settings.reset",
  toggle: "settings.toggle",
  json: "settings.json",
  add: "settings.add",
  remove: "settings.remove",
  up: "settings.moveUp",
  down: "settings.moveDown",
  unbind: "settings.unbind",
  left: "settings.left",
  right: "settings.right",
} as const;

const BINDINGS: BindingSpec[] = [
  ...modalNavBindings,
  { key: "j", cmd: ModalCommands.MODAL_DOWN, desc: "down" },
  { key: "k", cmd: ModalCommands.MODAL_UP, desc: "up" },
  { key: "/", cmd: Cmd.filter, desc: "filter" },
  { key: "x", cmd: Cmd.reset, desc: "back to its default" },
  { key: "space", cmd: Cmd.toggle, desc: "toggle" },
  { key: "e", cmd: Cmd.json, desc: "edit as JSON" },
  { key: "a", cmd: Cmd.add, desc: "add" },
  { key: "d", cmd: Cmd.remove, desc: "delete" },
  { key: "K", cmd: Cmd.up, desc: "move up" },
  { key: "J", cmd: Cmd.down, desc: "move down" },
  { key: "u", cmd: Cmd.unbind, desc: "unbind" },
  { key: "h", cmd: Cmd.left, desc: "role left" },
  { key: "l", cmd: Cmd.right, desc: "role right" },
  { key: "left", cmd: Cmd.left, desc: "role left" },
  { key: "right", cmd: Cmd.right, desc: "role right" },
];

// Every command the keys editor lists, with its default keys.
function commandKeys(): CommandKeys[] {
  const byCmd = new Map<string, CommandKeys>();
  for (const bindings of Object.values(keymap)) {
    for (const b of bindings) {
      const seen = byCmd.get(b.cmd);
      if (seen) {
        if (!seen.keys.split(" / ").includes(b.key)) {
          seen.keys = `${seen.keys} / ${b.key}`;
        }
        continue;
      }
      byCmd.set(b.cmd, { id: b.cmd, keys: b.key, desc: b.desc });
    }
  }
  return [...byCmd.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// Where the modal was, kept while it is closed for $EDITOR and opened again.
export interface SettingsState {
  stack: Accessor<SettingsView[]>;
  setStack: (stack: SettingsView[]) => void;
  filter: Accessor<string>;
  setFilter: (filter: string) => void;
  selected: Accessor<number>;
  setSelected: (at: number) => void;
}

export function createSettingsState(): SettingsState {
  const [stack, setStack] = createSignal<SettingsView[]>([]);
  const [filter, setFilter] = createSignal("");
  const [selected, setSelected] = createSignal(-1);
  return { stack, setStack, filter, setFilter, selected, setSelected };
}

// A value for `e`: its path, what it is now, and the check it must pass.
export interface JsonEdit {
  path: readonly string[];
  value: unknown;
  problem: (value: unknown) => string | null;
}

const LIST_ROWS = 18;
// The grants grid: a capability's width, and the space between roles.
const GRANT_LABEL = 24;
const GRANT_GAP = 6;

export function SettingsModal(props: {
  state: SettingsState;
  onClose: () => void;
  onEditJson: (edit: JsonEdit) => void;
}) {
  const theme = useTheme();
  const riker = useRiker();
  const desk = riker.desk;
  const { showToast } = useToast();
  const dimensions = useTerminalDimensions();
  const commands = commandKeys();
  const [version, setVersion] = createSignal(0);
  const [swap, setSwap] = createSignal<(() => JSX.Element) | null>(null);
  const [column, setColumn] = createSignal(0);
  const { state } = props;

  const written = createMemo(() => {
    version();
    return desk.writtenConfig();
  });
  const trouble = () => {
    const w = written();
    return "trouble" in w ? w.trouble : null;
  };
  const ctx = createMemo((): SettingsCtx => ({
    config: (version(), desk.config()),
    written: (() => {
      const w = written();
      return "raw" in w ? w.raw : {};
    })(),
    sections: desk.configSections(),
    commands,
  }));
  const view = () => state.stack().at(-1) ?? null;
  const rows = createMemo(() => settingsRows(ctx(), view(), state.filter()));
  const selectable = (i: number) => {
    const row = rows()[i];
    return row !== undefined && row.type !== "header";
  };
  const firstSelectable = () => rows().findIndex((_, i) => selectable(i));
  const selected = () => {
    const at = state.selected();
    return selectable(at) ? at : firstSelectable();
  };
  const row = () => rows()[selected()];
  const move = (d: number) => {
    let at = selected();
    for (let i = at + d; i >= 0 && i < rows().length; i += d) {
      if (selectable(i)) {
        at = i;
        break;
      }
    }
    state.setSelected(at);
  };

  const push = (next: SettingsView) => {
    state.setStack([...state.stack(), next]);
    state.setSelected(-1);
  };
  const back = () => {
    if (swap()) {
      setSwap(null);
      return;
    }
    if (state.stack().length) {
      state.setStack(state.stack().slice(0, -1));
      state.setSelected(-1);
      return;
    }
    if (state.filter()) {
      state.setFilter("");
      state.setSelected(-1);
      return;
    }
    props.onClose();
  };

  // One key written, or its list when it sits in one; says what a restart
  // has to do with it.
  const write = (
    path: readonly string[],
    value: unknown,
    check?: SettingNode["ast"] | null,
  ): boolean => {
    if (check && value !== undefined) {
      const problem = settingProblem(check, value);
      if (problem) {
        showToast(`${path.join(".")}: ${problem}`, 5000, "error");
        return false;
      }
    }
    const target = writeTarget(ctx(), path, value);
    try {
      desk.setSetting(target.path, target.value);
    } catch (err) {
      showToast(errorMessage(err), 6000, "error");
      return false;
    }
    setVersion((v) => v + 1);
    const name = target.path.join(".");
    showToast(
      needsRestartAt(ctx(), target.path)
        ? `Saved ${name}. Restart Riker for it to apply.`
        : value === undefined
          ? `${name} is back to its default`
          : `Saved ${name}`,
      4000,
    );
    return true;
  };

  const showSwap = (render: () => JSX.Element) => setSwap(() => render);
  const closeSwap = () => setSwap(null);

  const prompt = (o: {
    title: string;
    hint?: string;
    initial?: string;
    onSubmit: (text: string) => void;
  }) =>
    showSwap(() => (
      <PromptModal
        title={o.title}
        hint={o.hint}
        initial={o.initial}
        onSubmit={o.onSubmit}
        onClose={closeSwap}
      />
    ));

  const pick = (title: string, hint: string, choices: Choice[]) =>
    showSwap(() => (
      <ChoiceModal
        title={title}
        hint={hint}
        choices={choices}
        wide
        onClose={closeSwap}
      />
    ));

  // A text or a number, or one of a few, typed or picked.
  const editScalar = (node: SettingNode, path: readonly string[]) => {
    const now = currentAt(ctx(), path);
    const title = `${node.meta.label} (${path.join(".")})`;
    const typed = (text: string) =>
      write(
        path,
        node.kind === SettingKind.number ? Number(text) : text,
        node.ast,
      );
    const typeIt = () =>
      prompt({
        title,
        hint: node.meta.help,
        initial: now === undefined ? "" : textOf(now),
        onSubmit: typed,
      });
    if (node.kind === SettingKind.choice || node.choices.length) {
      const reset: Choice[] =
        now !== undefined && node.optional
          ? [
              {
                label: "Default",
                hint: node.meta.unset,
                run: () => write(path, undefined),
              },
            ]
          : [];
      pick(title, node.meta.help, [
        ...node.choices.map((c) => ({
          label: c,
          hint: c === now ? "now" : undefined,
          run: () => write(path, c, node.ast),
        })),
        ...reset,
        ...(node.kind === SettingKind.choice
          ? []
          : [{ label: "Type one...", run: typeIt }]),
      ]);
      return;
    }
    typeIt();
  };

  const editJson = (node: SettingNode, path: readonly string[]) =>
    props.onEditJson({
      path,
      value: currentAt(ctx(), path),
      problem: (value) => settingProblem(node.ast, value),
    });

  // A list's new value, with its check.
  const writeList = (
    node: SettingNode,
    path: readonly string[],
    list: unknown[],
  ) => write(path, list, node.ast);

  const listOf = (path: readonly string[]) => {
    const now = currentAt(ctx(), path);
    return Array.isArray(now) ? [...now] : [];
  };

  const keyCheck = (id: string, key: string): string | null => {
    const problem = keyProblem(key);
    if (problem) {
      return problem;
    }
    const keys = ctx().config.keys ?? {};
    const { refused } = buildKeymap({
      ...keys,
      bind: { ...keys.bind, [id]: key },
    });
    return refused.find((r) => r.cmd === id)?.why ?? null;
  };

  const select = () => {
    const r = row();
    const v = view();
    if (!r) {
      return;
    }
    switch (r.type) {
      case "header":
        return;
      case "setting":
        if (r.drill) {
          push({ node: r.node, path: r.path });
          return;
        }
        if (r.node.kind === SettingKind.toggle) {
          write(r.path, !currentAt(ctx(), r.path), r.node.ast);
          return;
        }
        if (r.node.kind === SettingKind.json) {
          editJson(r.node, r.path);
          return;
        }
        editScalar(r.node, r.path);
        return;
      case "entry": {
        if (!v) {
          return;
        }
        const at = [...v.path, r.key];
        if (v.node.kind === SettingKind.list) {
          prompt({
            title: v.node.meta.label,
            hint: v.node.meta.help,
            initial: r.label,
            onSubmit: (text) => {
              const list = listOf(v.path);
              list[Number(r.key)] = text;
              writeList(v.node, v.path, list);
            },
          });
          return;
        }
        if (v.node.kind === SettingKind.mapOfLists) {
          push(entryList(v.node, r.key));
          return;
        }
        if (v.node.kind === SettingKind.records) {
          push({ node: v.node, path: at });
          return;
        }
        editMapValue(v, r.key);
        return;
      }
      case "choice":
        toggle();
        return;
      case "command":
        prompt({
          title: `Key for ${r.id}`,
          hint: `${r.desc}. A chord ("ctrl+\\"), a single key ("F") or a sequence ("g,r").`,
          initial: r.written ? r.keys : "",
          onSubmit: (key) => {
            const problem = keyCheck(r.id, key);
            if (problem) {
              showToast(`${key}: ${problem}`, 6000, "error");
              return;
            }
            write(["keys", "bind", r.id], key);
          },
        });
        return;
      case "grant":
        toggle();
        return;
      case "add":
        add();
        return;
    }
  };

  // A map's value for one name: picked when it takes a few, typed otherwise.
  const editMapValue = (v: SettingsView, key: string) => {
    const item = v.node.item;
    const path = [...v.path, key];
    const now = currentAt(ctx(), path);
    const number = item?._tag === "Number";
    if (v.node.choices.length) {
      pick(
        `${v.node.meta.label}: ${key}`,
        v.node.meta.help,
        v.node.choices.map((c) => ({
          label: c,
          hint: c === now ? "now" : undefined,
          run: () => write(path, c, item),
        })),
      );
      return;
    }
    prompt({
      title: `${v.node.meta.label}: ${key}`,
      hint: v.node.meta.help,
      initial: now === undefined ? "" : textOf(now),
      onSubmit: (text) => write(path, number ? Number(text) : text, item),
    });
  };

  const add = () => {
    const v = view();
    if (!v) {
      return;
    }
    const { node, path } = v;
    switch (node.kind) {
      case SettingKind.list:
      case SettingKind.pick:
        prompt({
          title: `Add to ${node.meta.label}`,
          hint: node.meta.help,
          onSubmit: (text) => writeList(node, path, [...listOf(path), text]),
        });
        return;
      case SettingKind.map:
      case SettingKind.mapOfLists:
        prompt({
          title: `A new name in ${node.meta.label}`,
          hint: node.meta.help,
          onSubmit: (key) => {
            if (node.kind === SettingKind.mapOfLists) {
              write([...path, key], [], node.item);
              push(entryList(node, key));
              return;
            }
            editMapValue(v, key);
          },
        });
        return;
      case SettingKind.records: {
        if (isRecordView(v)) {
          return;
        }
        const first = node.fields[0];
        prompt({
          title: `A new entry in ${node.meta.label}: ${first?.meta.label ?? "name"}`,
          hint: first?.meta.help,
          onSubmit: (text) => {
            const list = listOf(path);
            const key = first?.path.at(-1) ?? "name";
            if (writeList(node, path, [...list, { [key]: text }])) {
              push({ node, path: [...path, String(list.length)] });
            }
          },
        });
        return;
      }
      case SettingKind.toggle:
      case SettingKind.number:
      case SettingKind.text:
      case SettingKind.choice:
      case SettingKind.group:
      case SettingKind.keys:
      case SettingKind.grants:
      case SettingKind.json:
        return;
    }
  };

  const toggle = () => {
    const r = row();
    const v = view();
    if (!r) {
      return;
    }
    if (r.type === "setting" && r.node.kind === SettingKind.toggle) {
      write(r.path, !currentAt(ctx(), r.path), r.node.ast);
      return;
    }
    if (r.type === "choice" && v) {
      const list = listOf(v.path);
      writeList(
        v.node,
        v.path,
        r.on ? list.filter((x) => x !== r.choice) : [...list, r.choice],
      );
      return;
    }
    if (r.type === "grant" && v) {
      const role = GRANT_ROLES[column()];
      const path = [...v.path, role];
      const list = listOf(path);
      const next = r.roles[column()]
        ? list.filter((x) => x !== r.capability)
        : [...list, r.capability];
      write(path, next.length ? next : undefined);
    }
  };

  const remove = () => {
    const r = row();
    const v = view();
    if (!r || !v || r.type !== "entry") {
      return;
    }
    if (Array.isArray(currentAt(ctx(), v.path))) {
      const list = listOf(v.path);
      list.splice(Number(r.key), 1);
      writeList(v.node, v.path, list);
      return;
    }
    write([...v.path, r.key], undefined);
  };

  const reorder = (d: number) => {
    const r = row();
    const v = view();
    if (!r || !v || r.type !== "entry" || v.node.kind !== SettingKind.list) {
      return;
    }
    const list = listOf(v.path);
    const at = Number(r.key);
    const to = at + d;
    if (to < 0 || to >= list.length) {
      return;
    }
    [list[at], list[to]] = [list[to], list[at]];
    if (writeList(v.node, v.path, list)) {
      move(d);
    }
  };

  const reset = () => {
    const r = row();
    const v = view();
    if (!r) {
      return;
    }
    if (r.type === "setting") {
      write(r.path, undefined);
      return;
    }
    if (r.type === "command") {
      write(["keys", "bind", r.id], undefined);
      return;
    }
    if (r.type === "entry") {
      remove();
      return;
    }
    if (v && (r.type === "choice" || r.type === "grant")) {
      write(v.path, undefined);
    }
  };

  const json = () => {
    const r = row();
    const v = view();
    if (r?.type === "setting") {
      editJson(r.node, r.path);
      return;
    }
    if (v) {
      editJson(v.node, v.path);
    }
  };

  const filter = () =>
    prompt({
      title: "Filter settings",
      hint: "Words in a setting's name, key or help. Esc on the list clears it.",
      initial: state.filter(),
      onSubmit: (text) => {
        state.setStack([]);
        state.setFilter(text);
        state.setSelected(-1);
      },
    });

  const hint = () => {
    const v = view();
    const keys = !v
      ? "/ filter · ↵ edit · space toggle · x default · e json"
      : v.node.kind === SettingKind.keys
        ? "↵ rebind · u unbind · x default"
        : v.node.kind === SettingKind.grants
          ? "space toggle · h/l role"
          : v.node.kind === SettingKind.pick
            ? "space toggle · x default"
            : v.node.kind === SettingKind.list
              ? "a add · ↵ edit · d delete · J/K move"
              : isRecordView(v) || v.node.kind === SettingKind.group
                ? "↵ edit · x default · e json"
                : "a add · ↵ edit · d delete";
    return `${keys} · esc ${state.stack().length || state.filter() ? "back" : "close"}`;
  };

  // The help under the list: the row's setting, and where its value is from.
  const about = (): string[] => {
    const r = row();
    const v = view();
    if (r?.type === "setting") {
      const from = r.written ? "set in config.json" : "its default";
      const def = defaultAt(ctx(), r.path);
      const defText =
        def === undefined ? r.node.meta.unset : showValue(r.node, def);
      return [
        r.node.meta.help,
        `${r.path.join(".")} · ${from}${defText ? ` · default ${defText}` : ""}`,
      ];
    }
    if (r?.type === "command") {
      return [r.desc, `keys.bind.${r.id}`];
    }
    return v ? [v.node.meta.help, v.path.join(".")] : [];
  };

  const listRows = () => modalListRows(LIST_ROWS, 8, dimensions().height);
  const window = () => {
    const total = rows().length;
    const size = listRows();
    const start = Math.max(
      0,
      Math.min(total - size, selected() - Math.floor(size / 2)),
    );
    return { start, end: Math.min(total, start + size) };
  };

  const rowText = (r: SettingsRow, width: number): [string, string, string] => {
    switch (r.type) {
      case "header":
        return [r.text, "", ""];
      case "setting":
        return [
          `  ${r.node.meta.label}`,
          truncate(r.value, Math.max(8, width - 40)),
          `${r.written ? "• set" : ""}${r.drill ? " ›" : ""}`,
        ];
      case "entry":
        return [
          `  ${r.label}`,
          truncate(r.value, Math.max(8, width - 40)),
          r.drill ? "›" : "",
        ];
      case "choice":
        return [`  [${r.on ? "x" : " "}] ${r.choice}`, "", ""];
      case "command":
        return [`  ${r.id}`, r.keys, r.written ? "• set" : ""];
      case "grant":
        return [
          `  ${r.capability.padEnd(GRANT_LABEL)}${r.roles
            .map((on, i) => {
              const mark = `[${on ? "x" : " "}]`;
              return i === column() ? `>${mark}<` : ` ${mark} `;
            })
            .join(" ".repeat(GRANT_GAP))}`,
          "",
          "",
        ];
      case "add":
        return [`  + ${r.label}`, "", ""];
    }
  };

  return (
    <Show
      when={swap()}
      fallback={
        <Modal
          size="lg"
          onClose={back}
          bindings={BINDINGS}
          commands={{
            [ModalCommands.MODAL_DOWN]: () => move(1),
            [ModalCommands.MODAL_UP]: () => move(-1),
            [ModalCommands.MODAL_SELECT]: select,
            [Cmd.filter]: filter,
            [Cmd.reset]: reset,
            [Cmd.toggle]: toggle,
            [Cmd.json]: json,
            [Cmd.add]: add,
            [Cmd.remove]: remove,
            [Cmd.up]: () => reorder(-1),
            [Cmd.down]: () => reorder(1),
            [Cmd.unbind]: () => {
              const r = row();
              if (r?.type === "command") {
                write(["keys", "bind", r.id], null);
              }
            },
            [Cmd.left]: () => setColumn((c) => Math.max(0, c - 1)),
            [Cmd.right]: () =>
              setColumn((c) => Math.min(GRANT_ROLES.length - 1, c + 1)),
          }}
        >
          <ModalHeader title={viewTitle(state.stack())} hint={hint()} />
          <Show when={trouble()}>
            <box paddingLeft={2} paddingRight={2} paddingTop={1}>
              <text fg={theme.error} wrapMode="word">
                {`config.json is not valid (${trouble()}): nothing here is saved until Edit config fixes it.`}
              </text>
            </box>
          </Show>
          <Show when={state.filter() && !state.stack().length}>
            <box paddingLeft={2} paddingRight={2} paddingTop={1}>
              <text fg={theme.textMuted}>{`filter: ${state.filter()}`}</text>
            </box>
          </Show>
          <Show when={view()?.node.kind === SettingKind.grants}>
            <box paddingLeft={2} paddingRight={2} paddingTop={1}>
              <text fg={theme.textMuted}>
                {`${" ".repeat(3 + GRANT_LABEL)}${GRANT_ROLES.map((r) => r.padEnd(5 + GRANT_GAP)).join("")}`}
              </text>
            </box>
          </Show>
          <box
            flexDirection="column"
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
          >
            <Show when={rows().length === 0}>
              <text fg={theme.textMuted}> Nothing here.</text>
            </Show>
            <Show when={window().start > 0}>
              <text fg={theme.textMuted}>{`  ↑ ${window().start} more`}</text>
            </Show>
            <For each={rows().slice(window().start, window().end)}>
              {(r, at) => {
                const i = () => at() + window().start;
                const on = () => i() === selected();
                const fg = () =>
                  on()
                    ? contrastingForeground(theme.primary)
                    : r.type === "header"
                      ? theme.accent
                      : theme.text;
                const text = () => rowText(r, dimensions().width);
                return (
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={on() ? theme.primary : undefined}
                    onMouseDown={onPress(() => {
                      if (r.type !== "header") {
                        state.setSelected(i());
                        select();
                      }
                    })}
                  >
                    <text
                      fg={fg()}
                      attributes={on() || r.type === "header" ? 1 : 0}
                    >
                      {text()[0]}
                    </text>
                    <box flexDirection="row" gap={2}>
                      <text fg={on() ? fg() : theme.textMuted}>
                        {text()[1]}
                      </text>
                      <text fg={on() ? fg() : theme.primary}>{text()[2]}</text>
                    </box>
                  </box>
                );
              }}
            </For>
            <Show when={window().end < rows().length}>
              <text
                fg={theme.textMuted}
              >{`  ↓ ${rows().length - window().end} more`}</text>
            </Show>
          </box>
          <box
            flexDirection="column"
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            paddingBottom={1}
          >
            <For each={about()}>
              {(line, i) => (
                <text
                  fg={i() === 0 ? theme.text : theme.textMuted}
                  wrapMode="word"
                >
                  {line}
                </text>
              )}
            </For>
          </box>
        </Modal>
      }
    >
      {(render: Accessor<() => JSX.Element>) => render()()}
    </Show>
  );
}
