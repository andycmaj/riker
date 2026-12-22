import { expect, test } from "bun:test";
import { TURN_SCHEMA } from "@riker/core/agents";
import {
  looseAnswer,
  parseAnswer,
  strictSchema,
} from "@riker/harness-codex/schema";

test("every object is closed and every property required", () => {
  const strict = strictSchema(TURN_SCHEMA) as {
    required: string[];
    additionalProperties: boolean;
    properties: Record<string, { anyOf?: unknown[] }>;
  };
  expect(strict.additionalProperties).toBe(false);
  expect(strict.required).toEqual(["about", "did", "next", "state", "action"]);
});

test("an optional property may be null, and keeps its own shape", () => {
  const strict = strictSchema(TURN_SCHEMA) as {
    properties: Record<string, unknown>;
  };
  expect(strict.properties.about).toEqual(TURN_SCHEMA.properties.about);
  expect(strict.properties.action).toEqual({
    anyOf: [
      {
        ...TURN_SCHEMA.properties.action,
        required: ["kind", "text"],
        additionalProperties: false,
      },
      { type: "null" },
    ],
  });
});

test("Riker's schema is left as it was", () => {
  strictSchema(TURN_SCHEMA);
  expect("additionalProperties" in TURN_SCHEMA).toBe(false);
});

test("a null the strict schema allowed comes back out as a missing field", () => {
  expect(
    looseAnswer(
      { about: "a", did: "b", next: "c", state: "done", action: null },
      TURN_SCHEMA,
    ),
  ).toEqual({ about: "a", did: "b", next: "c", state: "done" });
});

test("an answer that is not a JSON object parses as no answer", () => {
  expect(parseAnswer("plain words", TURN_SCHEMA)).toBeNull();
  expect(parseAnswer("[1]", TURN_SCHEMA)).toBeNull();
  expect(parseAnswer('{"about":"x"}', TURN_SCHEMA)).toEqual({ about: "x" });
});
