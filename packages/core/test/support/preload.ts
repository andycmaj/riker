// Tests start no entry point, so nothing has said where riker-tools is
// (core/self.ts): point at the real one, as the dev launcher would.
import { afterEach } from "bun:test";
import { fileURLToPath } from "node:url";
import { setEmbedder } from "../../src/embed";
import { setSender } from "../../src/outbound";
import { setToolsEntry } from "../../src/self";
// The run's temp folder, and what it must not leave behind.
import "./leaks";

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
