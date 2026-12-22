import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { sessionStarted } from "@riker/core/lifecycle";
import type { Store } from "@riker/core/store";
import { SessionKind } from "@riker/core/types";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// The demo's "September overtime" (task 5) is a general task whose agent
// waits on you; nothing selects it at start.
const ID = 5;
const TITLE = "September overtime";

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-rail-refresh-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  // Writes redraw once their burst is over (riker.tsx coalesces bumps); a
  // write from another process is seen on the 400ms data_version poll.
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  // The row's lines and the one under them, rail column only.
  const row = () => {
    const lines = setup
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(0, 46));
    const at = lines.findIndex((l) => l.includes(TITLE));
    return lines.slice(at, at + 3);
  };
  return { setup, settle, row };
}

test("a row's lane follows writes from this process and from another", async () => {
  const { settle, row } = await boot();
  expect(row()[0]).toContain("◆");

  store.updateTask(ID, { agent_state: "idle" });
  await settle();
  expect(row()[0]).toContain("◇");
  // The lane is the mark; under the title is what its agent asked last,
  // then the ref and age.
  expect(row()[1]).toContain("Which sites");
  expect(row()[1]).not.toContain("agent");
  expect(row()[2]).toMatch(/\sRIKER-0005 \S+\s*$/);

  // As an agent's hook through riker-tools would: its own connection.
  const proc = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { Database } from "bun:sqlite";
       new Database(process.env.RIKER_HOME + "/riker.db")
         .query("UPDATE tasks SET agent_state = 'waiting' WHERE id = ${ID}").run();`,
    ],
    { env: { ...process.env } },
  );
  expect(proc.exitCode).toBe(0);
  await settle(600);
  expect(row()[0]).toContain("◆");
  expect(row()[1]).not.toContain("agent");
});

// The next step takes the place of the lane's stock words; with none known
// the row says what it said before.
test("a ready task's row says its next step, else that it is yours to close", async () => {
  const { settle, row } = await boot();
  store.db.run("UPDATE turns SET next = NULL WHERE task_id = ?", [ID]);
  store.updateTask(ID, { agent_state: "ready" });
  await settle();
  expect(row()[1]).toContain("ready: yours to close");
  store.addNote("agent", "note", "Pushed. Next: ask Ruth for the rota", ID);
  await settle();
  expect(row()[1]).toContain("next: ask Ruth for the rota");
  expect(row()[2]).toMatch(/\sRIKER-0005 \S+\s*$/);
  // A plain lane with no step says nothing its mark does not.
  store.db.run("DELETE FROM notes WHERE task_id = ?", [ID]);
  store.updateTask(ID, { agent_state: "idle" });
  await settle();
  expect(row()[1]).toMatch(/\sRIKER-0005 \S+\s*$/);
});

// What the lane's mark cannot say is a line under the title: who blocks
// it. The ref line moves down under it.
test("a blocked task names its blockers under its title", async () => {
  const { settle, row } = await boot();
  store.updateTask(ID, { agent_state: "idle" });
  store.addBlocker(ID, 8, "owner");
  await settle();
  expect(row()[0]).toContain("⊘");
  expect(row()[1]).toContain("blocked by RIKER-0008");
  expect(row()[2]).toMatch(/\sRIKER-0005 \S+\s*$/);
});

// Working outranks merged; the detail line says it landed.
test("a merged task whose agent still works says merged", async () => {
  const { settle, row } = await boot();
  store.updateTask(ID, {
    agent_state: "working",
    merged_at: NOW.toISOString(),
  });
  await settle();
  expect(row()[1]).toContain("merged, agent working");
});

// An idle agent that committed with no done says so before the owner
// closes it: closing writes no write-up of its own.
test("an idle agent with commits since its last write-up asks whether it finished", async () => {
  const { settle, row } = await boot();
  sessionStarted(store, {
    id: "sess-unwritten",
    taskId: ID,
    kind: SessionKind.tmux,
    cwd: "/w",
    startedBy: "owner",
  });
  store.updateTask(ID, { agent_state: "idle" });
  await settle();
  expect(row()[1]).not.toContain("no done yet");
  store.updateSession("sess-unwritten", { unwritten_commits: 2 });
  await settle();
  expect(row()[0]).toContain("◇");
  expect(row()[1]).toContain("finished? no done yet");
  expect(row()[2]).toMatch(/\sRIKER-0005 \S+\s*$/);
});

// The ▸ on the selected row sits beside its lane mark, not over it, so a
// lane move shows on the row you are watching.
test("the selected row keeps its lane mark beside the ▸", async () => {
  const { settle, row, setup } = await boot();
  // Home is selected at start; the cursor walks down to this row.
  for (const key of ["j", "j"]) {
    setup.mockInput.pressKey(key);
    await settle();
  }
  setup.mockInput.pressEnter();
  await settle();
  expect(row()[0]).toContain("▸");
  expect(row()[0]).toContain("◆");

  store.updateTask(ID, { agent_state: "idle" });
  await settle();
  expect(row()[0]).toContain("▸");
  expect(row()[0]).toContain("◇");
});

// The detail line reads with the title: its bar is the title line's (the
// lane's color), and only the ref line under it wears the priority's.
test("a detail line's bar matches the title line's", async () => {
  const { settle, row, setup } = await boot();
  store.updateTask(ID, { agent_state: "idle" });
  store.addBlocker(ID, 8, "owner");
  await settle();
  const frame = setup.captureCharFrame().split("\n");
  const at = frame.findIndex((l) => l.includes(TITLE));
  // Bar, a gap, then the lane's mark.
  const col = frame[at].indexOf("⊘") - 2;
  const spans = setup.captureSpans().lines;
  const barBg = (line: number) => {
    let x = 0;
    for (const s of spans[line].spans) {
      if (col < x + s.text.length) {
        return s.bg;
      }
      x += s.text.length;
    }
    throw new Error(`no span at column ${col}`);
  };
  expect(row()[1]).toContain("blocked by");
  expect(barBg(at + 1).equals(barBg(at))).toBe(true);
  // An urgent task: the ref line's bar is the priority's, not the lane's.
  expect(barBg(at + 2).equals(barBg(at))).toBe(false);
});
