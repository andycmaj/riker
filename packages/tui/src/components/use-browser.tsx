// terminal-browser (Chromium drawn with kitty graphics) on a file a browser
// shows (core/links.ts opensInBrowser), when you pick it over the opener. One
// runs at a time, over the Canvas like the editor. The emulator cannot draw
// its graphics, so while attached it has the whole real terminal
// (terminal/handoff.ts); ctrl+\ gives Riker the screen back and leaves it
// running, ctrl+q in the browser closes it.

import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";

export const BROWSER_ID = "browser";

export function useBrowser() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();

  // Bun.which reads the PATH the process started with unless handed one.
  const which = () =>
    Bun.which("terminal-browser", { PATH: process.env.PATH ?? "" });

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

  return { openBrowser, available: () => Boolean(which()) };
}
