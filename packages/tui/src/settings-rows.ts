// What the Settings modal lists, as plain rows: built from the settings'
// description (core/settings.ts), the config in use, and the file as
// written, so a row says where its value comes from. The modal draws them
// and turns a key into a write; this holds no state.

import {
  CORE_KEYS,
  coreSettings,
  mergeConfig,
  type ConfigSection,
  type RikerConfig,
} from "@riker/core/config";
import {
  hasPath,
  SettingKind,
  showValue,
  valueAt,
  type SettingNode,
} from "@riker/core/settings";
import { CAPABILITIES } from "@riker/core/capabilities";

// A command the keys editor lists: its id, its keys today, what it does.
export interface CommandKeys {
  id: string;
  keys: string;
  desc: string;
}

export interface SettingsCtx {
  config: RikerConfig;
  // config.json as written: what the owner set.
  written: Record<string, unknown>;
  sections: readonly ConfigSection<object>[];
  commands: readonly CommandKeys[];
}

// One drilldown: the setting it opened and where its value is (a record's
// or a map entry's path runs past its node's own).
export interface SettingsView {
  node: SettingNode;
  path: readonly string[];
}

export const GRANT_ROLES = ["general", "assistant", "manager"] as const;

export type SettingsRow =
  | { type: "header"; text: string }
  // A setting, or a record's field: edited by its kind.
  | {
      type: "setting";
      node: SettingNode;
      path: readonly string[];
      value: string;
      written: boolean;
      drill: boolean;
    }
  // A list's item, a map's entry or a record, by its key or index.
  | {
      type: "entry";
      key: string;
      label: string;
      value: string;
      drill: boolean;
    }
  // One of a pick's values, on or off.
  | { type: "choice"; choice: string; on: boolean }
  // A command and its key (keys.bind).
  | {
      type: "command";
      id: string;
      keys: string;
      desc: string;
      written: boolean;
    }
  // A capability and the roles granted it.
  | { type: "grant"; capability: string; roles: boolean[] }
  | { type: "add"; label: string };

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// A value as one line: a string as it is, anything else as JSON.
export const textOf = (v: unknown): string =>
  typeof v === "string" ? v : (JSON.stringify(v) ?? "");

function sectionOf(
  ctx: SettingsCtx,
  path: readonly string[],
): ConfigSection<object> | undefined {
  return CORE_KEYS.has(path[0])
    ? undefined
    : ctx.sections.find((s) => s.key === path[0]);
}

// The value in use: core's as merged, a plugin's through its section.
export function currentAt(ctx: SettingsCtx, path: readonly string[]): unknown {
  const section = sectionOf(ctx, path);
  return section
    ? valueAt(section.of(ctx.config), path.slice(1))
    : valueAt(ctx.config, path);
}

const BARE = mergeConfig({});

export function defaultAt(ctx: SettingsCtx, path: readonly string[]): unknown {
  const section = sectionOf(ctx, path);
  return section
    ? valueAt(section.of(BARE), path.slice(1))
    : valueAt(BARE, path);
}

export function writtenAt(ctx: SettingsCtx, path: readonly string[]): boolean {
  return hasPath(ctx.written, path);
}

// Read only at start: a change is in full use after a restart.
export function needsRestartAt(
  ctx: SettingsCtx,
  path: readonly string[],
): boolean {
  const section = sectionOf(ctx, path);
  if (section) {
    return Boolean(section.settings.meta.readAtStart);
  }
  return Boolean(
    coreSettings.find((n) => n.path[0] === path[0])?.meta.readAtStart,
  );
}

// What ↵ opens: anything but a value edited in place.
export function drills(node: SettingNode): boolean {
  switch (node.kind) {
    case SettingKind.toggle:
    case SettingKind.number:
    case SettingKind.text:
    case SettingKind.choice:
    case SettingKind.json:
      return false;
    case SettingKind.list:
    case SettingKind.pick:
    case SettingKind.map:
    case SettingKind.mapOfLists:
    case SettingKind.records:
    case SettingKind.group:
    case SettingKind.keys:
    case SettingKind.grants:
      return true;
  }
}

function settingRow(
  ctx: SettingsCtx,
  node: SettingNode,
  path: readonly string[] = node.path,
): SettingsRow {
  return {
    type: "setting",
    node,
    path,
    value: showValue(node, currentAt(ctx, path)),
    written: writtenAt(ctx, path),
    drill: drills(node),
  };
}

