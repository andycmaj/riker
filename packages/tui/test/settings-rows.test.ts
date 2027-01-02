import { expect, test } from "bun:test";
import { mergeConfig } from "@riker/core/config";
import { SettingKind, undescribed } from "@riker/core/settings";
import { rikerPlugins } from "../src/plugins";
import {
  replaced,
  settingsRows,
  writeTarget,
  type SettingsCtx,
  type SettingsRow,
} from "../src/settings-rows";

const sections = rikerPlugins().flatMap((p) => p.config ?? []);

const ctx = (written: Record<string, unknown> = {}): SettingsCtx => ({
  config: mergeConfig(written),
  written,
  sections,
  commands: [{ id: "ingest.poll", keys: "r,p", desc: "check now" }],
});

const settingAt = (rows: SettingsRow[], path: string) =>
  rows.find((r) => r.type === "setting" && r.path.join(".") === path);

test("every key of every plugin section has a label and help", () => {
  expect(sections.map((s) => s.key).sort()).toEqual([
    "github",
    "remote",
    "slack",
  ]);
  for (const s of sections) {
    expect(undescribed(s.settings.fields)).toEqual([]);
  }
});

test("the top lists core's groups, then each plugin's, and marks what the file sets", () => {
  const rows = settingsRows(ctx({ github: { pollSeconds: 30 } }), null);
  const headers = rows.flatMap((r) => (r.type === "header" ? [r.text] : []));
  expect(headers.slice(0, 3)).toEqual(["Agents", "Models", "Runtime"]);
  expect(headers).toContain("Keys  (restart to apply)");
  expect(headers.slice(-3)).toEqual([
    "GitHub  (restart to apply)",
    "Slack  (restart to apply)",
    "Slack remote  (restart to apply)",
  ]);
  expect(settingAt(rows, "github.pollSeconds")).toMatchObject({
    value: "30",
    written: true,
  });
  expect(settingAt(rows, "github.mergeMethod")).toMatchObject({
    value: "squash",
    written: false,
  });
  expect(settingAt(rows, "slack.token")).toMatchObject({ value: "(not set)" });
});

test("a secret shows masked", () => {
  const rows = settingsRows(
    ctx({ slack: { token: "xoxp-1234567890abcd" } }),
    null,
  );
  expect(settingAt(rows, "slack.token")).toMatchObject({
    value: "set (…abcd)",
  });
});

test("a record list drills to its entries, and an entry to its fields", () => {
  const c = ctx();
  const noise = settingAt(settingsRows(c, null), "triage.noise");
  expect(noise).toMatchObject({ drill: true });
  if (noise?.type !== "setting") {
    throw new Error("no noise row");
  }
  expect(noise.node.kind).toBe(SettingKind.records);
  const entries = settingsRows(c, { node: noise.node, path: noise.path });
  expect(entries[0]).toMatchObject({
    type: "entry",
    label: "a bot wrote it",
    value: "author \\[bot\\]$|^dependabot|^github-actions",
  });
  expect(entries.at(-1)).toMatchObject({ type: "add" });
  const fields = settingsRows(c, {
    node: noise.node,
    path: [...noise.path, "1"],
  });
  expect(settingAt(fields, "triage.noise.1.githubReason")).toMatchObject({
    value: "ci_activity",
  });
});

test("a value inside a list is written with its whole list", () => {
  const c = ctx();
  const target = writeTarget(c, ["triage", "noise", "1", "reason"], "CI");
  expect(target.path).toEqual(["triage", "noise"]);
  expect((target.value as { reason: string }[])[1].reason).toBe("CI");
  expect(writeTarget(c, ["brain", "agentModel"], "opus")).toEqual({
    path: ["brain", "agentModel"],
    value: "opus",
  });
  expect(replaced(["a", "b", "c"], ["1"], undefined)).toEqual(["a", "c"]);
  expect(replaced({ a: { b: 1, c: 2 } }, ["a", "b"], undefined)).toEqual({
    a: { c: 2 },
  });
});

test("the keys list shows each command's key, and an override over its default", () => {
  const c = ctx({ keys: { bind: { "ingest.poll": "F5" } } });
  const keys = settingAt(settingsRows(c, null), "keys.bind");
  if (keys?.type !== "setting") {
    throw new Error("no keys row");
  }
  expect(settingsRows(c, { node: keys.node, path: keys.path })).toEqual([
    {
      type: "command",
      id: "ingest.poll",
      keys: "F5",
      desc: "check now (default r,p)",
      written: true,
    },
  ]);
});

test("the filter finds a setting by its help, nested or a plugin's", () => {
  const found = settingsRows(ctx(), null, "merge method");
  expect(found.map((r) => r.type === "setting" && r.path.join("."))).toEqual([
    "github.mergeMethod",
  ]);
  expect(
    settingsRows(ctx(), null, "escalate").map(
      (r) => r.type === "setting" && r.path.join("."),
    ),
  ).toEqual(["triage.escalate.github", "triage.escalate.slack"]);
  expect(
    settingsRows(ctx(), null, "direct message").map(
      (r) => r.type === "setting" && r.path.join("."),
    ),
  ).toEqual(["triage.escalate.slack"]);
});
