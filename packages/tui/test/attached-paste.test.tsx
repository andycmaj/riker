// A paste while attached reaches the program in the session, wrapped the way
// it asked. An image paste arrives from the outer terminal as an empty
// bracketed paste (Windows Terminal under WSL; macOS terminals too), and
// Claude Code reads the image from the clipboard when it sees one, so the
// empty brackets must go in too. Pasted through the real keymap and pty.

import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { onMount } from "solid-js";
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
let out = "";
afterEach(() => {
  destroy?.();
  rmSync(out, { force: true });
});

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// Asks for bracketed paste (as Claude Code does), then keeps the first
// `count` bytes it is sent.
function recorder(count: number, bracketed: boolean): string[] {
  const ask = bracketed ? "printf '\\033[?2004h'; " : "";
  return [
    "sh",
    "-c",
    `stty raw -echo; ${ask}echo ready; dd bs=1 count=${count} of=${out} 2>/dev/null; sleep 5`,
  ];
}

async function mount(argv: string[]) {
  let pane: Renderable | undefined;
  const setup = await testRender(
    () => (
      <ThemeProvider>
        <TerminalsProvider>
          <KeymapProvider keymap={keymap as KeymapTable}>
            <FocusProvider panes={["rail", "canvas"]}>
              {(() => {
                const terminals = useTerminals();
                const focus = useFocus();
                onMount(() => {
                  terminals.open({
                    id: "term",
                    title: "T",
                    kind: "agent",
                    argv,
                  });
                  focus.setActivePane("canvas");
                });
                return (
                  <Pane name="canvas" ref={(r) => (pane = r)}>
                    <TerminalHost
                      id="term"
                      attached={() => focus.isPaneFocused("canvas")}
                      pane={() => pane}
                      onDetach={() => focus.setActivePane("rail")}
                    />
                  </Pane>
                );
              })()}
            </FocusProvider>
          </KeymapProvider>
        </TerminalsProvider>
      </ThemeProvider>
    ),
    { width: 60, height: 20 },
  );
  destroy = () => setup.renderer.destroy();
  const end = performance.now() + 3000;
  while (
    !setup.captureCharFrame().includes("ready") &&
    performance.now() < end
  ) {
    await Bun.sleep(20);
    await setup.renderOnce();
  }
  expect(setup.captureCharFrame()).toContain("ready");
  return setup;
}

async function received(want: number): Promise<string> {
  const end = performance.now() + 3000;
  let got = "";
  while (performance.now() < end) {
    try {
      got = readFileSync(out, "latin1");
    } catch {
      got = "";
    }
    if (got.length >= want) {
      break;
    }
    await Bun.sleep(20);
  }
  return got;
}

// One write, as a terminal sends it (the mock's own paste helper sends an
// empty paste's middle as a key of its own).
function paste(setup: Awaited<ReturnType<typeof mount>>, text: string): void {
  setup.renderer.stdin.emit(
    "data",
    Buffer.from(`${PASTE_START}${text}${PASTE_END}`),
  );
}

function fresh(tag: string): void {
  out = `${tmpdir()}/riker-attached-paste-${tag}-${process.pid}`;
  rmSync(out, { force: true });
}

test("an empty paste (an image on the clipboard) goes in as empty brackets", async () => {
  fresh("empty");
  const want = PASTE_START + PASTE_END;
  const setup = await mount(recorder(want.length, true));
  paste(setup, "");
  expect(await received(want.length)).toBe(want);
});

test("pasted text goes in bracketed, line breaks as CR", async () => {
  fresh("text");
  const want = `${PASTE_START}hi\ryo${PASTE_END}`;
  const setup = await mount(recorder(want.length, true));
  paste(setup, "hi\nyo");
  expect(await received(want.length)).toBe(want);
});

test("a program that never asked for brackets gets pasted text raw", async () => {
  fresh("raw");
  const setup = await mount(recorder(2, false));
  // An empty paste has nothing to send it; the text after it does.
  paste(setup, "");
  paste(setup, "ok");
  expect(await received(2)).toBe("ok");
});
