// The store's handle is bound by whoever owns the database, never opened by
// reaching for it: the Db layer opens, migrates and closes riker.db for its
// scope, a plain entry point opens it on its first store call, and the
// store's calls stay synchronous inside Effect (Db.useSync, Db.batch).

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect, Exit, Layer } from "effect";
import {
  bindDb,
  db,
  NoDatabase,
  openDb,
  openHomeDb,
  SCHEMA_KEY,
  SCHEMA_VERSION,
} from "../src/db";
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
import { paths } from "../src/paths";
import * as store from "../src/store";
import { Channel, Kind } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams } from "./support/seams";

let file: string;

beforeEach(() => {
  freshHome();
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

// A process that binds no database, as one whose entry point forgot to.
const UNBOUND = `
import * as store from "${join(import.meta.dir, "../src/store.ts")}";
try {
  store.homeTask();
  console.log("read");
} catch (err) {
  console.log(err.constructor.name);
}
`;

describe("the store's handle", () => {
  test("with nothing bound, a store call throws NoDatabase and opens no riker.db", async () => {
    const proc = Bun.spawn(["bun", "-e", UNBOUND], {
      env: { ...process.env, RIKER_HOME: process.env.RIKER_HOME },
      stdout: "pipe",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    expect(await proc.exited).toBe(0);
    expect(out).toBe(NoDatabase.name);
    expect(existsSync(paths.db())).toBe(false);
  });

  test("a binding puts back the one it covered", () => {
    const was = db();
    const mine = openDb(":memory:");
    const unbind = bindDb(mine);
    expect(db()).toBe(mine);
    unbind();
    expect(db()).toBe(was);
  });

  test("openHomeDb opens on the first store call, and its close closes it", () => {
    const was = db();
    const close = openHomeDb(file);
    expect(existsSync(file)).toBe(false);
    store.homeTask();
    expect(existsSync(file)).toBe(true);
    const handle = db();
    expect(handle.filename).toBe(file);
    close();
    expect(isClosed(handle)).toBe(true);
    expect(db()).toBe(was);
  });
});

describe("the Db layer", () => {
  test("opens and migrates the file, binds it for its scope and closes it after", async () => {
    const was = db();
    const inScope = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* Db;
          const task = yield* Db.useSync(() =>
            store.createTask({
              title: "Scoped",
              kind: Kind.general,
              channel: Channel.owner,
            }),
          );
          expect(db()).toBe(handle);
          expect(handle.filename).toBe(file);
          return { handle, id: task.id };
        }).pipe(Effect.provide(Db.open(file))),
      ),
    );
    expect(isClosed(inScope.handle)).toBe(true);
    expect(db()).toBe(was);

    const reopened = openDb(file);
    const row = reopened
      .query("SELECT title FROM tasks WHERE id = ?")
      .get(inScope.id) as { title: string } | null;
    expect(row?.title).toBe("Scoped");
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

  test("a stand-in is bound for its scope and left open", async () => {
    const was = db();
    const mine = openDb(file);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Db.useSync(() => db()).pipe(Effect.provide(Db.layer(mine))),
      ),
    );
    expect(seen).toBe(mine);
    expect(db()).toBe(was);
    expect(isClosed(mine)).toBe(false);
    mine.close();
  });

  test("closes after the engine stops, never under it", async () => {
    const closedAt: string[] = [];
    const seams = Layer.mergeAll(
      Config.layer(testConfig()),
      Brain.layer(testSeams().brain),
      Mux.layer(new FakeMux()),
      Sender.live,
      Embedder.layer(testSeams().embedder),
      StraySource.layer(testSeams().strays),
    );
    const handle = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { engine } = yield* Engine;
          const stop = engine.stop.bind(engine);
          engine.stop = () => {
            closedAt.push(isClosed(db()) ? "closed" : "open");
            stop();
          };
          return yield* Db;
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
    expect(isClosed(handle)).toBe(true);
  });
});

describe("Db.batch", () => {
  test("runs its reads and writes as one transaction", async () => {
    const id = await Effect.runPromise(
      Db.batch(() => {
        const task = store.createTask({
          title: "One",
          kind: Kind.general,
          channel: Channel.owner,
        });
        store.updateTask(task.id, { title: "Two" });
        return task.id;
      }).pipe(Effect.provide(Db.layer(db()))),
    );
    expect(store.getTask(id)?.title).toBe("Two");
  });

  test("fails with DbLocked while another connection holds the write lock", async () => {
    const mine = openDb(file);
    mine.exec("PRAGMA busy_timeout = 0");
    const other = new Database(file);
    other.exec("BEGIN IMMEDIATE");
    try {
      const got = await Effect.runPromise(
        Db.batch(() =>
          store.createTask({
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
      mine.close();
    }
  });

  test("a throw that is not a lock is a defect, not DbLocked", async () => {
    const exit = await Effect.runPromiseExit(
      Db.batch(() => {
        throw new Error("not a lock");
      }).pipe(Effect.provide(Db.layer(db()))),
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
