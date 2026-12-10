// How long a key sequence waits, on the real keymap engine as Riker sets it
// up: a sequence runs on its last key; only a key that is both a command
// and the start of a live sequence waits out `sequenceMs`.

import { afterEach, expect, test } from "bun:test";
import { onCleanup } from "solid-js";
import { testRender } from "@opentui/solid";
import { KeymapProvider, useKeymap } from "@andycmaj/opentui-app";
import { holdOnlyForLiveSequences } from "../src/live-prefixes";

const SEQUENCE_MS = 60;

interface Spec {
  key: string;
  cmd: string;
  // Never active, as a key that types is while a text box has focus.
  off?: true;
}

function Layer(props: { specs: Spec[]; ran: string[]; live: boolean }) {
  const keymap = useKeymap();
  if (props.live) {
    onCleanup(holdOnlyForLiveSequences(keymap));
  }
  onCleanup(
    keymap.registerBindingFields({
      off(value, ctx) {
        if (value === true) {
          ctx.activeWhen(() => false);
        }
      },
    }),
  );
  const cmds = [...new Set(props.specs.map((s) => s.cmd))];
  onCleanup(
    keymap.registerLayer({
      commands: cmds.map((name) => ({
        name,
        run: () => {
          props.ran.push(name);
        },
      })),
      bindings: props.specs.map((s) => ({ ...s })),
    }),
  );
  return <box />;
}

let destroy: (() => void) | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
});

async function keys(specs: Spec[], live = true) {
  const ran: string[] = [];
  const setup = await testRender(
    () => (
      <KeymapProvider
        keymap={{}}
        timing={{ sequenceMs: SEQUENCE_MS, whichKeyMs: 10_000 }}
      >
        <Layer specs={specs} ran={ran} live={live} />
      </KeymapProvider>
    ),
    { width: 40, height: 10 },
  );
  destroy = () => setup.renderer.destroy();
  return { ran, press: (key: string) => setup.mockInput.pressKey(key) };
}

test("a sequence runs on its last key, with no wait", async () => {
  const { ran, press } = await keys([
    { key: "g,r", cmd: "rail" },
    { key: "g,h", cmd: "home" },
  ]);
  press("g");
  expect(ran).toEqual([]);
  press("r");
  expect(ran).toEqual(["rail"]);
});

test("a key that is a command and starts a sequence waits for the next key", async () => {
  const { ran, press } = await keys([
    { key: "g", cmd: "top" },
    { key: "g,r", cmd: "rail" },
  ]);
  press("g");
  expect(ran).toEqual([]);
  press("r");
  expect(ran).toEqual(["rail"]);

  press("g");
  expect(ran).toEqual(["rail"]);
  await Bun.sleep(SEQUENCE_MS * 3);
  expect(ran).toEqual(["rail", "top"]);
});

test("a sequence that cannot be typed here does not hold its first key", async () => {
  const specs: Spec[] = [
    { key: "g", cmd: "top" },
    { key: "g,x", cmd: "never", off: true },
  ];
  const live = await keys(specs);
  live.press("g");
  expect(live.ran).toEqual(["top"]);
  destroy?.();

  // The engine on its own holds it for the dead sequence.
  const engine = await keys(specs, false);
  engine.press("g");
  expect(engine.ran).toEqual([]);
  await Bun.sleep(SEQUENCE_MS * 3);
  expect(engine.ran).toEqual(["top"]);
});
