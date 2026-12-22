import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { PLACEHOLDER_COMMAND, TmuxMux, viewerMayHang } from "@riker/core/mux";
import { codingLaunch } from "@riker/core/agents";
import type { Store } from "@riker/core/store";
import { config, freshHome } from "@riker/core/test/support/helpers";
import { PtySession } from "../src/terminal/pty-session";
import { TerminalModes } from "../src/terminal/modes";
import { terminalReplies } from "../src/terminal/replies";

let store: Store;

// Real tmux on private servers. Clients need a terminal, so a second server
// ("host") gives each one a pane to run in.
const hasTmux = Bun.spawnSync(["tmux", "-V"]).exitCode === 0;
const servers: string[] = [];

function tmux(socket: string, ...args: string[]): string {
  const run = Bun.spawnSync(
    ["tmux", "-L", socket, "-f", "/dev/null", ...args],
    {
      env: { ...process.env, TMUX: "" },
    },
  );
  return run.stdout.toString().trim();
}

// A name of its own each time: kill-server returns before the server is
// gone, and a next test on the same socket would reach the dying one.
let made = 0;
function server(tag: string): string {
  const name = `riker-test-${tag}-${process.pid}-${++made}`;
  servers.push(name);
  return name;
}

async function until(
  check: () => boolean,
  step?: () => Promise<void>,
): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await step?.();
    if (check()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error("timed out");
}

function clients(socket: string): { name: string; session: string }[] {
  return tmux(socket, "list-clients", "-F", "#{client_name} #{session_name}")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name = "", session = ""] = line.split(" ");
      return { name, session };
    });
}

afterEach(() => {
  for (const s of servers.splice(0)) {
    tmux(s, "kill-server");
    // tmux leaves the socket file behind. Its path is made here, since a
    // server that ended by itself cannot be asked.
    const dir = process.env.TMUX_TMPDIR || "/tmp";
    rmSync(`${dir}/tmux-${process.getuid!()}/${s}`, { force: true });
  }
});

function windows(socket: string): string[] {
  return tmux(
    socket,
    "list-windows",
    "-a",
    "-F",
    "#{session_name} #{window_id}",
  )
    .split("\n")
    .filter(Boolean);
}

// A project session with two windows, and Riker's viewer on the first.
async function withViewer() {
  const s = server("s");
  const host = server("host");
  tmux(s, "new-session", "-d", "-s", "proj");
  tmux(s, "new-window", "-t", "proj:");
  tmux(s, "new-session", "-d", "-s", "outer");
  const projId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
  const outerId = tmux(s, "display", "-p", "-t", "outer:", "#{session_id}");
  const windowId = tmux(s, "display", "-p", "-t", "proj:0", "#{window_id}");

  const argv = new TmuxMux(s).viewerArgv("riker-view-test", projId, windowId);
  // The host runs a shell-command string through sh, so quote each arg.
  const shell = argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
  tmux(
    host,
    "new-session",
    "-d",
    "-x",
    "100",
    "-y",
    "30",
    "-s",
    "riker",
    shell,
  );
  await until(() => windows(s).includes(`riker-view-test ${windowId}`));
  return { s, host, projId, outerId, windowId };
}

