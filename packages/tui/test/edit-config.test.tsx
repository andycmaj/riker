// Edit config, from the palette of any view: config.json in $EDITOR over
// Home on the Canvas, attached, and Home again once the editor closes.

import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { fileConfig } from "@riker/core/config";
import { Engine } from "@riker/core/engine";
import { paths } from "@riker/core/paths";
import { fixtureSetup } from "@riker/fixtures/demo";

let destroy: (() => void) | undefined;
let home: string | undefined;
const before = {
  EDITOR: process.env.EDITOR,
  VISUAL: process.env.VISUAL,
  PATH: process.env.PATH,
};
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

// An editor that shows the path it was given, then writes the next line
// typed to it as the whole file.
async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-edit-config-"));
  process.env.RIKER_HOME = home;
  const script = join(home, "vi");
  writeFileSync(
    script,
    `#!/bin/sh\necho "OPEN $(basename "$1")"\nread -r line\nprintf '%s' "$line" > "$1"\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  const setupOf = fixtureSetup("demo");
  const engine = new Engine({ ...setupOf, config: fileConfig() });
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const frame = () => setup.captureCharFrame();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    await settle();
  };
  const shows = async (text: string) => {
    const end = performance.now() + 3000;
    while (!frame().includes(text) && performance.now() < end) {
      await settle();
    }
    expect(frame()).toContain(text);
  };
  const enter = async () => {
    setup.mockInput.pressEnter();
    await settle();
  };
  const editConfig = async () => {
    await type(":");
    setup.mockInput.pressTab();
    await settle();
    await type("edit config");
    await enter();
    await shows("OPEN config.json");
  };
  await settle();
  return { engine, frame, type, enter, shows, editConfig };
}

test("a save is in use, and the pane is Home's again with its box focused", async () => {
  const { engine, frame, type, enter, shows, editConfig } = await boot();
  await type("j");
  await editConfig();
  expect(frame()).toContain("Editing config.json");
  // The keys go to the editor.
  await type('{"maxActiveAgents": 9}');
  await enter();
  await shows("Config saved and in use");
  expect(readFileSync(paths.config(), "utf8")).toBe('{"maxActiveAgents": 9}');
  expect(engine.desk.config().maxActiveAgents).toBe(9);
  expect(frame()).not.toContain("Editing config.json");
  await type("hello home");
  await shows("hello home");
});

test("from the Board it opens in Chat, attached, and names what needs a restart", async () => {
  const { frame, type, enter, shows, editConfig } = await boot();
  await type("gv");
  expect(frame()).toContain("Agent board");
  await editConfig();
  await type('{"theme": "mono"}');
  await enter();
  // The toast wraps.
  await shows("Config saved. Restart Riker");
  expect(frame()).toMatch(/apply:[\s\S]*theme/);
  expect(frame()).not.toContain("Agent board");
  await type("hello home");
  await shows("hello home");
});

test("a file that does not parse is said, and the config in use stays", async () => {
  const { engine, type, enter, shows, editConfig } = await boot();
  const was = engine.desk.config();
  await editConfig();
  await type('{"theme": ');
  await enter();
  await shows("config.json is not valid");
  expect(engine.desk.config()).toEqual(was);
});

test("with no EDITOR it opens vi and says so, from the Board too", async () => {
  const { type, shows, editConfig } = await boot();
  await type("gv");
  process.env.EDITOR = "";
  process.env.PATH = `${home}:${before.PATH}`;
  await editConfig();
  await shows("EDITOR is not set: opened in");
});
