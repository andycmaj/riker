// The plugins a real Riker runs, in one list: the TUI's engine and
// riker-tools (a hook's `done --reply` builds its draft through them) read
// the same one. No Solid here, so riker-tools loads it plain.

import { codexRuntimes } from "@riker/harness-codex";
import { routeRuntimes, type AgentRuntime } from "@riker/core/brain";
import { claudeRuntime } from "@riker/harness-claude";
import type { RikerPlugin } from "@riker/core/plugins";
import { githubPlugin } from "@riker/github";
import { slackPlugin } from "@riker/slack";
import { triagePlugin } from "@riker/triage";

// The brain the TUI and riker-tools think with: claude, and Codex for a
// task set to it (the runtime move, config.runtime).
export function rikerBrain(): AgentRuntime {
  return routeRuntimes(claudeRuntime, codexRuntimes());
}

export function rikerPlugins(): RikerPlugin[] {
  return [triagePlugin(), githubPlugin(), slackPlugin()];
}
