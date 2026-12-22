// The connector tools a headless call is shown. claude.ai connectors load
// whole: one grant (slack.read) brings every tool of every connector the
// account has, about 130 schemas and 100k+ tokens, though the call may run
// only the few its allow list names (dontAsk denies the rest). That context
// is written to the prompt cache before the first word, about 8s on a new
// session, and it put Home past chat.homeMaxTokens on its first turn, so
// every turn started a new session.
//
// A deny rule takes a tool out of what the model sees, but only by its exact
// name (a server-wide deny would take the granted reads too). The names come
// from each call's init line, kept here as they are seen; a call that wants
// connectors denies every known one its allow list does not name. A connector
// added on claude.ai shows in full once, then is known.

import type { Store } from "@riker/core/store";

const KEY = "mcp.tools";

export function knownMcpTools(store: Store): string[] {
  const raw = store.kvGet(KEY);
  if (!raw) {
    return [];
  }
  try {
    const names: unknown = JSON.parse(raw);
    return Array.isArray(names)
      ? names.filter((n): n is string => typeof n === "string")
      : [];
  } catch {
    return [];
  }
}

// What an init line listed, added to what is known. Never forgets a name: a
// call that denied it does not list it, and denying a gone tool is harmless.
export function learnMcpTools(store: Store, tools: readonly string[]): void {
  const known = new Set(knownMcpTools(store));
  const before = known.size;
  for (const tool of tools) {
    if (tool.startsWith("mcp__")) {
      known.add(tool);
    }
  }
  if (known.size !== before) {
    store.kvSet(KEY, JSON.stringify([...known].sort()));
  }
}

// The known connector tools `allow` does not name, which the call denies so
// the model never sees them. Sorted, so the command line is stable.
export function unusedMcpTools(
  store: Store,
  allow: readonly string[] = [],
): string[] {
  const granted = new Set(allow.filter((rule) => rule.startsWith("mcp__")));
  return knownMcpTools(store)
    .filter((tool) => !granted.has(tool))
    .sort();
}
