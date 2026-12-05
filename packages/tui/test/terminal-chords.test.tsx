// The chords an attached terminal keeps from what runs in it: ctrl+\
// detaches, and on an agent ctrl+e toggles the rail and leaves you attached
// (a terminal with no agent, ghdash, gets ctrl+e as typed). Every other
// ctrl key goes to the agent; the editor gets none. Pressed through the
// real keymap.

import { afterEach, expect, test } from "bun:test";
import { onMount, Show } from "solid-js";
import { testRender } from "@opentui/solid";
import {
  FocusProvider,
  KeymapProvider,
  Pane,
  ThemeProvider,
  useFocus,
  type KeymapTable,
} from "@andycmaj/opentui-app";
import type { Renderable } from "@opentui/core";
import { TerminalHost } from "../src/components/agent-terminal";
import { TerminalsProvider, useTerminals } from "../src/context/terminals";
import { keymap } from "../src/keymap";

let destroy: (() => void) | undefined;
afterEach(() => destroy?.());

// Non-canonical, so ctrl+t arrives as its byte (not the tty's status key),
// and od prints it: 024 is ctrl+t in octal, 005 ctrl+e, 034 ctrl+\.
const SHOW_ONE_KEY = [
  "sh",
  "-c",
  "stty -icanon -iexten -isig -echo min 1; echo ready; dd bs=1 count=1 2>/dev/null | od -An -c; sleep 5",
];

async function mount(
  agent: boolean,
  kitty = false,
  kind: "agent" | "editor" | "ghdash" = "agent",
) {
  const calls: string[] = [];
  let focus: ReturnType<typeof useFocus> | undefined;
  const setup = await testRender(
    () => (
      <ThemeProvider>
        <TerminalsProvider>
          <KeymapProvider keymap={keymap as KeymapTable}>
            <FocusProvider panes={["rail", "canvas"]}>
              {(() => {
                const terminals = useTerminals();
                focus = useFocus();
                let pane: Renderable | undefined;
                onMount(() => {
                  terminals.open({
                    id: "term",
                    title: "T",
                    kind,
                    argv: SHOW_ONE_KEY,
                  });
                  focus?.setActivePane("canvas");
                });
                return (
                  <box flexDirection="column" flexGrow={1}>
                    <Show when={focus?.sidebarVisible()}>
                      <Pane name="rail">
                        <text>rail</text>
                      </Pane>
                    </Show>
                    <Pane name="canvas" ref={(r) => (pane = r)}>
                      <TerminalHost
                        id="term"
                        attached={() => focus?.isPaneFocused("canvas") ?? false}
                        pane={() => pane}
                        onDetach={() => {
                          calls.push("detach");
                          focus?.setActivePane("rail");
                        }}
                        agent={agent}
                      />
                    </Pane>
                  </box>
                );
              })()}
            </FocusProvider>
          </KeymapProvider>
        </TerminalsProvider>
      </ThemeProvider>
    ),
    { width: 60, height: 20, kittyKeyboard: kitty },
  );
  destroy = () => setup.renderer.destroy();
  const frameWith = async (want: string) => {
    let text = "";
    const end = Date.now() + 3000;
    while (!text.includes(want) && Date.now() < end) {
      await Bun.sleep(20);
      await setup.renderOnce();
      text = setup.captureCharFrame();
    }
    return text;
  };
  expect(await frameWith("ready")).toContain("ready");
  return { setup, calls, frameWith, focus: () => focus };
}

test("ctrl+\\ on an agent detaches, and the agent never sees it", async () => {
  const { setup, calls, frameWith, focus } = await mount(true);
  setup.mockInput.pressKey("\\", { ctrl: true });
  await setup.renderOnce();
  expect(calls).toEqual(["detach"]);
  expect(focus()?.isPaneFocused("rail")).toBe(true);
  expect(await frameWith("034")).not.toContain("034");
});

