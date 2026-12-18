// A PR is held by at most one open task: the store answers with the holder,
// and the database refuses any write that would make a second one, from
// any connection (docs/pr-hold-design.md).

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { openDb, PR_HELD } from "../src/db";
import { EdgeKind } from "../src/edges";
import { Db } from "../src/engine-layer";
import { reviewFromPr } from "../src/review-from-pr";
import { makeStore, type Store } from "../src/store";
import { Kind, TaskStatus, TurnRole } from "../src/types";
import { freshHome } from "./support/helpers";

const PR = "https://github.com/acme/app/pull/4";
const KEY = "github:acme/app#4";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

function task(s: Store = store, url?: string) {
  return s.createTask({
    title: "t",
    kind: Kind.coding,
    channel: "owner",
    url: url ?? null,
  });
}

// Every PR more than one open task holds.
function doubleHolds(s: Store = store): string[] {
  return (
    s.db
      .query(
        `SELECT e.to_key FROM edges e
         JOIN tasks t ON e.from_key = 'task:' || t.id
         WHERE e.kind IN ('works_on', 'reviews')
           AND t.status IN ('open', 'later')
         GROUP BY e.to_key HAVING count(*) > 1`,
      )
      .all() as { to_key: string }[]
  ).map((r) => r.to_key);
}

function kinds(taskId: number): string[] {
  return store
    .edgesOfTask(taskId)
    .filter((e) => e.to_key === KEY)
    .map((e) => e.kind);
}

function triggers(taskId: number): string[] {
  return store
    .turnsForTask(taskId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);
}

function thrown(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return String(e);
  }
  return "";
}

describe("the store keeps one open holder", () => {
  test("a task made with a held PR as its URL links it and is told", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const b = task(store, PR);
    expect(doubleHolds()).toEqual([]);
    expect(store.holderOf(KEY)?.id).toBe(a.id);
    expect(store.getTask(b.id)!.url).toBe(PR);
    expect(kinds(b.id)).toEqual([EdgeKind.refs]);
    expect(triggers(b.id)).toEqual([
      "acme/app#4 is held by RIKER-0001, so this task links it and does not hold it.",
    ]);
  });

  test("a URL changed to a held PR links it, and says so once", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const b = task();
    store.updateTask(b.id, { url: PR });
    store.updateTask(b.id, { url: PR, title: "again" });
    expect(doubleHolds()).toEqual([]);
    expect(kinds(b.id)).toEqual([EdgeKind.refs]);
    expect(triggers(b.id)).toHaveLength(1);
  });

  test("a task's own URL still holds a PR nobody else holds", () => {
    const a = task(store, PR);
    expect(store.holderOf(KEY)?.id).toBe(a.id);
    expect(triggers(a.id)).toEqual([]);
  });

  test("a reopened task beside a new holder links the PR", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    store.updateTask(a.id, { status: TaskStatus.done });
    const b = task();
    expect(store.addEdge(b.id, EdgeKind.worksOn, PR, "you")).toBeNull();
    store.reopen(a.id);
    expect(store.getTask(a.id)!.status).toBe(TaskStatus.open);
    expect(doubleHolds()).toEqual([]);
    expect(store.holderOf(KEY)?.id).toBe(b.id);
    expect(kinds(a.id)).toEqual([EdgeKind.refs]);
    expect(triggers(a.id)).toContain(
      "acme/app#4 stayed with RIKER-0002, so this task links it now.",
    );
  });

  test("a done task put off to later lets the new holder keep it", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.reviews, PR, "you");
    store.updateTask(a.id, { status: TaskStatus.done });
    const b = task();
    store.addEdge(b.id, EdgeKind.worksOn, PR, "you");
    store.remindAt(a.id, "2026-12-20T09:00:00.000Z");
    expect(doubleHolds()).toEqual([]);
    expect(store.holderOf(KEY)?.id).toBe(b.id);
  });

  test("a reopened task nobody took the PR from holds it again", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    store.updateTask(a.id, { status: TaskStatus.done });
    store.reopen(a.id);
    expect(store.holderOf(KEY)?.id).toBe(a.id);
  });
});

describe("takeOver", () => {
  test("with the holder it saw, the PR moves and the old holder links it", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const b = task();
    expect(store.takeOver(b.id, EdgeKind.reviews, PR, a.id, "owner")).toBe(
      null,
    );
    expect(store.holderOf(KEY)?.id).toBe(b.id);
    expect(kinds(a.id)).toEqual([EdgeKind.refs]);
    expect(kinds(b.id)).toEqual([EdgeKind.reviews]);
  });

  test("with a holder that changed since, it refuses and names the new one", () => {
    const a = task();
    const b = task();
    // The caller saw nobody holding it, then awaited; a took it meanwhile.
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    expect(
      store.takeOver(b.id, EdgeKind.reviews, PR, null, "owner")?.heldBy.id,
    ).toBe(a.id);
    expect(store.holderOf(KEY)?.id).toBe(a.id);
    expect(kinds(b.id)).toEqual([]);
  });

  test("a holder whose own URL is the PR keeps it", () => {
    const a = task(store, PR);
    const b = task();
    expect(
      store.takeOver(b.id, EdgeKind.reviews, PR, a.id, "owner")?.heldBy.id,
    ).toBe(a.id);
    expect(store.holderOf(KEY)?.id).toBe(a.id);
  });

  test("a review from a PR another task works on takes it over", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const made = reviewFromPr(store, PR, a);
    expect("task" in made && made.made).toBe(true);
    const review = "task" in made ? made.task.id : -1;
    expect(store.holderOf(KEY)?.id).toBe(review);
    expect(kinds(a.id)).toEqual([EdgeKind.refs]);
    expect(doubleHolds()).toEqual([]);
  });
});

