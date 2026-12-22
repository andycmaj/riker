// A Riker answer schema as Codex will take it. Codex sends `outputSchema` as
// an OpenAI strict schema, which refuses one with an optional property or
// without `additionalProperties: false` on every object (the turn fails).
// So every property becomes required and an optional one may be null; the
// answer then has those nulls taken back out, so it reads as Claude's would.

type Schema = Record<string, unknown>;

function isObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function strictSchema(schema: unknown): unknown {
  if (!isObject(schema)) {
    return schema;
  }
  const out: Schema = { ...schema };
  if (isObject(schema.items)) {
    out.items = strictSchema(schema.items);
  }
  if (isObject(schema.properties)) {
    const required = new Set(
      Array.isArray(schema.required) ? (schema.required as string[]) : [],
    );
    const properties: Schema = {};
    for (const [key, prop] of Object.entries(schema.properties)) {
      const strict = strictSchema(prop);
      properties[key] = required.has(key)
        ? strict
        : { anyOf: [strict, { type: "null" }] };
    }
    out.properties = properties;
    out.required = Object.keys(properties);
    out.additionalProperties = false;
  }
  return out;
}

// The answer with the nulls strictSchema allowed removed, where the
// original schema left the property optional.
export function looseAnswer(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value) && isObject(schema)) {
    return value.map((v) => looseAnswer(v, schema.items));
  }
  if (!isObject(value) || !isObject(schema) || !isObject(schema.properties)) {
    return value;
  }
  const required = new Set(
    Array.isArray(schema.required) ? (schema.required as string[]) : [],
  );
  const out: Schema = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null && !required.has(key)) {
      continue;
    }
    out[key] = looseAnswer(v, schema.properties[key]);
  }
  return out;
}

// The final message as the schema's answer, or null when it does not parse
// as an object: the caller then takes the plain text, as with Claude.
export function parseAnswer(text: string, schema: unknown): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? looseAnswer(value, schema) : null;
  } catch {
    return null;
  }
}
