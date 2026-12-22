// Riker's own Codex home: a CODEX_HOME under RIKER_HOME, so the owner's
// ~/.codex config, hooks and thread history never reach a headless turn, and
// Riker's threads never land in the owner's `codex resume`. Riker never
// installs Codex; `riker configure codex` writes this home's config.toml and
// signs it in once (client.ts) with the codex already on the machine.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@riker/core/paths";

export const CODEX_BIN = "codex";

// Hooks would run the owner's commands on every turn (a Stop hook can hold a
// turn for days); apps, plugins and memories add tools and context Riker did
// not grant. Analytics stays off as app-server's default.
export const CODEX_CONFIG = `# Written by riker configure codex: Riker's headless Codex runs under this
# home. Rewritten when Riker's version of it changes.

[features]
hooks = false
apps = false
plugins = false
memories = false

[analytics]
enabled = false
`;

export function codexHome(): string {
  return join(paths.home(), "codex");
}

export function codexConfigPath(): string {
  return join(codexHome(), "config.toml");
}

export const ConfigState = {
  missing: "missing",
  stale: "stale",
  current: "current",
} as const;
export type ConfigState = (typeof ConfigState)[keyof typeof ConfigState];

export function configState(): ConfigState {
  const path = codexConfigPath();
  if (!existsSync(path)) {
    return ConfigState.missing;
  }
  return readFileSync(path, "utf8") === CODEX_CONFIG
    ? ConfigState.current
    : ConfigState.stale;
}

export function writeConfig(): string {
  mkdirSync(codexHome(), { recursive: true });
  writeFileSync(codexConfigPath(), CODEX_CONFIG);
  return codexConfigPath();
}

// The environment every codex Riker starts gets. The Slack token stays with
// Riker, as it does for claude.
export function codexEnv(
  extra: Record<string, string> = {},
  home = codexHome(),
): Record<string, string | undefined> {
  const { TMUX_PANE: _, SLACK_TOKEN: _token, ...env } = process.env;
  return { ...env, ...extra, CODEX_HOME: home };
}
