// terminal-browser (Chromium drawn with kitty graphics) on a file a browser
// shows (core/links.ts opensInBrowser), when you pick it over the opener. One
// runs at a time, over the Canvas like the editor. The emulator cannot draw
// its graphics, so while attached it has the whole real terminal
// (terminal/handoff.ts); ctrl+\ gives Riker the screen back and leaves it
// running, ctrl+q in the browser closes it. It is offered only on PATH and
// in a terminal that answers the kitty graphics probe (terminal/graphics.ts),
// asked each time, since a tmux session can move to another terminal.

import { useFocus } from "@andycmaj/opentui-app";
import { useRenderer } from "@opentui/solid";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { probeGraphics } from "../terminal/graphics";

export const BROWSER_ID = "browser";

export function useBrowser() {
  const riker = useRiker();
  const terminals = useTerminals();
  const renderer = useRenderer();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();

  // Bun.which reads the PATH the process started with unless handed one.
  const which = () =>
    Bun.which("terminal-browser", { PATH: process.env.PATH ?? "" });

  // One probe at a time: a second ask shares the first's answer.
  let probing: Promise<boolean> | null = null;
  function drawsGraphics(): Promise<boolean> {
    probing ??= probeGraphics({
      write: (data) => process.stdout.write(data),
      listen: (fn) => {
        renderer.prependInputHandler(fn);
        return () => renderer.removeInputHandler(fn);
      },
      tmux: Boolean(process.env.TMUX),
    }).finally(() => {
      probing = null;
    });
    return probing;
  }

  async function available(): Promise<boolean> {
    return Boolean(which()) && (await drawsGraphics());
  }

  // False when terminal-browser is not on PATH.
  function openBrowser(target: string, title: string): boolean {
    const bin = which();
    if (!bin) {
      return false;
    }
    riker.setMode(ViewMode.chat);
    terminals.close(BROWSER_ID);
    terminals.open({
      id: BROWSER_ID,
      title,
      kind: "browser",
      fullScreen: true,
      argv: [bin, "open", target],
      onExit: (code) => {
        const state = terminals.get(BROWSER_ID);
        if (!state || state.running) {
          return;
        }
        terminals.close(BROWSER_ID);
        // Its own words went to the real screen, gone once Riker draws.
        if (code) {
          showToast(
            `terminal-browser exited ${code}: it needs kitty graphics, and in tmux allow-passthrough on`,
            8000,
            "error",
          );
        }
      },
    });
    setTimeout(() => setActivePane("canvas"), 0);
    return true;
  }

  return { openBrowser, available };
}
