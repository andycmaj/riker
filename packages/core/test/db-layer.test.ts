// A store is made over one database by whoever owns it and handed down:
// two stores keep their own rows and their own listeners, the Db layer
// opens, migrates and closes riker.db and makes the store over it, and the
// store's calls stay synchronous inside Effect (Db.useSync, Db.batch).

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { openDb, SCHEMA_KEY, SCHEMA_VERSION } from "../src/db";
import { inTmux } from "../src/driver";
import { Engine as RikerEngine } from "../src/engine";
import {
  Brain,
  Config,
  Db,
  DbLocked,
  Embedder,
  Engine,
  engineLayer,
  Mux,
  Sender,
  StraySource,
} from "../src/engine-layer";
import { makeStore, type Store } from "../src/store";
import { Channel, Kind } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams } from "./support/seams";

let store: Store;
let file: string;

beforeEach(() => {
  store = freshHome();
  file = join(process.env.RIKER_HOME!, "scoped.db");
});

// A handle the store may no longer use.
function isClosed(handle: Database): boolean {
  try {
    handle.query("SELECT 1").get();
    return false;
  } catch {
    return true;
  }
}

const owned = (s: Store) =>
  s.createTask({ title: "Mine", kind: Kind.general, channel: Channel.owner });

describe("a store", () => {
  test("reads and writes only its own database", () => {
    const other = makeStore(openDb(":memory:"));
    const task = owned(store);
    expect(store.getTask(task.id)?.title).toBe("Mine");
    expect(other.listTasks()).toEqual([]);
    other.db.close();
  });

  test("wakes only its own listeners", () => {
    const other = makeStore(openDb(":memory:"));
    let mine = 0;
    let theirs = 0;
    store.onChange(() => mine++);
    other.onChange(() => theirs++);
    owned(store);
    expect(mine).toBeGreaterThan(0);
    expect(theirs).toBe(0);
    other.db.close();
  });

  test("batches only its own writes into one notification", () => {
    const other = makeStore(openDb(":memory:"));
    let theirs = 0;
    other.onChange(() => theirs++);
    store.batch(() => {
      owned(store);
      owned(other);
      expect(theirs).toBe(1);
    });
    other.db.close();
  });

  test("two engines on two stores share no rows and wake no one else's views", () => {
    const other = makeStore(openDb(":memory:"));
    const make = (s: Store) =>
      new RikerEngine({
        store: s,
        seams: testSeams(),
        config: testConfig(),
        offline: true,
      });
    const a = make(store);
    const b = make(other);
    let woken = 0;
    b.store.onChange(() => woken++);
    const task = a.desk.newTask("On a", Kind.general);
    expect(a.store.getTask(task.id)?.title).toBe("On a");
    expect(b.store.listTasks()).toEqual([]);
    expect(woken).toBe(0);
    other.db.close();
  });

  test("is a parameter: a function called without one does not type-check", () => {
    const task = owned(store);
    // @ts-expect-error: inTmux takes the store first
    const call = () => inTmux(task);
    expect(call).toBeDefined();
    expect(inTmux(store, task)).toBe(false);
  });
});

describe("the Db layer", () => {
  test("opens and migrates the file, makes the store over it and closes it after", async () => {
    const inScope = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scoped = yield* Db;
          const task = yield* Db.useSync(owned);
          expect(scoped.db.filename).toBe(file);
          expect(store.getTask(task.id)).toBeNull();
          return { scoped, id: task.id };
        }).pipe(Effect.provide(Db.open(file))),
      ),
    );
    expect(isClosed(inScope.scoped.db)).toBe(true);

    const reopened = openDb(file);
    const row = reopened
      .query("SELECT title FROM tasks WHERE id = ?")
      .get(inScope.id) as { title: string } | null;
    expect(row?.title).toBe("Mine");
    reopened.close();
  });

  test("refuses a database a newer Riker wrote, when it is built", async () => {
    const newer = openDb(file);
    newer
      .query("UPDATE kv SET value = ? WHERE key = ?")
      .run(String(SCHEMA_VERSION + 1), SCHEMA_KEY);
    newer.close();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Db.useSync(() => 1).pipe(Effect.provide(Db.open(file)))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain(
      "newer Riker",
    );
  });

  test("a store the caller made is the one it gives, left open", async () => {
    const mine = makeStore(openDb(file));
    const seen = await Effect.runPromise(
      Effect.scoped(Db.useSync((s) => s).pipe(Effect.provide(Db.layer(mine)))),
    );
    expect(seen).toBe(mine);
    expect(isClosed(mine.db)).toBe(false);
    mine.db.close();
  });

  test("hands the engine its store and closes it after the engine stops", async () => {
    const closedAt: string[] = [];
    const seams = Layer.mergeAll(
      Config.layer(testConfig()),
      Brain.layer(testSeams().brain),
      Mux.layer(new FakeMux()),
      Sender.live,
      Embedder.layer(testSeams().embedder),
      StraySource.layer(testSeams().strays),
    );
    const scoped = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { engine } = yield* Engine;
          const given = yield* Db;
          expect(engine.store).toBe(given);
          const stop = engine.stop.bind(engine);
          engine.stop = () => {
            closedAt.push(isClosed(given.db) ? "closed" : "open");
            stop();
          };
          return given;
        }).pipe(
          Effect.provide(
            engineLayer({ offline: true }).pipe(
              Layer.provideMerge(Layer.merge(seams, Db.open(file))),
            ),
          ),
        ),
      ),
    );
    expect(closedAt).toEqual(["open"]);
    expect(isClosed(scoped.db)).toBe(true);
  });
});

describe("Db.batch", () => {
  test("runs its reads and writes as one transaction", async () => {
    const id = await Effect.runPromise(
      Db.batch((s) => {
        const task = s.createTask({
          title: "One",
          kind: Kind.general,
          channel: Channel.owner,
        });
        s.updateTask(task.id, { title: "Two" });
        return task.id;
      }).pipe(Effect.provide(Db.layer(store))),
    );
    expect(store.getTask(id)?.title).toBe("Two");
  });

  test("fails with DbLocked while another connection holds the write lock", async () => {
    const mine = makeStore(openDb(file));
    mine.db.exec("PRAGMA busy_timeout = 0");
    const other = new Database(file);
    other.exec("BEGIN IMMEDIATE");
    try {
      const got = await Effect.runPromise(
        Db.batch((s) =>
          s.createTask({
            title: "x",
            kind: Kind.general,
            channel: Channel.owner,
          }),
        ).pipe(
          Effect.as("written"),
          Effect.catchTag("DbLocked", (e) =>
            Effect.succeed(e instanceof DbLocked ? "locked" : "other"),
          ),
          Effect.provide(Db.layer(mine)),
        ),
      );
      expect(got).toBe("locked");
    } finally {
      other.exec("ROLLBACK");
      other.close();
      mine.db.close();
    }
  });

  test("a throw that is not a lock is a defect, not DbLocked", async () => {
    const exit = await Effect.runPromiseExit(
      Db.batch(() => {
        throw new Error("not a lock");
      }).pipe(Effect.provide(Db.layer(store))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain(
      "not a lock",
    );
    expect(
      Exit.isFailure(exit) && exit.cause.reasons.some((r) => r._tag === "Die"),
    ).toBe(true);
  });

  test("needs the Db: run without one it does not type-check", () => {
    const write = Db.batch(() => 1);
    // @ts-expect-error: Db is not provided
    const run: Effect.Effect<number, DbLocked> = write;
    expect(run).toBeDefined();
  });
});
