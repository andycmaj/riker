import { beforeEach, describe, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { Lane } from "../src/lanes";
import { handleDone } from "../src/hooks";
import { buildRail, flattenRail, localDay } from "../src/rail";
import { type Store, taskRef } from "../src/store";
import { Kind, SessionKind, TaskStatus, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: {} });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const move = async (verb: string, args: Record<string, string>, by = "you") => {
  const m = store.enqueueMove(verb, args, by);
  await engine.drainMoves();
  return store.getMove(m.id)!;
};

const triggers = (id: number) =>
  store
    .turnsForTask(id)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

function laneOfTask(id: number) {
  const item = flattenRail(
    buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: NOW,
      blockers: store.allBlockers(),
    }),
  ).find((i) => i.key === `t${id}`);
  return item?.type === "task" ? item.lane : null;
}

describe("blocked on another task", () => {
  test("a task blocked on two hears as each closes, and leaves the lane when none is left", async () => {
    const waits = engine.desk.newTask("ship", Kind.task);
    const a = engine.desk.newTask("api", Kind.task);
    const b = engine.desk.newTask("docs", Kind.task);
    const ref = taskRef;
    expect(
      (await move("block_on", { task: ref(waits.id), on: ref(a.id) })).status,
    ).toBe("done");
    await move("block_on", { task: ref(waits.id), on: ref(b.id) });
    expect(laneOfTask(waits.id)).toBe(Lane.blocked);
    await move("done", { task: ref(a.id) });
    expect(triggers(waits.id).at(-1)).toBe(
      `${ref(a.id)} done: api; still blocked by ${ref(b.id)}`,
    );
    expect(laneOfTask(waits.id)).toBe(Lane.blocked);
    await engine.desk.run(engine.desk.ignore(b.id));
    expect(triggers(waits.id).at(-1)).toBe(
      `${ref(b.id)} dropped: docs; nothing blocks this now`,
    );
    expect(store.blockersOf(waits.id)).toEqual([]);
    expect(laneOfTask(waits.id)).toBe(Lane.yours);
  });

  test("no self, no cycles, no closed blockers", async () => {
    const a = engine.desk.newTask("a", Kind.task);
    const b = engine.desk.newTask("b", Kind.task);
    const c = engine.desk.newTask("c", Kind.task);
    const ref = taskRef;
    await move("block_on", { task: ref(a.id), on: ref(b.id) });
    await move("block_on", { task: ref(b.id), on: ref(c.id) });
    expect(
      (await move("block_on", { task: ref(a.id), on: ref(a.id) })).result,
    ).toContain("itself");
    expect(
      (await move("block_on", { task: ref(c.id), on: ref(a.id) })).result,
    ).toContain("already waits on");
    await move("done", { task: ref(c.id) });
    expect(
      (await move("block_on", { task: ref(a.id), on: ref(c.id) })).result,
    ).toContain("is done already");
    expect((await move("unblock", { task: ref(a.id) })).result).toContain(
      `no longer blocked by ${ref(b.id)}`,
    );
    expect(store.blockersOf(a.id)).toEqual([]);
  });

  test("an agent may block its own task; an agent that closes its task frees what waits on it", async () => {
    const waits = engine.desk.newTask("ship", Kind.coding);
    const blocker = engine.desk.newTask("api", Kind.coding);
    const ref = taskRef;
    const by = `agent ${ref(waits.id)}`;
    expect(
      (await move("block_on", { task: ref(waits.id), on: ref(blocker.id) }, by))
        .status,
    ).toBe("done");
    store.createSession({
      id: "s",
      taskId: blocker.id,
      kind: SessionKind.tmux,
      cwd: "/",
      startedBy: "riker",
    });
    handleDone(
      store,
      { taskId: blocker.id, sessionId: "s" },
      { summary: "api shipped" },
    );
    expect(store.blockersOf(waits.id)).toEqual([]);
    expect(triggers(waits.id).at(-1)).toContain("nothing blocks this now");
  });
});

