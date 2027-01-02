import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { openDb } from "../src/db";
import { Engine as EngineService } from "../src/engine-layer";
import { makeStore, type Store } from "../src/store";
import { Kind, SessionKind, TaskStatus, type TaskEventRow } from "../src/types";
import { TEST_NOW, withClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome } from "./support/helpers";
import { useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
});

const HOUR = 3_600_000;
const at = (ms: number) => new Date(TEST_NOW.getTime() + ms).toISOString();

const events = (taskId: number) =>
  store.db
    .query("SELECT kind, at FROM task_events WHERE task_id = ? ORDER BY id")
    .all(taskId) as Pick<TaskEventRow, "kind" | "at">[];

const task = (title: string) =>
  store.createTask({ title, kind: Kind.general, channel: "owner" });

// Date is not frozen in this file, so a stamp at TEST_NOW came from the
// layer's TestClock and from nothing else.
describe("under the engine's layer", () => {
  test("one TestClock.adjust moves the store's rows and every task event", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        yield* EngineService;
        const t = task("Stamped");
        const blocker = task("Blocker");
        expect(t.created_at).toBe(at(0));

        yield* TestClock.adjust("1 hour");
        store.addBlocker(t.id, blocker.id, "you");
        store.createSession({
          id: "s1",
          taskId: t.id,
          // A chat session: the engine's reconcile ends a tmux one that has
          // no window, which is an event of its own.
          kind: SessionKind.chat,
          cwd: "/tmp",
          startedBy: "riker",
        });

        yield* TestClock.adjust("1 hour");
        store.removeBlocker(t.id, blocker.id);
        store.updateSession("s1", { result: "did it" });
        store.updateTask(t.id, { merged_at: null });
        store.updateTask(t.id, { merged_at: at(2 * HOUR) });

        yield* TestClock.adjust("1 hour");
        store.updateTask(t.id, { merged_at: null });
        store.updateTask(t.id, { status: TaskStatus.done });
        store.updateTask(t.id, { status: TaskStatus.open });

        expect(store.getSession("s1")?.started_at).toBe(at(HOUR));
        expect(events(t.id)).toEqual([
          { kind: "created", at: at(0) },
          { kind: "blocked", at: at(HOUR) },
          { kind: "unblocked", at: at(2 * HOUR) },
          { kind: "finished", at: at(2 * HOUR) },
          { kind: "merged", at: at(2 * HOUR) },
          { kind: "unmerged", at: at(3 * HOUR) },
          { kind: "done", at: at(3 * HOUR) },
          { kind: "reopened", at: at(3 * HOUR) },
        ]);
      }),
    ));

  test("the store leaves the layer's clock when the layer closes", async () => {
    await runEngine(
      engineTest(store, fake),
      EngineService.use((e) => e.idle),
    );
    const later = new Date("2026-12-01T10:00:00Z");
    const t = await withClock(later, () => task("After"));
    expect(t.created_at).toBe(later.toISOString());
  });
});

describe("outside the layer", () => {
  test("a frozen Date stamps the events that SQLite's own clock stamped", () =>
    withClock(TEST_NOW, () => {
      const t = task("Waits");
      const blocker = task("Blocker");
      store.addBlocker(t.id, blocker.id, "you");
      store.removeBlocker(t.id);
      store.updateTask(t.id, { status: TaskStatus.dropped });
      expect(events(t.id).map((e) => e.at)).toEqual([
        at(0),
        at(0),
        at(0),
        at(0),
      ]);
    }));

  test("unblocked is written once, when the task waits on none", () =>
    withClock(TEST_NOW, () => {
      const t = task("Waits on two");
      const a = task("A");
      const b = task("B");
      store.addBlocker(t.id, a.id, "you");
      store.addBlocker(t.id, b.id, "you");
      store.removeBlocker(t.id, a.id);
      store.removeBlocker(t.id, a.id);
      expect(events(t.id).map((e) => e.kind)).toEqual(["created", "blocked"]);
      store.removeBlocker(t.id);
      store.removeBlocker(t.id);
      expect(events(t.id).map((e) => e.kind)).toEqual([
        "created",
        "blocked",
        "unblocked",
      ]);
    }));

  test("a file with the old unblocked trigger loses it at the next open", () => {
    const file = join(mkdtempSync(join(tmpdir(), "riker-clock-")), "riker.db");
    const old = openDb(file);
    old.exec(`CREATE TRIGGER ev_task_unblocked AFTER DELETE ON task_blockers
      BEGIN
        INSERT INTO task_events (task_id, kind, at)
        VALUES (OLD.task_id, 'unblocked', 'sqlite now');
      END;`);
    old.close();
    const reopened = makeStore(openDb(file));
    const t = reopened.createTask({
      title: "Old file",
      kind: Kind.general,
      channel: "owner",
    });
    const blocker = reopened.createTask({
      title: "Blocker",
      kind: Kind.general,
      channel: "owner",
    });
    reopened.addBlocker(t.id, blocker.id, "you");
    reopened.removeBlocker(t.id);
    const unblocked = reopened.db
      .query(
        "SELECT at FROM task_events WHERE task_id = ? AND kind = 'unblocked'",
      )
      .all(t.id) as { at: string }[];
    expect(unblocked).toHaveLength(1);
    expect(unblocked[0].at).not.toBe("sqlite now");
    reopened.db.close();
  });
});
