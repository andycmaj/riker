import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import {
  ConfigUnreadable,
  configSection,
  configTrouble,
  CORE_KEYS,
  coreSettings,
  DEFAULT_CONFIG,
  fileConfig,
  fixedConfig,
  loadConfig,
  mergeConfig,
  needsRestart,
} from "../src/config";
import { paths } from "../src/paths";
import { SettingKind, settingProblem, undescribed } from "../src/settings";
import { freshHome } from "./support/helpers";

describe("config", () => {
  beforeEach(() => {
    freshHome();
  });

  test("triage noise defaults to today's gates, and a file's list replaces them", () => {
    expect(mergeConfig({}).triage.noise).toEqual(DEFAULT_CONFIG.triage.noise);
    const own = [{ reason: "digest", title: "digest" }];
    expect(mergeConfig({ triage: { noise: own } }).triage.noise).toEqual(own);
  });

  test("an edit to config.json is read on the next get", () => {
    const file = paths.config();
    const config = fileConfig();
    writeFileSync(file, JSON.stringify({ autostart: false }));
    utimesSync(file, 1_000, 1_000);
    expect(config.get().autostart).toBe(false);
    expect(config.get()).toBe(config.get());

    writeFileSync(
      file,
      JSON.stringify({ triage: { noise: [{ reason: "digest", body: "x" }] } }),
    );
    utimesSync(file, 2_000, 2_000);
    const next = config.get();
    expect(next.autostart).toBe(true);
    expect(next.triage.noise).toEqual([{ reason: "digest", body: "x" }]);
  });

  test("a save that does not parse keeps the last good config, and says why", () => {
    const file = paths.config();
    const config = fileConfig();
    writeFileSync(file, JSON.stringify({ maxActiveAgents: 9 }));
    utimesSync(file, 1_000, 1_000);
    expect(config.get().maxActiveAgents).toBe(9);
    expect(configTrouble()).toBeNull();

    let at = 2_000;
    for (const text of ['{ "maxActiveAgents": 3,', "null", "[]", ""]) {
      writeFileSync(file, text);
      utimesSync(file, at, at);
      at += 1_000;
      expect(config.get().maxActiveAgents).toBe(9);
      expect(configTrouble()).not.toBeNull();
    }
  });

  test("only settings read at start need a restart", () => {
    const was = mergeConfig({});
    expect(needsRestart(was, mergeConfig({}))).toEqual([]);
    expect(needsRestart(was, mergeConfig({ maxActiveAgents: 9 }))).toEqual([]);
    const polled = configSection(
      "slack",
      Schema.Struct({ x: Schema.Number }).annotate({
        setting: { label: "Slack", help: "", readAtStart: true },
      }),
      { x: 0 },
    );
    const later = mergeConfig({ theme: "mono", slack: { x: 1 } });
    expect(needsRestart(was, later)).toEqual(["theme"]);
    expect(needsRestart(was, later, [polled])).toEqual(["theme", "slack"]);
  });

  test("an update is written to the file and read back without a reload", () => {
    const config = fileConfig();
    const next = config.update((c) => ({ ...c, maxActiveAgents: 9 }));
    expect(config.get()).toBe(next);
    expect(
      JSON.parse(readFileSync(paths.config(), "utf8")).maxActiveAgents,
    ).toBe(9);
    expect(loadConfig().maxActiveAgents).toBe(9);
  });

  test("a missing file is the defaults", () => {
    expect(fileConfig().get()).toEqual(mergeConfig({}));
  });

  test("a fixed config never touches the file", () => {
    const config = fixedConfig();
    config.update((c) => ({ ...c, autostart: false }));
    expect(config.get().autostart).toBe(false);
    expect(loadConfig().autostart).toBe(true);
  });
});

describe("a plugin's section", () => {
  beforeEach(() => {
    freshHome();
  });

  const chat = configSection(
    "chatter",
    Schema.Struct({ enabled: Schema.Boolean, every: Schema.Number }),
    { enabled: true, every: 30 },
    (written, config) => ({
      enabled: written.enabled ?? true,
      every: written.every ?? (config.autostart ? 30 : 90),
    }),
  );

  test("is kept as written, and read whole through the section", () => {
    const config = mergeConfig({ chatter: { every: 5 } });
    expect(config.chatter).toEqual({ every: 5 });
    expect(chat.of(config)).toEqual({ enabled: true, every: 5 });
    expect(chat.of(mergeConfig({}))).toEqual({ enabled: true, every: 30 });
  });

  test("a default may follow another key", () => {
    expect(chat.of(mergeConfig({ autostart: false })).every).toBe(90);
  });

  test("an update writes back only what the owner wrote, not the defaults", () => {
    const source = fileConfig();
    source.update((c) => ({ ...c, chatter: { enabled: false } }));
    const file = JSON.parse(readFileSync(paths.config(), "utf8")) as Record<
      string,
      unknown
    >;
    expect(file.chatter).toEqual({ enabled: false });
    expect(chat.of(source.get())).toEqual({ enabled: false, every: 30 });
  });

  test("a plugin may not take a key core or another plugin holds", () => {
    expect(CORE_KEYS.has("repos")).toBe(true);
    expect(CORE_KEYS.has("chatter")).toBe(false);
  });
});

