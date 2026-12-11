// Tests start no entry point, so nothing has said where riker-tools is
// (core/self.ts): point at the real one, as the dev launcher would.
import { afterEach } from "bun:test";
import { fileURLToPath } from "node:url";
import { ENV_FLAG, LEGACY } from "../../src/brand";
import { setEmbedder } from "../../src/embed";
import { setSender } from "../../src/outbound";
import { setToolsEntry } from "../../src/self";

setToolsEntry(
  fileURLToPath(new URL("../../../cli/src/riker-tools.ts", import.meta.url)),
);

// Every test file runs in one process. The demo fixture swaps in a sender
// that sends nothing (installFixture); without this, a later file's drafts
// would still go through it.
afterEach(() => setSender(null));

// No test fetches or runs the embedding model (core/embed.ts): search is
// keywords alone unless a test hands in a fake embedder.
setEmbedder(null);

// A test never opens the owner's editor (their config, plugins and language
// servers, left running if it goes wrong): one that wants an editor sets
// its own. This one changes nothing and fails.
delete process.env.VISUAL;
process.env.EDITOR = "false";

// Run from an agent's window, the agent flag would have installFixture make
// a demo home of its own instead of the RIKER_HOME the test set and removes.
delete process.env[ENV_FLAG];
delete process.env[LEGACY.envFlag];
