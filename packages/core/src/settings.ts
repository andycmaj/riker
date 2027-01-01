// What each setting in config.json is, for the owner: its label, a line of
// help, how it is edited. It rides on the schema a key is declared with (a
// `setting` annotation), so the type, the check on a value and the
// description are one thing, and the Settings modal is built by walking the
// schema: core's (config.ts) and each plugin section's. A key declared
// without one is named by `undescribed`, which a test holds at none.

import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

export const SettingKind = {
  toggle: "toggle",
  number: "number",
  text: "text",
  // One of a fixed few.
  choice: "choice",
  // Strings, in order.
  list: "list",
  // Some of a fixed few (or typed, with `suggest`).
  pick: "pick",
  // Name to a text or a number.
  map: "map",
  // Name to a list of strings.
  mapOfLists: "mapOfLists",
  // A list of small forms, each its fields (noise rules).
  records: "records",
  // A struct: its fields, one level down.
  group: "group",
  // Command id to key: the TUI knows the commands and their defaults.
  keys: "keys",
  // Role to capabilities: a grid.
  grants: "grants",
  // Edited as JSON in $EDITOR.
  json: "json",
} as const;
export type SettingKind = (typeof SettingKind)[keyof typeof SettingKind];

export interface SettingMeta {
  label: string;
  help: string;
  // Inferred from the schema unless given (keys, grants, json).
  kind?: SettingKind;
  // Read once at start: a change is in full use after a restart.
  readAtStart?: boolean;
  // Shown masked (a token).
  secret?: boolean;
  // Values offered besides typing one (models, efforts, reasons).
  suggest?: readonly string[];
  // What an optional key means when the file leaves it out.
  unset?: string;
  // The header a top-level key that is not a struct is listed under.
  group?: string;
  // Kept for an older file, never offered (keys.goTo).
  hidden?: boolean;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly setting?: SettingMeta | undefined;
    }
  }
}

export interface SettingNode {
  path: readonly string[];
  meta: SettingMeta;
  kind: SettingKind;
  optional: boolean;
  // A group's fields, or one record's (records).
  fields: SettingNode[];
  // The values a choice or a pick takes.
  choices: readonly string[];
  // A list's, a map's or a record list's one entry: checks it alone.
  item: SchemaAST.AST | null;
  ast: SchemaAST.AST;
}

const MISSING: SettingMeta = { label: "", help: "" };

function literals(ast: SchemaAST.AST): string[] | null {
  if (SchemaAST.isLiteral(ast)) {
    return [String(ast.literal)];
  }
  if (
    SchemaAST.isUnion(ast) &&
    ast.types.every((t) => SchemaAST.isLiteral(t))
  ) {
    return ast.types.map((t) => String(SchemaAST.isLiteral(t) && t.literal));
  }
  return null;
}

function scalar(ast: SchemaAST.AST): boolean {
  return (
    SchemaAST.isString(ast) || SchemaAST.isNumber(ast) || literals(ast) !== null
  );
}

function kindOf(ast: SchemaAST.AST): SettingKind {
  if (SchemaAST.isBoolean(ast)) {
    return SettingKind.toggle;
  }
  if (SchemaAST.isNumber(ast)) {
    return SettingKind.number;
  }
  if (SchemaAST.isString(ast)) {
    return SettingKind.text;
  }
  if (literals(ast)) {
    return SettingKind.choice;
  }
  if (SchemaAST.isArrays(ast) && ast.rest[0]) {
    const item = ast.rest[0];
    if (SchemaAST.isString(item)) {
      return SettingKind.list;
    }
    if (literals(item)) {
      return SettingKind.pick;
    }
    if (SchemaAST.isObjects(item) && item.propertySignatures.length) {
      return SettingKind.records;
    }
  }
  if (SchemaAST.isObjects(ast)) {
    if (ast.propertySignatures.length) {
      return SettingKind.group;
    }
    const value = ast.indexSignatures[0]?.type;
    if (value && scalar(value)) {
      return SettingKind.map;
    }
    if (
      value &&
      SchemaAST.isArrays(value) &&
      value.rest[0] &&
      SchemaAST.isString(value.rest[0])
    ) {
      return SettingKind.mapOfLists;
    }
  }
  return SettingKind.json;
}

function itemOf(ast: SchemaAST.AST): SchemaAST.AST | null {
  if (SchemaAST.isArrays(ast)) {
    return ast.rest[0] ?? null;
  }
  if (SchemaAST.isObjects(ast) && !ast.propertySignatures.length) {
    return ast.indexSignatures[0]?.type ?? null;
  }
  return null;
}

