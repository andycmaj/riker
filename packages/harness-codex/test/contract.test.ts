// protocol.ts's CONTRACT against the schema the installed codex generates.
// Skipped where no codex is on PATH; a new codex that drops or renames
// anything Riker relies on fails here rather than in a turn.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT } from "@riker/harness-codex/protocol";

const codex = Bun.which("codex");

interface Schema {
  properties?: Record<string, unknown>;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  enum?: string[];
  $ref?: string;
}

function generate(): string {
  const out = mkdtempSync(join(tmpdir(), "codex-schema-"));
  const run = Bun.spawnSync(
    [
      codex!,
      "app-server",
      "generate-json-schema",
      "--experimental",
      "--out",
      out,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if (run.exitCode !== 0) {
    throw new Error(`generate-json-schema: ${run.stderr.toString()}`);
  }
  return out;
}

// Every property a schema can carry, through its unions and its local
// $refs (a type may hand its fields to a definition of its own).
function propertiesOf(
  schema: Schema | undefined,
  defs: Record<string, Schema>,
  seen = new Set<string>(),
): string[] {
  if (!schema) {
    return [];
  }
  const ref = schema.$ref?.replace("#/definitions/", "");
  const target = ref && !seen.has(ref) ? defs[ref] : undefined;
  if (ref) {
    seen.add(ref);
  }
  return [
    ...Object.keys(schema.properties ?? {}),
    ...propertiesOf(target, defs, seen),
    ...[
      ...(schema.oneOf ?? []),
      ...(schema.anyOf ?? []),
      ...(schema.allOf ?? []),
    ].flatMap((s) => propertiesOf(s, defs, seen)),
  ];
}

function methodsOf(schema: Schema): string[] {
  return (schema.oneOf ?? []).flatMap((variant) => {
    const method = variant.properties?.method as Schema | undefined;
    return method?.enum ?? [];
  });
}

describe.skipIf(!codex)("the installed codex's protocol", () => {
  const out = codex ? generate() : "";
  const read = (name: string) =>
    JSON.parse(readFileSync(join(out, name), "utf8")) as {
      definitions?: Record<string, Schema>;
    } & Schema;

  for (const [union, methods] of Object.entries(CONTRACT.methods)) {
    test(`${union} has every method Riker uses`, () => {
      const have = methodsOf(read(`${union}.json`));
      expect(methods.filter((m) => !have.includes(m))).toEqual([]);
    });
  }

  test("every type Riker reads has the fields it reads", () => {
    const defs = read("codex_app_server_protocol.v2.schemas.json").definitions!;
    const top = read("codex_app_server_protocol.schemas.json").definitions!;
    const all = { ...top, ...defs };
    const missing = Object.entries(CONTRACT.fields).flatMap(
      ([type, fields]) => {
        const have = propertiesOf(all[type], all);
        return fields
          .filter((f) => !have.includes(f))
          .map((f) => `${type}.${f}`);
      },
    );
    expect(missing).toEqual([]);
  });
});