describe("the database refuses a second holder", () => {
  const insert = (s: Store, from: string) =>
    s.db
      .query(
        `INSERT INTO edges (from_key, kind, to_key, by, at)
         VALUES (?, 'works_on', '${KEY}', 'x', 't')`,
      )
      .run(from);

  test("a raw hold write is refused, and a link is not", () => {
    const a = task();
    const b = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    expect(thrown(() => insert(store, `task:${b.id}`))).toContain(PR_HELD);
    expect(thrown(() => store.addEdge(b.id, EdgeKind.refs, PR, "you"))).toBe(
      "",
    );
    expect(doubleHolds()).toEqual([]);
  });

  test("a task saying its own hold again passes", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    expect(thrown(() => store.addEdge(a.id, EdgeKind.worksOn, PR, "x"))).toBe(
      "",
    );
  });

  test("a closed task may keep its hold edge beside an open holder", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const b = task();
    store.updateTask(b.id, { status: TaskStatus.done });
    expect(thrown(() => insert(store, `task:${b.id}`))).toBe("");
  });

  test("a raw status change that reopens a second holder is refused", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    store.updateTask(a.id, { status: TaskStatus.done });
    const b = task();
    store.addEdge(b.id, EdgeKind.worksOn, PR, "you");
    expect(
      thrown(() =>
        store.db
          .query("UPDATE tasks SET status = 'open' WHERE id = ?")
          .run(a.id),
      ),
    ).toContain(PR_HELD);
  });

  test("from a second connection, plain or after a stale read", async () => {
    const file = join(process.env.RIKER_HOME!, "two.db");
    const one = makeStore(openDb(file));
    const two = makeStore(openDb(file));
    const a = task(one);
    const b = task(one);
    const c = task(one);
    two.db.exec("BEGIN");
    expect(two.holderOf(KEY)).toBeNull();
    await Bun.sleep(1);
    insert(one, `task:${a.id}`);
    // The stale snapshot cannot become a write at all.
    expect(thrown(() => insert(two, `task:${b.id}`))).toContain(
      "database is locked",
    );
    two.db.exec("ROLLBACK");
    expect(thrown(() => insert(two, `task:${c.id}`))).toContain(PR_HELD);
    expect(doubleHolds(one)).toEqual([]);
    one.db.close();
    two.db.close();
  });

  test("Db.batch fails with PrHeld on a write that skipped the check", async () => {
    const a = task();
    const b = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const tag = await Effect.runPromise(
      Db.batch((s) => insert(s, `task:${b.id}`)).pipe(
        Effect.as("written"),
        Effect.catchTag("PrHeld", () => Effect.succeed("held")),
        Effect.provide(Db.layer(store)),
      ),
    );
    expect(tag).toBe("held");
  });
});

describe("a file from before the triggers", () => {
  test("keeps the newest open holder and links the others", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const first = makeStore(openDb(file));
    const a = task(first);
    const b = task(first);
    const closed = task(first);
    first.updateTask(closed.id, { status: TaskStatus.done });
    first.db.close();
    // An older Riker wrote edges with no triggers to stop it.
    const raw = new Database(file);
    raw.exec("DROP TRIGGER edges_hold_one; DROP TRIGGER tasks_hold_one");
    for (const id of [a.id, b.id, closed.id]) {
      raw
        .query(
          `INSERT INTO edges (from_key, kind, to_key, by, at)
           VALUES (?, 'works_on', '${KEY}', 'x', '2026-12-01T00:00:00.000Z')`,
        )
        .run(`task:${id}`);
    }
    raw.close();
    const again = makeStore(openDb(file));
    expect(doubleHolds(again)).toEqual([]);
    expect(again.holderOf(KEY)?.id).toBe(b.id);
    const edges = (id: number) =>
      (
        again.db
          .query("SELECT kind, at FROM edges WHERE from_key = ?")
          .all(`task:${id}`) as { kind: string; at: string }[]
      ).map((e) => `${e.kind} ${e.at}`);
    expect(edges(a.id)).toEqual(["refs 2026-12-01T00:00:00.000Z"]);
    expect(edges(closed.id)).toEqual(["works_on 2026-12-01T00:00:00.000Z"]);
    again.db.close();
  });
});
