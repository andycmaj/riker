import { makeStore, type Store } from "@riker/core/store";
// The Assistant handing in a real doc through a real `claude -p`, under the
// same tools, allow rules and dontAsk mode as Home. Costs tokens,
// so it runs only with RIKER_REAL_CLAUDE=1:
//   RIKER_REAL_CLAUDE=1 bun test test/propose-doc-real.test.ts

import { afterAll, describe, expect, test } from "bun:test";
import {
  ASSISTANT_TOOLS,
  assistantAllow,
  assistantSystem,
} from "../src/assistant";
import { claudeRuntime, think } from "../src/brain";
import { openDb } from "../src/db";
import { Engine } from "../src/engine";
import { paths } from "../src/paths";
import { toolsEnv } from "../src/self";
import { ProposalStatus } from "../src/types";
import { REAL_JOB } from "./support/doc-fixture";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig, config } from "./support/helpers";
import { testSeams, useBrain, useMux } from "./support/seams";

let store: Store;

describe.skipIf(!process.env.RIKER_REAL_CLAUDE)(
  "propose_doc through real claude",
  () => {
    afterAll(() =>
      useBrain(async () => {
        throw new Error("no brain after the real-claude test");
      }),
    );

    test("a multi-line Markdown doc is handed in without a denial", async () => {
      store = freshHome();
      // riker-tools runs in its own process: it must see this database.
      store = makeStore(openDb(paths.db()));
      useMux(new FakeMux());
      useBrain(claudeRuntime);
      const engine = new Engine({
        store,
        seams: testSeams(),
        config: testConfig(),
      });
      const drain = setInterval(() => void engine.drainMoves(), 100);
      try {
        const result = await think(store, testSeams(), {
          prompt: [
            "The owner asked you to propose this JOB.md for them, exactly as it is. Hand it in with move propose_doc, then stop:",
            "",
            REAL_JOB,
          ].join("\n"),
          system: assistantSystem(config()),
          model: "haiku",
          tools: ASSISTANT_TOOLS,
          allow: assistantAllow(config()),
          env: { RIKER_ASKED_BY: "assistant", ...toolsEnv() },
        });
        expect(result.denied ?? []).toEqual([]);
      } finally {
        clearInterval(drain);
      }
      await engine.drainMoves();
      const job = store
        .openProposals()
        .find((p) => p.doc === "JOB.md" && p.status === ProposalStatus.open);
      expect(job?.proposed.trim()).toBe(REAL_JOB.trim());
    }, 240_000);
  },
);