describe.skipIf(!hasTmux)("viewer session", () => {
  test("holds the task's window and nothing else, outside any group", async () => {
    const { s, windowId } = await withViewer();
    expect(windows(s).filter((w) => w.startsWith("riker-view-test "))).toEqual([
      `riker-view-test ${windowId}`,
    ]);
    // tmux 3.7's choose-tree draws an empty tree while any group exists.
    expect(
      tmux(s, "list-sessions", "-F", "#{session_grouped}").split("\n"),
    ).not.toContain("1");
  });

  test("only Riker's own client stays in it; anyone else lands in the project", async () => {
    const { s, host } = await withViewer();
    const rikerClient = clients(s)[0]?.name;

    const attach = `env -u TMUX tmux -L ${s} attach -t`;
    tmux(host, "new-window", "-t", "riker:", `${attach} riker-view-test`);
    tmux(host, "new-window", "-t", "riker:", `${attach} outer`);
    await until(() => clients(s).length === 3);
    const other = clients(s).find((c) => c.session === "outer")?.name ?? "";
    // Riker's client is the viewer's most recent one; a hook's own client is
    // not the one that came in.
    tmux(host, "send-keys", "-t", "riker:0", "x");
    await Bun.sleep(50);
    tmux(s, "switch-client", "-c", other, "-t", "riker-view-test");

    await until(
      () => clients(s).filter((c) => c.session === "proj").length === 2,
    );
    expect(clients(s).find((c) => c.name === rikerClient)?.session).toBe(
      "riker-view-test",
    );
    expect(tmux(s, "show-options", "-v", "-t", "proj:", "prefix")).toBe("");
  });

  test("jumping to a viewed window lands in the project, not the viewer", async () => {
    const { s, host, projId, windowId } = await withViewer();
    tmux(
      host,
      "new-window",
      "-t",
      "riker:",
      `env -u TMUX tmux -L ${s} attach -t outer`,
    );
    await until(() => clients(s).length === 2);
    const other = clients(s).find((c) => c.session === "outer")?.name ?? "";

    // Unscoped, tmux picks the newest session holding the window: the
    // viewer, with no prefix and no status bar.
    await new TmuxMux(s).switchClient(projId, windowId);

    await until(
      () => clients(s).find((c) => c.name === other)?.session !== "outer",
    );
    expect(clients(s).find((c) => c.name === other)?.session).toBe("proj");
    // tmux 3.8's `display -c` with no -t reads another window than the
    // client's; list-clients reads each client's own.
    expect(
      tmux(s, "list-clients", "-F", "#{client_name} #{window_id}").split("\n"),
    ).toContain(`${other} ${windowId}`);
  });

  // On tmux's default window-size (latest), a resize counts as the viewer's
  // activity, so the Canvas refitting while you are in the window yourself
  // shrank it to the Canvas under your bigger client.
  test("the Canvas refitting does not shrink a window you are in", async () => {
    const { s, host, windowId } = await withViewer();
    const size = () =>
      tmux(
        s,
        "display",
        "-p",
        "-t",
        windowId,
        "#{window_width}x#{window_height}",
      );
    const viewerWidth = () =>
      tmux(s, "list-clients", "-t", "riker-view-test", "-F", "#{client_width}");
    const owner = `env -u TMUX tmux -L ${s} attach -t proj:0`;
    tmux(
      host,
      "new-session",
      "-d",
      "-x",
      "200",
      "-y",
      "60",
      "-s",
      "owner",
      owner,
    );
    await until(() => clients(s).length === 2);
    await until(() => size() === "200x59");

    tmux(host, "resize-window", "-t", "riker:", "-x", "90", "-y", "28");
    await until(() => viewerWidth() === "90");
    await Bun.sleep(100);
    expect(size()).toBe("200x59");

    // Once you leave, the window fits the Canvas again.
    tmux(s, "select-window", "-t", "proj:1");
    await until(() => size() === "90x28");
  });

  test("moving a viewed window takes it out of the project, not the viewer", async () => {
    const { s, projId, outerId, windowId } = await withViewer();
    await new TmuxMux(s).moveWindow(windowId, projId, outerId);
    const holders = windows(s)
      .filter((w) => w.endsWith(` ${windowId}`))
      .map((w) => w.split(" ")[0]);
    expect(holders.sort()).toEqual(["outer", "riker-view-test"]);
  });

  // nvim's OSC 52 paste waits 10s for an answer, and on tmux's defaults it
  // gets one only while tmux holds a paste buffer. Through Riker's viewer, tmux
  // asks Riker's terminal, which answers from the clipboard.
  test("a pane's clipboard query is answered by Riker's terminal", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const projId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const argv = new TmuxMux(s).viewerArgv("riker-view-test", projId, windowId);
    const decoder = new TextDecoder();
    const viewer = new PtySession(argv, {
      cols: 100,
      rows: 30,
      env: { TMUX: "" },
      onData: (data) => {
        const replies = terminalReplies(
          decoder.decode(data, { stream: true }),
          {
            cursor: [0, 0],
            foreground: "#ffffff",
            background: "#000000",
            clipboard: () => "hello",
          },
        );
        if (replies) {
          viewer.write(replies);
        }
      },
      onExit: () => {},
    });
    try {
      await until(() => windows(s).includes(`riker-view-test ${windowId}`));
      expect(tmux(s, "show-options", "-sv", "set-clipboard")).toBe("on");
      expect(tmux(s, "show-options", "-sv", "get-clipboard")).toBe("request");

      const out = `${tmpdir()}/riker-osc52-${process.pid}`;
      rmSync(out, { force: true });
      const ask = `stty raw -echo; printf '\\033]52;c;?\\033\\\\'; dd bs=1 count=17 of=${out} 2>/dev/null`;
      tmux(s, "respawn-pane", "-k", "-t", windowId, "sh", "-c", ask);
      await until(() => (readText(out) ?? "").length >= 17);
      expect(readText(out)).toBe(`\x1b]52;c;${btoa("hello")}\x1b\\`);
      rmSync(out, { force: true });
    } finally {
      viewer.kill();
    }
  });

  // An image paste reaches Riker as an empty bracketed paste, and Claude Code
  // reads the image from the clipboard when it gets one. Through Riker's
  // viewer, tmux must pass the empty brackets on to the pane.
  test("an empty paste through Riker's viewer reaches the pane", async () => {
    const s = server("s");
    const out = `${tmpdir()}/riker-empty-paste-${process.pid}`;
    rmSync(out, { force: true });
    const want = "\x1b[200~\x1b[201~";
    tmux(
      s,
      "new-session",
      "-d",
      "-s",
      "proj",
      `stty raw -echo; printf '\\033[?2004h'; dd bs=1 count=${want.length} of=${out} 2>/dev/null; sleep 5`,
    );
    const projId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const argv = new TmuxMux(s).viewerArgv("riker-view-test", projId, windowId);
    const decoder = new TextDecoder();
    const modes = new TerminalModes();
    const viewer = new PtySession(argv, {
      cols: 100,
      rows: 30,
      env: { TMUX: "" },
      onData: (data) => modes.feed(decoder.decode(data, { stream: true })),
      onExit: () => {},
    });
    try {
      // tmux asks its own terminal for brackets once the pane has.
      await until(() => modes.bracketedPaste);
      viewer.write(modes.paste(""));
      await until(() => (readText(out) ?? "").length >= want.length);
      expect(readText(out)).toBe(want);
    } finally {
      viewer.kill();
      rmSync(out, { force: true });
    }
  });

  // The placeholder's pane is killed the moment it is made. A shell started
  // for it can take that hangup before it is ready and then wait on its
  // terminal forever (zsh does, reopening its tty by name), one orphan per
  // viewer. The default shell here survives a hangup on purpose: the
  // placeholder must still go when its pane does.
  test("the placeholder leaves no process behind its pane", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "keep");
    const dir = mkdtempSync(`${tmpdir()}/riker-placeholder-`);
    const shell = `${dir}/shell`;
    writeFileSync(shell, "#!/bin/sh\ntrap '' HUP\nexec sleep 30\n");
    chmodSync(shell, 0o755);
    tmux(s, "set-option", "-g", "default-shell", shell);
    tmux(s, "new-session", "-d", "-s", "ph", ...PLACEHOLDER_COMMAND);
    const pid = Number(tmux(s, "display", "-p", "-t", "ph:", "#{pane_pid}"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(pid).toBeGreaterThan(0);
      // Past exec, so the hangup reaches the command itself.
      await until(() =>
        ["cat", "sleep"].includes(
          tmux(s, "display", "-p", "-t", "ph:", "#{pane_current_command}"),
        ),
      );
      tmux(s, "kill-session", "-t", "ph");
      await until(() => !alive()).catch(() => {});
      expect(alive()).toBe(false);
    } finally {
      if (alive()) {
        process.kill(pid, "SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clipboard settings you chose are left alone", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    tmux(s, "set-option", "-s", "get-clipboard", "off");
    tmux(s, "set-option", "-s", "set-clipboard", "off");
    const projId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const argv = new TmuxMux(s).viewerArgv("riker-view-test", projId, windowId);
    const host = server("host");
    const shell = argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
    tmux(
      host,
      "new-session",
      "-d",
      "-x",
      "100",
      "-y",
      "30",
      "-s",
      "riker",
      shell,
    );
    await until(() => windows(s).includes(`riker-view-test ${windowId}`));
    expect(tmux(s, "show-options", "-sv", "get-clipboard")).toBe("off");
    expect(tmux(s, "show-options", "-sv", "set-clipboard")).toBe("off");
  });
});

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

describe.skipIf(!hasTmux)("split pane", () => {
  test("a diff viewer splits the viewed window, so the viewer shows it", async () => {
    const { s, windowId } = await withViewer();
    const claude = tmux(s, "display", "-p", "-t", windowId, "#{pane_id}");
    const mux = new TmuxMux(s);

    const paneId = await mux.splitPane({
      paneId: claude,
      cwd: "/tmp",
      argv: ["cat"],
      zoom: true,
    });
    expect(
      tmux(
        s,
        "display",
        "-p",
        "-t",
        "riker-view-test:",
        "#{pane_id} #{window_zoomed_flag}",
      ),
    ).toBe(`${paneId} 1`);
    expect(windows(s).filter((w) => w.endsWith(` ${windowId}`))).toHaveLength(
      2,
    );
    expect(await mux.paneAlive(paneId)).toBe(true);

    // Riker's lines still reach claude, not the viewer that has focus.
    await mux.sendLine(windowId, "hello");
    await until(() =>
      tmux(s, "capture-pane", "-p", "-t", claude).includes("hello"),
    );
    expect(tmux(s, "capture-pane", "-p", "-t", paneId)).not.toContain("hello");

    tmux(s, "kill-pane", "-t", paneId);
    expect(await mux.paneAlive(paneId)).toBe(false);
    expect(
      tmux(
        s,
        "display",
        "-p",
        "-t",
        windowId,
        "#{window_panes} #{window_zoomed_flag}",
      ),
    ).toBe("1 0");
  });

  test("the exit code reaches the file a waiting caller reads", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const claude = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    const exitFile = `${tmpdir()}/riker-pane-exit-${process.pid}`;
    const mux = new TmuxMux(s);

    const paneId = await mux.splitPane({
      paneId: claude,
      cwd: "/tmp",
      argv: ["sh", "-c", "exit 10"],
      zoom: false,
      exitFile,
    });
    await until(
      () =>
        !tmux(s, "list-panes", "-a", "-F", "#{pane_id}")
          .split("\n")
          .includes(paneId),
    );
    expect(readFileSync(exitFile, "utf8").trim()).toBe("10");
    rmSync(exitFile, { force: true });
  });

  test("a side pane opens beside the agent, is found again, and closing it leaves the agent", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj", "-x", "200", "-y", "50");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const agent = tmux(s, "display", "-p", "-t", windowId, "#{pane_id}");
    const mux = new TmuxMux(s);

    expect(await mux.taggedPane(windowId, "side")).toBeNull();
    const side = await mux.splitPane({
      paneId: windowId,
      cwd: "/tmp",
      argv: ["cat"],
      zoom: false,
      side: true,
      tag: "side",
    });
    expect(await mux.taggedPane(windowId, "side")).toBe(side);
    expect(await mux.taggedPane(windowId, "other")).toBeNull();
    // Beside, not under: both panes start on the window's top row.
    const tops = tmux(s, "list-panes", "-t", windowId, "-F", "#{pane_top}");
    expect(tops.split("\n")).toEqual(["0", "0"]);

    tmux(s, "select-pane", "-t", agent);
    await mux.selectPane(side);
    expect(tmux(s, "display", "-p", "-t", windowId, "#{pane_id}")).toBe(side);

    tmux(s, "send-keys", "-t", side, "C-d");
    await until(
      () =>
        !tmux(s, "list-panes", "-a", "-F", "#{pane_id}")
          .split("\n")
          .includes(side),
    );
    expect(await mux.paneAlive(agent)).toBe(true);
    expect(await mux.windowPanes(windowId)).toEqual([agent]);
    expect(await mux.taggedPane(windowId, "side")).toBeNull();
  });

  test("a tagged window says how to reach riker-tools", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    await new TmuxMux(s).tagWindow(windowId, 7);
    expect(tmux(s, "display", "-p", "-t", windowId, "#{@riker_task}")).toBe(
      "7",
    );
    expect(
      tmux(s, "display", "-p", "-t", windowId, "#{@riker_tools}"),
    ).toContain("riker-tools.ts");
  });
});