describe("Wins", () => {
  test("five a day, by the owner's day; the sixth is refused; a new day starts empty", async () => {
    const day = new Date(2026, 10, 15, 9);
    const ids = Array.from(
      { length: 6 },
      (_, i) => engine.desk.newTask(`t${i}`, Kind.task).id,
    );
    for (const id of ids.slice(0, 5)) {
      expect(engine.desk.setWin(id, true, day).ok).toBe(true);
    }
    const sixth = engine.desk.setWin(ids[5], true, day);
    expect(sixth.ok).toBe(false);
    expect(sixth.text).toContain("unpin one first");
    expect(engine.desk.toggleWin(ids[0], day).text).toContain(
      "no longer a Win",
    );
    expect(engine.desk.setWin(ids[5], true, day).ok).toBe(true);
    expect(store.winsOn("2026-11-15")).toEqual([...ids.slice(1, 5), ids[5]]);
    expect(store.winsOn("2026-11-16")).toEqual([]);
  });

  // The Wins heading on the rail, as the owner sees it on that day.
  const railWins = (day: Date) =>
    buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: day,
      wins: store.winsOn(localDay(day)),
    }).find((s) => s.section === "wins")?.items ?? [];

  const fiveWins = (day: Date) => {
    const ids = Array.from(
      { length: 5 },
      (_, i) => engine.desk.newTask(`w${i}`, Kind.task).id,
    );
    for (const id of ids) {
      expect(engine.desk.setWin(id, true, day).ok).toBe(true);
    }
    return ids;
  };

  test("a dropped Win frees its slot: a sixth pin goes in, and the rail and the pin agree", () => {
    const day = new Date(2026, 10, 15, 9);
    const ids = fiveWins(day);
    store.updateTask(ids[2], {
      status: TaskStatus.dropped,
      closed_by: "agent",
    });
    expect(railWins(day)).toHaveLength(4);

    const sixth = engine.desk.newTask("sixth", Kind.task).id;
    expect(engine.desk.setWin(sixth, true, day)).toEqual({
      ok: true,
      text: `${taskRef(sixth)} is a Win today (5/5)`,
    });
    expect(railWins(day)).toHaveLength(5);
    // The dropped one's pin stays, for the Wins tab's history of the day.
    expect(store.winsOn("2026-11-15")).toEqual([...ids, sixth]);

    const seventh = engine.desk.newTask("seventh", Kind.task).id;
    expect(engine.desk.setWin(seventh, true, day).text).toBe(
      "Today has 5 Wins: unpin one first",
    );
  });

  test("a done Win keeps its slot: the sixth pin is still refused", () => {
    const day = new Date(2026, 10, 15, 9);
    const ids = fiveWins(day);
    store.updateTask(ids[2], { status: TaskStatus.done, closed_by: "you" });
    expect(railWins(day)).toHaveLength(5);

    const sixth = engine.desk.newTask("sixth", Kind.task).id;
    const refused = engine.desk.setWin(sixth, true, day);
    expect(refused.ok).toBe(false);
    expect(refused.text).toBe("Today has 5 Wins: unpin one first");
    expect(store.winsOn("2026-11-15")).not.toContain(sixth);
  });

  test("a dropped or system task cannot be pinned: the rail would not list it", () => {
    const day = new Date(2026, 10, 15, 9);
    const dropped = engine.desk.newTask("dropped", Kind.task).id;
    store.updateTask(dropped, { status: TaskStatus.dropped, closed_by: "you" });
    const system = engine.desk.newTask("system", Kind.system).id;

    expect(engine.desk.setWin(dropped, true, day)).toEqual({
      ok: false,
      text: `${taskRef(dropped)} is dropped: it cannot be a Win`,
    });
    expect(engine.desk.setWin(system, true, day)).toEqual({
      ok: false,
      text: `${taskRef(system)} is a system task: it cannot be a Win`,
    });
    expect(store.winsOn("2026-11-15")).toEqual([]);
  });

  test("a dropped Win reopened after its slot was taken makes six; pinning waits until the day is back under five", () => {
    const day = new Date(2026, 10, 15, 9);
    const ids = fiveWins(day);
    store.updateTask(ids[0], {
      status: TaskStatus.dropped,
      closed_by: "agent",
    });
    const sixth = engine.desk.newTask("sixth", Kind.task).id;
    expect(engine.desk.setWin(sixth, true, day).ok).toBe(true);

    store.updateTask(ids[0], { status: TaskStatus.open, closed_by: null });
    // Still pinned, and shown: the owner sees all six and picks what goes.
    expect(railWins(day)).toHaveLength(6);
    const next = engine.desk.newTask("next", Kind.task).id;
    expect(engine.desk.setWin(next, true, day).text).toBe(
      "Today has 6 Wins: unpin one first",
    );

    engine.desk.setWin(ids[1], false, day);
    expect(engine.desk.setWin(next, true, day).text).toBe(
      "Today has 5 Wins: unpin one first",
    );
    engine.desk.setWin(ids[2], false, day);
    expect(engine.desk.setWin(next, true, day)).toEqual({
      ok: true,
      text: `${taskRef(next)} is a Win today (5/5)`,
    });
  });

  test("carryWin pins an earlier day's open Win for today; a closed one, or a sixth, is refused", () => {
    const yesterday = new Date(2026, 10, 14, 17);
    const day = new Date(2026, 10, 15, 9);
    const open = engine.desk.newTask("open", Kind.task).id;
    const done = engine.desk.newTask("done", Kind.task).id;
    engine.desk.setWin(open, true, yesterday);
    engine.desk.setWin(done, true, yesterday);
    store.updateTask(done, { status: TaskStatus.done, closed_by: "you" });

    const carried = engine.desk.carryWin(open, day);
    expect(carried).toEqual({
      ok: true,
      text: `${taskRef(open)} is a Win today (1/5)`,
    });
    expect(engine.desk.carryWin(open, day).text).toContain(
      "is a Win today already",
    );
    const closed = engine.desk.carryWin(done, day);
    expect(closed.ok).toBe(false);
    expect(closed.text).toContain("is done: nothing to carry");
    // Yesterday's Wins stay as they were.
    expect(store.winsOn("2026-11-14")).toEqual([open, done]);
    expect(store.winsOn("2026-11-15")).toEqual([open]);

    for (let i = 0; i < 4; i++) {
      engine.desk.setWin(engine.desk.newTask(`t${i}`, Kind.task).id, true, day);
    }
    const again = engine.desk.newTask("again", Kind.task).id;
    engine.desk.setWin(again, true, yesterday);
    const full = engine.desk.carryWin(again, day);
    expect(full.ok).toBe(false);
    expect(full.text).toBe("Today has 5 Wins: unpin one first");
    expect(store.winsOn("2026-11-15")).not.toContain(again);
  });

  test("the win move pins and unpins; an agent may not", async () => {
    const t = engine.desk.newTask("t", Kind.task);
    const ref = taskRef(t.id);
    expect((await move("win", { task: ref })).result).toContain(
      "is a Win today (1/5)",
    );
    expect((await move("win", { task: ref, off: "yes" })).result).toContain(
      "no longer",
    );
    expect((await move("win", { task: ref }, `agent ${ref}`)).result).toContain(
      "the owner's move",
    );
  });
});
