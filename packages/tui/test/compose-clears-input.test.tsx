// ctrl+g opens the chat box's text in $EDITOR. Save and quit sends it and
// leaves the box empty; quitting with an error sends nothing and gives the
// text back to the box.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
const editorBefore = process.env.EDITOR;
const visualBefore = process.env.VISUAL;
afterEach(() => {
  destroy?.();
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

async function boot(editor: string) {
  home = mkdtempSync(join(tmpdir(), "riker-compose-"));
  process.env.RIKER_HOME = home;
  const script = join(home, "fake-editor.sh");
  // An editor that quits at once can open and close between two looks, so
  // this one stays open until compose() has seen the Canvas's header.
  writeFileSync(
    script,
    `#!/bin/sh\nwhile [ ! -e "$0.go" ]; do sleep 0.02; done\n${editor}\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 50,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const frame = () => setup.captureCharFrame();
  const until = async (done: () => boolean, ms = 5000) => {
    const end = performance.now() + ms;
    while (!done() && performance.now() < end) {
      await settle(20);
    }
  };
  // Home's box, with a line typed and handed to the editor.
  const compose = async (typed: string) => {
    // g,h: Home, its box ready.
    setup.mockInput.pressKey("g");
    setup.mockInput.pressKey("h");
    await settle();
    for (const c of typed) {
      setup.mockInput.pressKey(c);
    }
    await settle();
    expect(frame()).toContain(typed);
    setup.mockInput.pressKey("g", { ctrl: true });
    await until(() => frame().includes("save and quit the editor"));
    expect(frame()).toContain("save and quit the editor");
    writeFileSync(`${process.env.EDITOR}.go`, "");
    await until(() => !frame().includes("save and quit the editor"));
    await settle();
  };
  return { frame, compose, until };
}

const homeSaid = (text: string) =>
  store.turnsForTask(store.homeTask().id).some((t) => t.body.includes(text));

test("saving in $EDITOR sends the text and empties the chat box", async () => {
  const { frame, compose, until } = await boot(
    `printf 'compose-sent-0313' > "$1"`,
  );
  await compose("compose-typed-0313");
  await until(() => homeSaid("compose-sent-0313"));
  expect(homeSaid("compose-sent-0313")).toBe(true);
  expect(frame()).not.toContain("compose-typed-0313");
  expect(frame()).toContain("Ask about anything, or tell riker what to do");
});

test("quitting $EDITOR with an error keeps the text in the chat box", async () => {
  const { frame, compose } = await boot(
    `printf 'compose-kept-0313' > "$1"; exit 1`,
  );
  await compose("compose-typed-0313");
  expect(homeSaid("compose-kept-0313")).toBe(false);
  expect(frame()).toContain("compose-kept-0313");
  expect(frame()).not.toContain("compose-typed-0313");
});
