import { beforeEach, expect, test } from "bun:test";
import { handleDone } from "@riker/core/hooks";
import { Drafts } from "@riker/core/outbound";
import { pluginsNow } from "@riker/core/plugins";
import type { Store } from "@riker/core/store";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import { testSeams } from "@riker/core/test/support/seams";
import { Kind } from "@riker/core/types";
import { rikerPlugins } from "../src/plugins";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
});

// riker-tools builds a hook's `done --reply` draft through this same list.
test("a real Riker's plugins draft a coding agent's reply on its thread", () => {
  const t = store.createTask({
    title: "BOM",
    kind: Kind.coding,
    channel: "github",
  });
  const m = store.insertMessage({
    channel: "github",
    externalId: "gh:1",
    threadKey: "github:a/b#201",
    author: "marcus",
    authorName: "marcus",
    title: "",
    body: "CSV import fails on a BOM",
    receivedAt: NOW.toISOString(),
    meta: { repo: "a/b", number: 201, type: "Issue" },
  })!;
  store.fileMessage(m.id, "coding", "", t.id);
  const plugins = pluginsNow(rikerPlugins(), {
    config: testConfig(),
    store,
    seams: testSeams(),
  });
  const drafts = Drafts.of(plugins.parts);
  handleDone(
    store,
    { taskId: t.id, sessionId: "s1" },
    { summary: "fixed", reply: "Fixed in #219.", close: "issue" },
    drafts,
  );
  plugins.close();
  const pending = store.pendingAction(t.id)!;
  expect(drafts.describe(pending.action)).toBe(
    "GitHub comment + close issue on a/b#201",
  );
  expect(drafts.text(pending.action)).toBe("Fixed in #219.");
});