test("ctrl+e on an agent hides and shows the rail, stays attached, and the agent never sees it", async () => {
  const { setup, calls, frameWith, focus } = await mount(true);
  expect(focus()?.sidebarVisible()).toBe(true);
  setup.mockInput.pressKey("e", { ctrl: true });
  await setup.renderOnce();
  expect(focus()?.sidebarVisible()).toBe(false);
  expect(focus()?.isPaneFocused("canvas")).toBe(true);
  // Showing it mounts the rail, which would take focus; it must not.
  setup.mockInput.pressKey("e", { ctrl: true });
  await setup.renderOnce();
  await setup.renderOnce();
  expect(focus()?.sidebarVisible()).toBe(true);
  expect(focus()?.isPaneFocused("canvas")).toBe(true);
  expect(setup.renderer.currentFocusedRenderable).not.toBeNull();
  expect(calls).toEqual([]);
  expect(await frameWith("005")).not.toContain("005");
});

test("ctrl+e in a terminal with no agent goes to it as typed", async () => {
  const { setup, calls, frameWith, focus } = await mount(false);
  setup.mockInput.pressKey("e", { ctrl: true });
  expect(await frameWith("005")).toContain("005");
  expect(calls).toEqual([]);
  expect(focus()?.sidebarVisible()).toBe(true);
  expect(focus()?.isPaneFocused("canvas")).toBe(true);
});

// Keys an agent once lost to Riker's chords: claude's todo list, transcript
// and start of line are its own again.
for (const [name, key, octal] of [
  ["ctrl+t", "t", "024"],
  ["ctrl+o", "o", "017"],
  ["ctrl+a", "a", "001"],
] as const) {
  test(`${name} on an agent reaches it, and you stay attached`, async () => {
    const { setup, calls, frameWith, focus } = await mount(true);
    setup.mockInput.pressKey(key, { ctrl: true });
    expect(await frameWith(octal)).toContain(octal);
    expect(calls).toEqual([]);
    expect(focus()?.isPaneFocused("canvas")).toBe(true);
  });
}

// Attached to the editor no ctrl key reaches it, the reserved ones included:
// only ctrl+\ does anything, and it detaches. Other keys still go in.
for (const [name, key, octal] of [
  ["ctrl+t", "t", "024"],
  ["ctrl+e", "e", "005"],
  ["ctrl+o", "o", "017"],
  ["ctrl+a", "a", "001"],
  ["ctrl+]", "]", "035"],
  ["ctrl+c", "c", "003"],
  ["ctrl+x", "x", "030"],
] as const) {
  for (const kitty of [false, true]) {
    test(`${name} in the editor (kitty ${kitty}) does nothing and never reaches it`, async () => {
      const { setup, calls, frameWith, focus } = await mount(
        false,
        kitty,
        "editor",
      );
      setup.mockInput.pressKey(key, { ctrl: true });
      await setup.renderOnce();
      expect(calls).toEqual([]);
      expect(focus()?.isPaneFocused("canvas")).toBe(true);
      expect(focus()?.sidebarVisible()).toBe(true);
      // The next plain key is the one that arrives.
      setup.mockInput.pressKey("q");
      const frame = await frameWith(" q");
      expect(frame).toContain(" q");
      expect(frame).not.toContain(octal);
    });
  }
}

test("ctrl+\\ in the editor detaches", async () => {
  const { setup, calls, focus } = await mount(false, true, "editor");
  setup.mockInput.pressKey("\\", { ctrl: true });
  await setup.renderOnce();
  expect(calls).toEqual(["detach"]);
  expect(focus()?.isPaneFocused("rail")).toBe(true);
});

test("ctrl+x in a terminal with no agent that is not the editor goes to it", async () => {
  const { setup, frameWith } = await mount(false, false, "ghdash");
  setup.mockInput.pressKey("x", { ctrl: true });
  expect(await frameWith("030")).toContain("030");
});
