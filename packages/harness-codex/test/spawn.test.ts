// The real transport against the installed codex: a handshake only, which
// needs no sign-in and costs nothing. Skipped where no codex is on PATH.

import { expect, test } from "bun:test";
import { freshHome } from "@riker/core/test/support/helpers";
import { AppServerClient, spawnTransport } from "@riker/harness-codex/client";
import { writeConfig } from "@riker/harness-codex/home";

test.skipIf(!Bun.which("codex"))(
  "a spawned app-server answers the handshake, and closing it ends the client",
  async () => {
    freshHome();
    writeConfig();
    const client = new AppServerClient(spawnTransport());
    await client.initialize({ name: "riker_test", title: null, version: "0" });
    client.close();
    expect(await client.closed).toHaveProperty("code");
  },
);