describe.skipIf(!hasTmux)("window panes", () => {
  test("lists a window's panes, and nothing for a window that is gone", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const pane = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    const mux = new TmuxMux(s);
    expect(await mux.windowPanes(windowId)).toEqual([pane]);
    tmux(s, "new-window", "-t", "proj:");
    tmux(s, "kill-window", "-t", windowId);
    expect(await mux.windowPanes(windowId)).toBeNull();
  });

  // A stand-in vim: sh under the name nvim, which is what ps reports.
  function fakeVim(): string {
    const dir = mkdtempSync(`${tmpdir()}/riker-vim-`);
    const bin = `${dir}/nvim`;
    symlinkSync("/bin/sh", bin);
    return bin;
  }

  test("vim has the keys only while it runs in the window's active pane", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const first = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    const mux = new TmuxMux(s);
    expect(await mux.vimFocused(windowId)).toBe(false);
    tmux(s, "split-window", "-t", first, `${fakeVim()} -c 'sleep 30; true'`);
    let focused = false;
    await until(
      () => focused,
      async () => {
        focused = await mux.vimFocused(windowId);
      },
    );
    expect(focused).toBe(true);
    tmux(s, "select-pane", "-t", first);
    expect(await mux.vimFocused(windowId)).toBe(false);
    tmux(s, "kill-window", "-t", windowId);
    expect(await mux.vimFocused(windowId)).toBe(false);
  });

  // The editor claude opens with ctrl+g runs in claude's own process group,
  // in claude's pane: tmux names the group's leader, never the editor.
  test("vim a program starts in its own pane has the keys", async () => {
    const s = server("s");
    const vim = fakeVim();
    tmux(
      s,
      "new-session",
      "-d",
      "-s",
      "proj",
      `sh -c "${vim} -c 'sleep 30; true'; true"`,
    );
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const mux = new TmuxMux(s);
    let focused = false;
    await until(
      () => focused,
      async () => {
        focused = await mux.vimFocused(windowId);
      },
    );
    expect(focused).toBe(true);
    expect(
      tmux(s, "display", "-p", "-t", "proj:", "#{pane_current_command}"),
    ).not.toBe("nvim");
  });

  test("while watching, the active pane holds until tmux says it changed", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const first = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    const mux = new TmuxMux(s);
    const inner = mux as unknown as {
      server: { cmd: (c: string, a: string[]) => Promise<readonly string[]> };
      activeWatched: boolean;
    };
    let asked = 0;
    const cmd = inner.server.cmd.bind(inner.server);
    inner.server.cmd = (c, a) => {
      if (c === "list-panes") {
        asked++;
      }
      return cmd(c, a);
    };
    const abort = new AbortController();
    const watching = mux.watch(() => {}, abort.signal);
    try {
      await until(() => inner.activeWatched);
      expect(await mux.vimFocused(windowId)).toBe(false);
      expect(await mux.vimFocused(windowId)).toBe(false);
      expect(asked).toBe(1);

      tmux(s, "split-window", "-t", first, `${fakeVim()} -c 'sleep 30; true'`);
      let focused = false;
      await until(
        () => focused,
        async () => {
          focused = await mux.vimFocused(windowId);
        },
      );
      const after = asked;
      expect(await mux.vimFocused(windowId)).toBe(true);
      expect(asked).toBe(after);

      tmux(s, "select-pane", "-t", first);
      await until(
        () => !focused,
        async () => {
          focused = await mux.vimFocused(windowId);
        },
      );
      expect(focused).toBe(false);
    } finally {
      abort.abort();
      await watching.catch(() => {});
    }
    expect(inner.activeWatched).toBe(false);
  });
});