const shown = (nodes: readonly SettingNode[]) =>
  nodes.filter((n) => !n.meta.hidden);

// The top: core's structs under their own names, its other keys under the
// group each names, then each plugin's section.
function rootRows(ctx: SettingsCtx): SettingsRow[] {
  const rows: SettingsRow[] = [];
  const loose = new Map<string, SettingNode[]>();
  const order: (SettingNode | string)[] = [];
  for (const node of shown(coreSettings)) {
    if (node.kind === SettingKind.group) {
      order.push(node);
      continue;
    }
    const group = node.meta.group ?? "Other";
    if (!loose.has(group)) {
      loose.set(group, []);
      order.push(group);
    }
    loose.get(group)!.push(node);
  }
  const restart = (path: readonly string[]) =>
    needsRestartAt(ctx, path) ? "  (restart to apply)" : "";
  for (const item of order) {
    if (typeof item === "string") {
      rows.push({ type: "header", text: item });
      rows.push(...loose.get(item)!.map((n) => settingRow(ctx, n)));
      continue;
    }
    rows.push({ type: "header", text: item.meta.label + restart(item.path) });
    rows.push(...shown(item.fields).map((n) => settingRow(ctx, n)));
  }
  for (const section of ctx.sections) {
    const node = section.settings;
    rows.push({ type: "header", text: node.meta.label + restart(node.path) });
    rows.push(...shown(node.fields).map((n) => settingRow(ctx, n)));
  }
  return rows;
}

function leaves(nodes: readonly SettingNode[]): SettingNode[] {
  return shown(nodes).flatMap((n) =>
    n.kind === SettingKind.group ? leaves(n.fields) : [n],
  );
}

// Every setting whose name, key or help has the words, at any depth.
function foundRows(ctx: SettingsCtx, filter: string): SettingsRow[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const all = [
    ...leaves(coreSettings),
    ...ctx.sections.flatMap((s) => leaves(s.settings.fields)),
  ];
  return all
    .filter((n) => {
      const text =
        `${n.meta.label} ${n.path.join(".")} ${n.meta.help}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((n) => settingRow(ctx, n));
}

function entryRows(ctx: SettingsCtx, view: SettingsView): SettingsRow[] {
  const { node, path } = view;
  const value = currentAt(ctx, path);
  switch (node.kind) {
    case SettingKind.list: {
      const items = Array.isArray(value) ? value : [];
      return [
        ...items.map((item, i): SettingsRow => ({
          type: "entry",
          key: String(i),
          label: textOf(item),
          value: "",
          drill: false,
        })),
        { type: "add", label: "Add one" },
      ];
    }
    case SettingKind.pick: {
      const on = Array.isArray(value) ? value.map(String) : [];
      const choices = [
        ...node.choices,
        ...on.filter((v) => !node.choices.includes(v)),
      ];
      return [
        ...choices.map((choice): SettingsRow => ({
          type: "choice",
          choice,
          on: on.includes(choice),
        })),
        ...(node.meta.suggest
          ? [{ type: "add", label: "Type one" } as const]
          : []),
      ];
    }
    case SettingKind.map:
    case SettingKind.mapOfLists: {
      const entries = isRecord(value) ? Object.entries(value) : [];
      return [
        ...entries.map(([key, v]): SettingsRow => ({
          type: "entry",
          key,
          label: key,
          value: Array.isArray(v) ? v.join(", ") : textOf(v),
          drill: node.kind === SettingKind.mapOfLists,
        })),
        { type: "add", label: "Add one" },
      ];
    }
    case SettingKind.records: {
      const items = Array.isArray(value) ? value : [];
      return [
        ...items.map((item, i): SettingsRow => {
          const fields = isRecord(item) ? item : {};
          // In the schema's order: the first field names the entry.
          const set = node.fields
            .map(
              (f) =>
                [
                  f.path[f.path.length - 1],
                  fields[f.path[f.path.length - 1]],
                ] as const,
            )
            .filter(([, v]) => v !== undefined);
          const [first, ...rest] = set;
          return {
            type: "entry",
            key: String(i),
            label: first ? textOf(first[1]) : `#${i + 1}`,
            value: rest
              .map(
                ([k, v]) =>
                  `${k} ${Array.isArray(v) ? v.join(",") : textOf(v)}`,
              )
              .join(" · "),
            drill: true,
          };
        }),
        { type: "add", label: "Add one" },
      ];
    }
    case SettingKind.keys: {
      const bind = isRecord(value) ? value : {};
      return ctx.commands.map((c): SettingsRow => {
        const own = c.id in bind;
        const key = bind[c.id];
        return {
          type: "command",
          id: c.id,
          keys: own ? (key === null ? "(unbound)" : textOf(key)) : c.keys,
          desc: own ? `${c.desc} (default ${c.keys || "none"})` : c.desc,
          written: own,
        };
      });
    }
    case SettingKind.grants: {
      const grants = isRecord(value) ? value : {};
      return capabilityNames(ctx).map((capability) => ({
        type: "grant",
        capability,
        roles: GRANT_ROLES.map((role) => {
          const list = grants[role];
          return Array.isArray(list) && list.includes(capability);
        }),
      }));
    }
    case SettingKind.group:
      return shown(node.fields).map((n) =>
        settingRow(ctx, n, [...path, ...n.path.slice(node.path.length)]),
      );
    case SettingKind.toggle:
    case SettingKind.number:
    case SettingKind.text:
    case SettingKind.choice:
    case SettingKind.json:
      return [settingRow(ctx, node, path)];
  }
}

