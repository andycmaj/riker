// The draft card pinned above the box names the keys that send, edit and
// redraft it as the keymap binds them now, config's overrides in, so its
// hint cannot say a key that does something else.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { formatKey } from "@andycmaj/opentui-app";
import { App } from "../src/app";
import { Commands } from "../src/commands";
import { keymap } from "../src/keymap";
import { pressKeys } from "./support/keys";
import { installFixture } from "@riker/fixtures/demo";
import { type Store, taskRef } from "@riker/core/store";
import type { KeysConfig } from "@riker/core/config";
import { Kind, TurnRole } from "@riker/core/types";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

const TITLE = "Draft card 0355";

async function boot(keys?: KeysConfig) {
  home = mkdtempSync(join(tmpdir(), "riker-draft-card-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  if (keys) {
    const config = engine.desk.config.bind(engine.desk);
    engine.desk.config = () => ({ ...config(), keys });
  }
  const task = engine.desk.newTask(TITLE, Kind.task);
  const turn = store.addTurn({
    taskId: task.id,
    role: TurnRole.agent,
    body: "Drafted a reply.",
  });
  store.setTurnAction(turn.id, {
    type: "slack_reply",
    channel: "C0355",
    to: "Ruth",
    text: "draft-words-0355",
  });

  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const frame = () => setup.captureCharFrame();
  const press = async (key: string) => {
    pressKeys(setup.mockInput, key);
    await settle();
  };
  // The help says how a draft goes out; on the rail, before the box has focus.
  await press("?");
  for (let i = 0; i < 80 && !frame().includes("Nothing goes out"); i++) {
    await press("j");
  }
  const help = frame();
  await press("ESCAPE");
  await press("/");
  for (const c of TITLE) {
    setup.mockInput.pressKey(c);
  }
  setup.mockInput.pressEnter();
  const end = performance.now() + 3000;
  while (!frame().includes("draft-words-0355") && performance.now() < end) {
    await settle(20);
  }
  return { card: frame(), help, frame, press, settle, taskId: task.id };
}

// The card's one line of hints: "<key> send · <key> edit · ...".
const hintLine = (frame: string) =>
  frame.split("\n").find((l) => / send · .* edit · /.test(l)) ?? "";

const bound = (cmd: string) => {
  for (const specs of Object.values(keymap)) {
    const spec = specs.find((b) => b.cmd === cmd);
    if (spec) {
      return spec.key;
    }
  }
  throw new Error(`${cmd} is not bound`);
};

test("the card's hints are the keys bound to send, edit and redraft", async () => {
  const { card, help } = await boot();
  const line = hintLine(card);
  const send = formatKey(bound(Commands.SEND));
  const edit = formatKey(bound(Commands.EDIT_DRAFT));
  const redraft = formatKey(bound(Commands.REDRAFT));
  const dismiss = formatKey(bound(Commands.DISMISS_DRAFT));
  expect(line).toContain(
    `${send} send · ${edit} edit · ${redraft} redraft · ${dismiss} dismiss`,
  );
  expect(help).toContain(`Nothing goes out until you press ${send} and`);
});

test("a key rebound in config shows on the card", async () => {
  const { card, help } = await boot({ bind: { [Commands.SEND]: "d,s" } });
  expect(hintLine(card)).toContain(`${formatKey("d,s")} send · `);
  expect(help).toContain(`until you press ${formatKey("d,s")} and`);
});

test("dismiss drops the draft: the card goes and nothing is sent", async () => {
  const { frame, press, settle, taskId } = await boot();
  await press(bound(Commands.DISMISS_DRAFT));
  const end = performance.now() + 3000;
  while (frame().includes("draft-words-0355") && performance.now() < end) {
    await settle(20);
  }
  expect(frame()).not.toContain("draft-words-0355");
  expect(store.pendingAction(taskId)).toBeNull();
  expect(store.turnsForTask(taskId).at(-1)!.action_state).toBe("dismissed");
});