describe.skipIf(!hasTmux)("state", () => {
  test("is one tmux command: sessions, tags, and each window once outside the viewer", async () => {
    const { s, projId, outerId, windowId } = await withViewer();
    const mux = new TmuxMux(s);
    await mux.tagSession(projId, 7);
    await mux.tagWindow(windowId, 42);
    const proto = TmuxMux.prototype as unknown as {
      cmd: (command: string, args: string[]) => Promise<readonly string[]>;
    };
    const cmd = spyOn(proto, "cmd");
    try {
      const state = await mux.state({ strict: true });
      expect(cmd).toHaveBeenCalledTimes(1);
      const byName = new Map(state.sessions.map((x) => [x.name, x]));
      expect(byName.get("proj")).toMatchObject({ id: projId, projectId: 7 });
      expect(byName.get("outer")).toMatchObject({
        id: outerId,
        projectId: null,
        viewer: false,
      });
      expect(byName.get("riker-view-test")?.viewer).toBe(true);
      const tagged = state.windows.filter((w) => w.id === windowId);
      expect(tagged).toEqual([
        {
          id: windowId,
          sessionId: projId,
          name: expect.any(String),
          taskId: 42,
        },
      ]);
      expect(state.windows.filter((w) => w.sessionId === projId)).toHaveLength(
        2,
      );
      expect(
        state.windows.every((w) => w.taskId === 42 || w.taskId === null),
      ).toBe(true);
    } finally {
      cmd.mockRestore();
    }
  });
});