// A record's own fields, at the record's place in its list.
function recordRows(ctx: SettingsCtx, view: SettingsView): SettingsRow[] {
  return shown(view.node.fields).map((n) =>
    settingRow(ctx, n, [...view.path, n.path[n.path.length - 1]]),
  );
}

// A view is a record when its path runs one index past its records node.
export function isRecordView(view: SettingsView): boolean {
  return (
    view.node.kind === SettingKind.records &&
    view.path.length === view.node.path.length + 1
  );
}

export function settingsRows(
  ctx: SettingsCtx,
  view: SettingsView | null,
  filter = "",
): SettingsRow[] {
  if (!view) {
    return filter.trim() ? foundRows(ctx, filter) : rootRows(ctx);
  }
  return isRecordView(view) ? recordRows(ctx, view) : entryRows(ctx, view);
}

// The built-in capabilities and any config names, for the grants grid.
export function capabilityNames(ctx: SettingsCtx): string[] {
  const caps = ctx.config.capabilities;
  const granted = Object.values(caps.grants).flatMap((list) => list ?? []);
  return [
    ...new Set([
      ...Object.keys(CAPABILITIES),
      ...Object.keys(caps.servers),
      ...Object.keys(caps.tools),
      ...Object.keys(caps.plugins),
      ...Object.keys(caps.commands),
      ...granted,
    ]),
  ];
}

// A map of lists' one entry, as a list of its own.
export function entryList(node: SettingNode, key: string): SettingsView {
  return {
    node: {
      ...node,
      kind: SettingKind.list,
      fields: [],
      meta: { ...node.meta, label: `${node.meta.label}: ${key}` },
    },
    path: [...node.path, key],
  };
}

// The breadcrumb over a drilldown.
export function viewTitle(stack: readonly SettingsView[]): string {
  return [
    "Settings",
    ...stack.map((v) =>
      isRecordView(v)
        ? `#${Number(v.path[v.path.length - 1]) + 1}`
        : v.node.meta.label,
    ),
  ].join(" › ");
}

// A copy of `root` with the value at `path` replaced (undefined removes
// it), through lists as well as objects.
export function replaced(
  root: unknown,
  path: readonly string[],
  value: unknown,
): unknown {
  const [key, ...rest] = path;
  if (key === undefined) {
    return value;
  }
  if (Array.isArray(root)) {
    const next = [...root];
    const at = Number(key);
    const inner = rest.length ? replaced(root[at], rest, value) : value;
    if (inner === undefined) {
      next.splice(at, 1);
    } else {
      next[at] = inner;
    }
    return next;
  }
  const next: Record<string, unknown> = isRecord(root) ? { ...root } : {};
  const inner = rest.length ? replaced(next[key], rest, value) : value;
  if (inner === undefined) {
    delete next[key];
  } else {
    next[key] = inner;
  }
  return next;
}

// Where a write to `path` lands: a value inside a list is written with its
// whole list, since the file cannot hold half of one.
export function writeTarget(
  ctx: SettingsCtx,
  path: readonly string[],
  value: unknown,
): { path: readonly string[]; value: unknown } {
  for (let end = 1; end < path.length; end++) {
    const list = currentAt(ctx, path.slice(0, end));
    if (Array.isArray(list)) {
      return {
        path: path.slice(0, end),
        value: replaced(list, path.slice(end), value),
      };
    }
  }
  return { path, value };
}