describe("keys that moved", () => {
  test("github.repos and github.reviewTeams are read into repos and triage, and leave GitHub's section", () => {
    const config = mergeConfig({
      github: {
        pollSeconds: 30,
        repos: { "a/b": "/w/b" },
        reviewTeams: ["acme/web"],
      },
    } as never);
    expect(config.repos).toEqual({ "a/b": "/w/b" });
    expect(config.triage.reviewTeams).toEqual(["acme/web"]);
    expect(config.github).toEqual({ pollSeconds: 30 });
  });

  test("the new keys win over the old ones", () => {
    const config = mergeConfig({
      repos: { "a/b": "/new" },
      triage: { reviewTeams: ["new"] },
      github: { repos: { "a/b": "/old", "c/d": "/w/d" }, reviewTeams: ["old"] },
    } as never);
    expect(config.repos).toEqual({ "a/b": "/new", "c/d": "/w/d" });
    expect(config.triage.reviewTeams).toEqual(["new"]);
  });
});

describe("one setting written at a time", () => {
  beforeEach(() => {
    freshHome();
  });

  const fileNow = () =>
    JSON.parse(readFileSync(paths.config(), "utf8")) as Record<string, unknown>;

  test("only the key changed is written: defaults stay out and keys Riker does not know stay in", () => {
    writeFileSync(
      paths.config(),
      JSON.stringify({ someday: { x: 1 }, brain: { agentModel: "opus" } }),
    );
    const source = fileConfig();
    const now = source.set(["brain", "triageModel"], "sonnet");
    expect(fileNow()).toEqual({
      someday: { x: 1 },
      brain: { agentModel: "opus", triageModel: "sonnet" },
    });
    expect(now.brain.triageModel).toBe("sonnet");
    expect(now.maxActiveAgents).toBe(DEFAULT_CONFIG.maxActiveAgents);
    expect(source.get()).toBe(now);
  });

  test("a reset removes the key, and a parent it leaves empty, so it follows its default", () => {
    writeFileSync(
      paths.config(),
      JSON.stringify({ theme: "mono", brain: { agentModel: "opus" } }),
    );
    const source = fileConfig();
    source.set(["brain", "agentModel"], undefined);
    expect(fileNow()).toEqual({ theme: "mono" });
    expect(source.get().brain.agentModel).toBe(DEFAULT_CONFIG.brain.agentModel);
    expect(source.written()).toEqual({ raw: { theme: "mono" } });
  });

  test("a file that does not parse is refused and left as it was", () => {
    const broken = '{ "theme": "mono",';
    writeFileSync(paths.config(), broken);
    const source = fileConfig();
    expect("trouble" in source.written()).toBe(true);
    expect(() => source.set(["theme"], "default")).toThrow(ConfigUnreadable);
    expect(readFileSync(paths.config(), "utf8")).toBe(broken);
  });

  test("a write moves older spellings to their new keys, so a repo removed stays removed", () => {
    writeFileSync(
      paths.config(),
      JSON.stringify({
        github: { pollSeconds: 30, repos: { "a/b": "/w/b", "c/d": "/w/d" } },
      }),
    );
    const source = fileConfig();
    expect(source.get().repos).toEqual({ "a/b": "/w/b", "c/d": "/w/d" });
    source.set(["repos", "a/b"], undefined);
    expect(fileNow()).toEqual({
      github: { pollSeconds: 30 },
      repos: { "c/d": "/w/d" },
    });
    expect(source.get().repos).toEqual({ "c/d": "/w/d" });
  });

  test("in memory, a set is kept apart as written and a reset goes back to the default", () => {
    const source = fixedConfig();
    source.set(["spend", "dailyUsd"], 5);
    expect(source.get().spend).toEqual({ capEnabled: true, dailyUsd: 5 });
    expect(source.written()).toEqual({ raw: { spend: { dailyUsd: 5 } } });
    source.set(["spend", "dailyUsd"], undefined);
    expect(source.get().spend.dailyUsd).toBe(DEFAULT_CONFIG.spend.dailyUsd);
    expect(source.written()).toEqual({ raw: {} });
  });
});

describe("the settings' description", () => {
  test("every core key has a label and help", () => {
    expect(undescribed(coreSettings)).toEqual([]);
    expect(coreSettings.map((n) => n.path[0]).sort()).toEqual(
      [...CORE_KEYS].sort(),
    );
  });

  test("every key DEFAULT_CONFIG holds is a described one", () => {
    const described = new Set(coreSettings.map((n) => n.path[0]));
    expect(
      Object.keys(DEFAULT_CONFIG).filter((k) => !described.has(k)),
    ).toEqual([]);
  });

  test("a value is checked against its setting before it is written", () => {
    const agents = coreSettings.find((n) => n.path[0] === "maxActiveAgents")!;
    expect(settingProblem(agents.ast, 3)).toBeNull();
    expect(settingProblem(agents.ast, 0)).toContain(
      "greater than or equal to 1",
    );
    const theme = coreSettings.find((n) => n.path[0] === "theme")!;
    expect(theme.kind).toBe(SettingKind.choice);
    expect(settingProblem(theme.ast, "neon")).not.toBeNull();
  });

  test("a key added without a label and help is named", () => {
    const loose = configSection(
      "loose",
      Schema.Struct({
        told: Schema.Boolean.annotate({
          setting: { label: "Told", help: "h" },
        }),
        forgot: Schema.Number,
      }),
      { told: true, forgot: 1 },
    );
    expect(undescribed(loose.settings.fields)).toEqual(["loose.forgot"]);
  });
});