describe.skipIf(!hasTmux)("strict state", () => {
  test("no server is empty, strict or not", async () => {
    const mux = new TmuxMux(server("none"));
    expect(await mux.state({ strict: true })).toEqual({
      sessions: [],
      windows: [],
    });
  });
});

describe.skipIf(!hasTmux)("host window", () => {
  function inPane(s: string, pane: string): Record<string, string> {
    const pid = tmux(s, "display", "-p", "-t", pane, "#{pid}");
    return { TMUX: `/tmp/whatever,${pid},0`, TMUX_PANE: pane };
  }

  async function hostWith(
    env: Record<string, string>,
    s: string,
  ): Promise<string | null> {
    const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
    Object.assign(process.env, env);
    try {
      return await new TmuxMux(s).hostWindow();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  }

  test("names the window Riker's own pane is in", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const pane = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    expect(await hostWith(inPane(s, pane), s)).toBe(windowId);
  });

  test("is nothing when Riker runs on another server, even with a pane id that exists here", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "proj");
    const pane = tmux(s, "display", "-p", "-t", "proj:", "#{pane_id}");
    expect(
      await hostWith({ TMUX: "/tmp/other,1,0", TMUX_PANE: pane }, s),
    ).toBeNull();
    expect(await hostWith({ TMUX: "", TMUX_PANE: "" }, s)).toBeNull();
  });
});

