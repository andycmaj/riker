import { beforeEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome } from "@riker/core/test/support/helpers";
import {
  CODEX_CONFIG,
  codexConfigPath,
  codexEnv,
  codexHome,
  ConfigState,
  configState,
  writeConfig,
} from "@riker/harness-codex/home";
import { signInState } from "@riker/harness-codex/client";

beforeEach(() => {
  freshHome();
});

test("Riker's Codex home lives under its own home", () => {
  expect(codexHome()).toBe(join(process.env.RIKER_HOME!, "codex"));
});

test("the config is missing, then current once written, stale once edited", () => {
  expect(configState()).toBe(ConfigState.missing);
  writeConfig();
  expect(configState()).toBe(ConfigState.current);
  writeFileSync(codexConfigPath(), `${CODEX_CONFIG}\nmodel = "x"\n`);
  expect(configState()).toBe(ConfigState.stale);
});

test("the config turns off hooks, apps, plugins and memories", () => {
  for (const line of [
    "hooks = false",
    "apps = false",
    "plugins = false",
    "memories = false",
  ]) {
    expect(CODEX_CONFIG).toContain(line);
  }
});

test("codex runs with Riker's CODEX_HOME and without the Slack token", () => {
  process.env.SLACK_TOKEN = "xoxp-secret";
  try {
    const env = codexEnv({ EXTRA: "1" });
    expect(env.CODEX_HOME).toBe(codexHome());
    expect(env.SLACK_TOKEN).toBeUndefined();
    expect(env.EXTRA).toBe("1");
  } finally {
    delete process.env.SLACK_TOKEN;
  }
});

test("sign-in state reads codex login status under Riker's home", async () => {
  const bin = join(process.env.RIKER_HOME!, "fake-codex");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$CODEX_HOME" = "${codexHome()}" ]; then echo "Logged in using ChatGPT"; exit 0; fi\necho "Not logged in"; exit 1\n`,
  );
  chmodSync(bin, 0o755);
  expect(await signInState(bin)).toEqual({
    signedIn: true,
    says: "Logged in using ChatGPT",
  });
});

test("a missing codex reads as not signed in, with why", async () => {
  const state = await signInState("/nonexistent/codex");
  expect(state.signedIn).toBe(false);
  expect(state.says).toContain("/nonexistent/codex not found");
});