function nodeOf(ast: SchemaAST.AST, path: readonly string[]): SettingNode {
  const meta = SchemaAST.resolve(ast)?.setting ?? MISSING;
  const kind = meta.kind ?? kindOf(ast);
  const item = itemOf(ast);
  const fieldsAst =
    kind === SettingKind.records && item
      ? item
      : kind === SettingKind.group || kind === SettingKind.grants
        ? ast
        : null;
  return {
    path,
    meta,
    kind,
    optional: SchemaAST.isOptional(ast),
    fields: fieldsAst ? describeAst(fieldsAst, path) : [],
    choices:
      literals(ast) ??
      (item ? literals(item) : null) ??
      (meta.suggest ? [...meta.suggest] : []),
    item,
    ast,
  };
}

function describeAst(
  ast: SchemaAST.AST,
  path: readonly string[],
): SettingNode[] {
  if (!SchemaAST.isObjects(ast)) {
    return [];
  }
  return ast.propertySignatures.map((p) =>
    nodeOf(p.type, [...path, String(p.name)]),
  );
}

// Every key of a struct schema, as the modal lists it.
export function describe(
  schema: Schema.Top,
  path: readonly string[] = [],
): SettingNode[] {
  return describeAst(schema.ast, path);
}

// Keys declared without a label and help: a new setting someone forgot to
// describe.
export function undescribed(nodes: readonly SettingNode[]): string[] {
  return nodes.flatMap((n) => [
    ...(n.meta === MISSING ? [n.path.join(".")] : []),
    ...undescribed(n.fields),
  ]);
}

// Why a value cannot be written to this setting, or null when it can.
export function settingProblem(
  ast: SchemaAST.AST,
  value: unknown,
): string | null {
  const decoded = Schema.decodeUnknownExit(
    Schema.make<Schema.Codec<unknown>>(SchemaAST.toType(ast)),
  )(value);
  if (Exit.isSuccess(decoded)) {
    return null;
  }
  const err = Cause.squash(decoded.cause);
  return err instanceof Error ? err.message : String(err);
}

// ── paths into a config value, or into the file as written ─────────────

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function valueAt(root: unknown, path: readonly string[]): unknown {
  let at: unknown = root;
  for (const key of path) {
    if (!isRecord(at) && !Array.isArray(at)) {
      return undefined;
    }
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

export function hasPath(root: unknown, path: readonly string[]): boolean {
  return valueAt(root, path) !== undefined;
}

// A copy of `root` with the value at `path` replaced, or removed when it is
// undefined. A parent left empty by a removal goes too, so a reset leaves no
// `"brain": {}` behind.
export function withValue(
  root: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [key, ...rest] = path;
  if (key === undefined) {
    return root;
  }
  const next = { ...root };
  if (rest.length === 0) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    return next;
  }
  const child = isRecord(root[key]) ? root[key] : {};
  const changed = withValue(child, rest, value);
  if (value === undefined && Object.keys(changed).length === 0) {
    delete next[key];
  } else {
    next[key] = changed;
  }
  return next;
}

// ── how a value reads in one line ──────────────────────────────────────

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

function masked(text: string): string {
  return text.length > 8 ? `set (…${text.slice(-4)})` : "set";
}

export function showValue(node: SettingNode, value: unknown): string {
  if (value === undefined) {
    return node.meta.unset ?? "(not set)";
  }
  if (node.meta.secret && typeof value === "string") {
    return masked(value);
  }
  switch (node.kind) {
    case SettingKind.toggle:
      return value ? "on" : "off";
    case SettingKind.list:
    case SettingKind.pick:
      return Array.isArray(value)
        ? value.length
          ? value.join(", ")
          : "(none)"
        : JSON.stringify(value);
    case SettingKind.records:
      return Array.isArray(value)
        ? count(value.length, "entry", "entries")
        : "";
    case SettingKind.map:
    case SettingKind.mapOfLists:
      return isRecord(value)
        ? Object.keys(value).length
          ? Object.keys(value).join(", ")
          : "(none)"
        : "";
    case SettingKind.keys:
      return isRecord(value) ? count(Object.keys(value).length, "change") : "";
    case SettingKind.grants:
      return isRecord(value)
        ? Object.entries(value)
            .filter(([, caps]) => Array.isArray(caps) && caps.length)
            .map(([role, caps]) => `${role}: ${(caps as string[]).join(", ")}`)
            .join(" · ") || "(none)"
        : "";
    case SettingKind.group:
      return "";
    case SettingKind.json:
    case SettingKind.number:
    case SettingKind.text:
    case SettingKind.choice:
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}