// A live server's socket file deleted under it: the server runs on, and the
// next new-session starts a second one at the same path. Riker's own pane is
// on the first, its agents on the second, and a jump must still find them.
describe.skipIf(!hasTmux)("a server that lost its socket", () => {
  const orphans: number[] = [];
  afterEach(() => {
    for (const pid of orphans.splice(0)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  });

  // Riker's pane on a fresh server whose socket file is then removed.
  function rikerOnLostServer(s: string) {
    tmux(s, "new-session", "-d", "-s", "riker", "cat");
    tmux(s, "new-session", "-d", "-s", "proj", "cat");
    const pane = tmux(s, "display", "-p", "-t", "riker:", "#{pane_id}");
    const pid = Number(tmux(s, "display", "-p", "#{pid}"));
    const path = tmux(s, "display", "-p", "#{socket_path}");
    orphans.push(pid);
    rmSync(path);
    return { env: { TMUX: `${path},${pid},0`, TMUX_PANE: pane }, pid, path };
  }

  async function withEnv<T>(
    env: Record<string, string>,
    run: () => Promise<T>,
  ): Promise<T> {
    const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
    Object.assign(process.env, env);
    try {
      return await run();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  }

  test("a jump says Riker's server lost its socket when a newer server holds the path", async () => {
    const s = server("lost");
    const host = rikerOnLostServer(s);
    // The second server, as the engine's new-session made it.
    Bun.spawnSync(
      [
        "tmux",
        "-L",
        s,
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-s",
        "agents",
        "cat",
      ],
      {
        env: { ...process.env, TMUX: "" },
      },
    );
    expect(Number(tmux(s, "display", "-p", "#{pid}"))).not.toBe(host.pid);
    const mux = new TmuxMux(s);
    const seen = await withEnv(host.env, async () => ({
      window: await mux.hostWindow(),
      server: await mux.hostServer(),
    }));
    expect(seen.window).toBeNull();
    expect(seen.server).toEqual({ at: "other", socket: host.path, lost: true });
  });

  test("Riker's own server remakes its socket instead of a second server starting", async () => {
    const s = server("lost");
    const host = rikerOnLostServer(s);
    const mux = new TmuxMux(s);
    const state = await withEnv(host.env, () => mux.state());
    expect(state.sessions.map((x) => x.name).sort()).toEqual(["proj", "riker"]);
    expect(Number(tmux(s, "display", "-p", "#{pid}"))).toBe(host.pid);
    expect(await withEnv(host.env, () => mux.hostServer())).toMatchObject({
      at: "here",
    });
  });

  test("a server not Riker's own is left alone", async () => {
    const s = server("lost");
    const host = rikerOnLostServer(s);
    const mux = new TmuxMux(s);
    const state = await withEnv({ TMUX: "", TMUX_PANE: "" }, () => mux.state());
    expect(state.sessions).toEqual([]);
    expect(
      await withEnv({ TMUX: "", TMUX_PANE: "" }, () => mux.hostServer()),
    ).toEqual({ at: "none" });
    expect(host.pid).toBeGreaterThan(0);
  });
});

describe.skipIf(!hasTmux)("paneInfo", () => {
  test("names the pane's session and process, and nothing for a pane that is gone", async () => {
    const s = server("s");
    tmux(s, "new-session", "-d", "-s", "mine");
    const pane = tmux(s, "display", "-p", "-t", "mine:", "#{pane_id}");
    const pid = Number(tmux(s, "display", "-p", "-t", "mine:", "#{pane_pid}"));
    const info = await new TmuxMux(s).paneInfo(pane);
    expect(info?.sessionName).toBe("mine");
    expect(info?.panePid).toBe(pid);
    expect(await new TmuxMux(s).paneInfo("%999")).toBeNull();
  });
});

// tmux 3.7 loops in its pane status drawing on a split window shown to two
// clients of different sizes (it hung the owner's server for good). This
// pins viewerMayHang to the tmux the tests run on, either way round.
describe.skipIf(!hasTmux)("viewer beside a terminal of another size", () => {
  // null when tmux did not answer in time: a hung server never does.
  function within(
    socket: string,
    ms: number,
    ...args: string[]
  ): string | null {
    const run = Bun.spawnSync(["tmux", "-L", socket, ...args], {
      env: { ...process.env, TMUX: "" },
      timeout: ms,
      killSignal: "SIGKILL",
    });
    return run.exitCode === 0 ? run.stdout.toString().trim() : null;
  }

  test("hangs the server exactly when viewerMayHang says so", async () => {
    const s = server("s");
    const host = server("host");
    tmux(s, "new-session", "-d", "-s", "proj", "-x", "200", "-y", "50", "cat");
    tmux(s, "set-option", "-g", "pane-border-status", "top");
    tmux(s, "split-window", "-h", "-t", "proj", "cat");
    const serverPid = Number(tmux(s, "display", "-p", "#{pid}"));
    const projId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    const mux = new TmuxMux(s);
    const version = await mux.version();

    // Your terminal on the project, then Riker's viewer at the sizes that hung.
    const attach = [
      "env",
      "-u",
      "TMUX",
      "tmux",
      "-L",
      s,
      "attach",
      "-t",
      "proj",
    ];
    const quote = (argv: string[]) =>
      argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
    tmux(
      host,
      "new-session",
      "-d",
      "-x",
      "115",
      "-y",
      "51",
      "-s",
      "you",
      quote(attach),
    );
    await until(
      () => (within(s, 1000, "list-clients") ?? "").split("\n").length === 1,
    );
    const viewer = mux.viewerArgv("riker-view-test", projId, windowId);
    tmux(
      host,
      "new-session",
      "-d",
      "-x",
      "68",
      "-y",
      "48",
      "-s",
      "riker",
      quote(viewer),
    );
    await Bun.sleep(1500);

    const answered = within(
      s,
      2000,
      "list-clients",
      "-F",
      "#{client_width}x#{client_height}",
    );
    try {
      expect({ version, hung: answered === null }).toEqual({
        version,
        hung: viewerMayHang(version),
      });
      if (answered !== null) {
        expect(answered.split("\n").sort()).toEqual(["115x51", "68x48"]);
      }
    } finally {
      // kill-server needs the server to answer; a hung one has to be killed.
      if (answered === null) {
        process.kill(serverPid, "SIGKILL");
      }
    }
  }, 20_000);
});

// tmux refuses a command over about 16KB ("command too long"); a review's
// brief (PR body, diff, threads) is easily more.
describe.skipIf(!hasTmux)("long text", () => {
  test("a start whose brief is past tmux's limit still opens its window", async () => {
    store = freshHome();
    const s = server("big");
    tmux(s, "new-session", "-d", "-s", "proj");
    const sessionId = tmux(s, "display", "-p", "-t", "proj:", "#{session_id}");
    const task = store.createTask({
      title: "Review #12",
      kind: "coding",
      channel: "github",
      summary: "+ a changed line of the pull request under review\n".repeat(
        2000,
      ),
    });
    const launch = codingLaunch(store, config(), task, {
      note: "look at the parser first ".repeat(400),
    });
    const mux = new TmuxMux(s);
    // Same command line, with a program that exits instead of claude.
    const window = await mux.newWindow({
      sessionId,
      name: "review",
      cwd: tmpdir(),
      env: launch.env,
      argv: ["true", ...launch.argv.slice(1)],
    });
    expect(windows(s)).toContain(`proj ${window.id}`);
  });

  test("a line past tmux's limit reaches the pane whole", async () => {
    const s = server("paste");
    const out = `${tmpdir()}/riker-paste-${process.pid}`;
    rmSync(out, { force: true });
    // Raw, so the line is not cut at the terminal's canonical limit.
    tmux(
      s,
      "new-session",
      "-d",
      "-s",
      "proj",
      `stty raw -echo; head -c 60001 > ${out}`,
    );
    const windowId = tmux(s, "display", "-p", "-t", "proj:", "#{window_id}");
    // The shell makes the file once stty is done: a line sent before then is
    // cut.
    await until(() => existsSync(out));
    const text = "b".repeat(60000);
    await new TmuxMux(s).sendLine(windowId, text);
    await until(() => {
      try {
        return readFileSync(out, "utf8").length === 60001;
      } catch {
        return false;
      }
    });
    expect(readFileSync(out, "utf8")).toBe(`${text}\r`);
    rmSync(out, { force: true });
  });
});
