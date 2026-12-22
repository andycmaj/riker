// Codex as a second runtime: Riker's own Codex home (home.ts), the one door
// to codex (client.ts) and the runtime that thinks a Thought on it
// (runtime.ts). Core knows none of it: an entry point hands codexRuntimes()
// to core's routeRuntimes, beside claude, as its brain.

import type { AgentRuntime } from "@riker/core/brain";
import {
  CODEX_RUNTIME,
  codexRuntime,
  type CodexRuntimeOptions,
} from "./runtime";

export { CODEX_RUNTIME, codexRuntime };

export function codexRuntimes(
  options: CodexRuntimeOptions = {},
): Record<string, AgentRuntime> {
  return { [CODEX_RUNTIME]: codexRuntime(options) };
}
