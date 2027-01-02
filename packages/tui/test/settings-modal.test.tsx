// Settings (r,s, or the palette): every config.json key in one grouped list,
// drilled into for lists, maps, keys and grants. A change writes that key
// alone; a file that does not parse is shown and never written.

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
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot(file?: string) {
  home = mkdtempSync(join(tmpdir(), "riker-settings-"));
  process.env.RIKER_HOME = home;
  if (file !== undefined) {
    writeFileSync(paths.config(), file);
  }
  const engine = new Engine({ ...fixtureSetup("demo"), config: fileConfig() });
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 50,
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
    if (process.env.SETTINGS_FRAMES) {
      console.log(frame());
    }
    expect(frame()).toContain(text);
  };
  const enter = async () => {
    setup.mockInput.pressEnter();
    await settle();
  };
  const backspace = () => setup.mockInput.pressBackspace();
  const tab = async () => {
    setup.mockInput.pressTab();
    await settle();
  };
  const escape = async () => {
    setup.mockInput.pressEscape();
    await settle();
  };
  const fileNow = () =>
    JSON.parse(readFileSync(paths.config(), "utf8")) as Record<string, unknown>;
  await settle();
  // Off the chat box, so r,s reaches the keymap.
  await type("j");
  return {
    engine,
    frame,
    type,
    enter,
    escape,
    backspace,
    tab,
    shows,
    fileNow,
  };
}

const find = async (
  t: Awaited<ReturnType<typeof boot>>,
  words: string,
  shown: string,
) => {
  await t.type("/");
  await t.shows("Filter settings");
  await t.type(words);
  await t.enter();
  await t.shows(shown);
};

test("r,s lists core's settings and each plugin's; the filter finds one at any depth", async () => {
  const t = await boot();
  await t.type("rs");
  await t.shows("Agents at once");
  expect(t.frame()).toContain("Start general agents");
  await find(t, "watched repos", "filter: watched repos");
  expect(t.frame()).toContain("Watched repos");
  expect(t.frame()).toContain("github.watch · its default");
});

test("space writes that one key; x puts it back to its default and out of the file", async () => {
  const t = await boot('{"someday": {"x": 1}}');
  await t.type("rs");
  await t.shows("Start general agents");
  await t.type(" ");
  await t.shows("Saved autostart");
  expect(t.fileNow()).toEqual({ someday: { x: 1 }, autostart: false });
  expect(t.engine.desk.config().autostart).toBe(false);
  expect(t.frame()).toContain("• set");
  await t.type("x");
  await t.shows("autostart is back to its");
  expect(t.fileNow()).toEqual({ someday: { x: 1 } });
  expect(t.engine.desk.config().autostart).toBe(true);
});

test("a list drills down: an item added is written with its list, and esc comes back up", async () => {
  const t = await boot();
  await t.type("rs");
  await find(t, "watched repos", "Watched repos");
  await t.enter();
  await t.shows("Settings › Watched repos");
  await t.type("a");
  await t.shows("Add to Watched repos");
  await t.type("acme/web");
  await t.enter();
  await t.shows("Saved github.watch. Restart");
  expect(t.fileNow()).toEqual({ github: { watch: ["acme/web"] } });
  expect(t.frame()).toContain("acme/web");
  await t.escape();
  await t.shows("filter: watched repos");
  expect(t.frame()).toContain("acme/web");
});

test("a value is checked before it is written", async () => {
  const t = await boot();
  await t.type("rs");
  await find(t, "agents at once", "Agents at once");
  await t.enter();
  await t.shows("Agents at once (maxActiveAgents)");
  t.backspace();
  await t.type("0");
  await t.enter();
  await t.shows("greater than or equal");
  expect(() => t.fileNow()).toThrow();
});

test("a file that does not parse is shown, and nothing is written over it", async () => {
  const broken = '{ "autostart": false,';
  const t = await boot(broken);
  await t.type("rs");
  await t.shows("config.json is not valid");
  await t.type(" ");
  await t.shows("fix it with Edit config");
  expect(readFileSync(paths.config(), "utf8")).toBe(broken);
});

test("a key rebinds, refuses a clash, and unbinds", async () => {
  const t = await boot();
  await t.type("rs");
  await find(t, "key bindings", "Key bindings");
  await t.enter();
  await t.shows("Settings › Key bindings");
  // The first command, by id.
  const first = t.engine.desk.config().keys;
  expect(first).toBeUndefined();
  await t.enter();
  await t.shows("Key for ");
  // action.edit's key, in the same pane.
  await t.type("d,e");
  await t.enter();
  await t.shows("d,e:");
  expect(() => t.fileNow()).toThrow();
  await t.enter();
  await t.type("F9");
  await t.enter();
  await t.shows("Saved keys.bind.");
  const bind = (t.fileNow().keys as { bind: Record<string, unknown> }).bind;
  expect(Object.values(bind)).toEqual(["F9"]);
  await t.type("u");
  await t.shows("(unbound)");
  expect(
    Object.values((t.fileNow().keys as { bind: Record<string, unknown> }).bind),
  ).toEqual([null]);
});

test("grants toggle a capability for the role under the cursor", async () => {
  const t = await boot();
  await t.type("rs");
  await find(t, "grants", "Grants");
  await t.enter();
  await t.shows("Settings › Grants");
  await t.type("l ");
  await t.shows("Saved capabilities");
  expect(t.fileNow()).toEqual({
    capabilities: { grants: { assistant: ["slack.read"] } },
  });
  await t.type(" ");
  await t.shows("back to its");
  expect(t.fileNow()).toEqual({});
});

test("the palette opens it too", async () => {
  const t = await boot();
  await t.type(":");
  await t.tab();
  await t.type("settings");
  await t.shows("Settings: every config.json key");
  await t.enter();
  await t.shows("Agents at once");
});

test("e opens one value as JSON in $EDITOR, and Settings comes back where it was", async () => {
  const saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
  const t = await boot();
  // An editor that writes the next line typed to it as the whole file.
  const script = join(home!, "vi");
  writeFileSync(
    script,
    `#!/bin/sh\necho "OPEN $(basename "$1")"\nread -r line\nprintf '%s' "$line" > "$1"\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  try {
    await t.type("rs");
    await find(t, "opener", "Opener");
    await t.type("e");
    await t.shows("OPEN setting.json");
    await t.type('["open", "-g"]');
    await t.enter();
    await t.shows("filter: opener");
    expect(t.fileNow()).toEqual({ opener: ["open", "-g"] });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});
