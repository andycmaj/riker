// An editor still open when the app goes away is ended with everything it
// started, even a helper in a session of its own (nvim's `nvim --embed`
// server), which no hangup reaches.

import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";

let home: string | undefined;
let helper = 0;
const editorBefore = process.env.EDITOR;
const visualBefore = process.env.VISUAL;
afterEach(() => {
  if (helper && alive(helper)) {
    process.kill(helper, "SIGKILL");
  }
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
  process.env.EDITOR = editorBefore;
  if (visualBefore === undefined) {
    delete process.env.VISUAL;
  } else {
    process.env.VISUAL = visualBefore;
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("destroying the app ends an open editor and the helper it started", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-editor-"));
  process.env.RIKER_HOME = home;
  const pidFile = join(home, "helper-pid");
  // Starts a helper in its own session, like nvim's server, then waits as
  // an editor does.
  const script = join(home, "fake-editor.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nperl -MPOSIX -e 'POSIX::setsid(); sleep 300' &\necho $! > ${pidFile}\nexec cat\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 50,
  });
  const written = () =>
    existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
  const until = async (ok: () => boolean, ms = 5000) => {
    const end = performance.now() + ms;
    while (!ok() && performance.now() < end) {
      await Bun.sleep(20);
      await setup.renderOnce();
    }
    return ok();
  };
  await setup.renderOnce();
  // g,h: Home's box; ctrl+g hands it to the editor.
  setup.mockInput.pressKey("g");
  setup.mockInput.pressKey("h");
  await Bun.sleep(40);
  await setup.renderOnce();
  setup.mockInput.pressKey("g", { ctrl: true });
  expect(await until(() => written() > 0)).toBe(true);
  helper = written();
  expect(alive(helper)).toBe(true);

  setup.renderer.destroy();

  const end = performance.now() + 3000;
  while (alive(helper) && performance.now() < end) {
    await Bun.sleep(20);
  }
  expect(alive(helper)).toBe(false);
});
