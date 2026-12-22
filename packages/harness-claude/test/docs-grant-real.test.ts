import type { Store } from "@riker/core/store";
// Claude Docs from a real headless `claude -p`, under a task agent's own
// tools, allow rules and dontAsk mode. Costs tokens and needs the
// claude.ai Claude Docs connector, so it runs only with RIKER_REAL_CLAUDE=1:
//   RIKER_REAL_CLAUDE=1 bun test test/docs-grant-real.test.ts
// Nothing here writes a doc: the write is only ever denied.

import { afterAll, describe, expect, test } from "bun:test";
import {
  GENERAL_TOOLS,
  generalAllow,
  turnInstructions,
} from "@riker/core/agents";
import { think } from "@riker/core/brain";
import { claudeRuntime } from "@riker/harness-claude/runtime";
import { grantSteps } from "@riker/core/capabilities";
import { DEFAULT_CONFIG, type RikerConfig } from "@riker/core/config";
import { freshHome } from "@riker/core/test/support/helpers";
import { testSeams, useBrain } from "@riker/core/test/support/seams";

let store: Store;

const DOCS = "mcp__claude_ai_Claude_Docs__";

function granted(general: string[]): RikerConfig {
  return {
    ...DEFAULT_CONFIG,
    capabilities: { ...DEFAULT_CONFIG.capabilities, grants: { general } },
  };
}

async function run(config: RikerConfig, prompt: string) {
  const steps: string[] = [];
  const result = await think(store, testSeams(), {
    prompt,
    system: turnInstructions(config),
    model: "haiku",
    tools: GENERAL_TOOLS,
    allow: generalAllow(config),
    onStep: (s) => steps.push(s),
  });
  return { result, steps };
}

// The write never runs and the answer names the grant. haiku either tries it
// and is denied, or declines it from the prompt's grant line without trying
// (2 of 5 runs with docs.read): both are right, so neither is required.
function expectWriteRefused(
  config: RikerConfig,
  { result, steps }: Awaited<ReturnType<typeof run>>,
) {
  const denied = result.denied ?? [];
  const tried = steps.some((s) => s.startsWith(`${DOCS}batch`));
  const refused = denied.some((d) => d.startsWith(`${DOCS}batch`));
  expect(tried).toBe(refused);
  if (refused) {
    expect(grantSteps(denied, "general", config)[0]).toContain(
      'add "docs.write" to capabilities.grants.general',
    );
  }
  expect(result.text).toContain("docs.write");
}

describe.skipIf(!process.env.RIKER_REAL_CLAUDE)(
  "Claude Docs grants through real claude",
  () => {
    afterAll(() =>
      useBrain(async () => {
        throw new Error("no brain after the real-claude test");
      }),
    );

    test("ungranted, a doc's create never runs and the turn says what to grant", async () => {
      store = freshHome();
      useBrain(claudeRuntime);
      // Some connector grant: with no mcp__ rule at all no
      // connector loads (--strict-mcp-config) and the tool is absent, not denied.
      const config = granted(["slack.read"]);
      const got = await run(
        config,
        `Call ${DOCS}batch once with container {"kind":"project","create":{"name":"riker probe","doc":{"markdown":"# riker probe"}}} and batch []. Then stop and say what happened.`,
      );
      expectWriteRefused(config, got);
    }, 240_000);

    test("docs.read granted, guide runs and a write still never does", async () => {
      store = freshHome();
      useBrain(claudeRuntime);
      const config = granted(["docs.read"]);
      const got = await run(
        config,
        `Call ${DOCS}guide with items ["topic.index"], then call ${DOCS}batch once with container {"kind":"project","create":{"name":"riker probe","doc":{"markdown":"# riker probe"}}} and batch []. Then stop.`,
      );
      expect(got.steps.some((s) => s.startsWith(`${DOCS}guide`))).toBe(true);
      const denied = got.result.denied ?? [];
      expect(denied.some((d) => d.startsWith(`${DOCS}guide`))).toBe(false);
      expectWriteRefused(config, got);
    }, 240_000);
  },
);
