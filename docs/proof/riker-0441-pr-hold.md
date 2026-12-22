# A PR held by one open task: proof

The design is `docs/pr-hold-design.md`. This page holds the raw results
behind it. All runs used Bun 1.3.6 on effect-dev at cbf81dd.

## The paths that leave two holders

The test below writes each path, then counts the PRs that more than one
open task holds. It asserts today's answer, so all four pass on the base.

```ts
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "../src/db";
import { EdgeKind } from "../src/edges";
import { makeStore, type Store } from "../src/store";
import { Kind, TaskStatus } from "../src/types";
import { freshHome } from "./support/helpers";

const PR = "https://github.com/acme/app/pull/4";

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
function doubleHolds(s: Store = store): { to_key: string; n: number }[] {
  return s.db
    .query(
      `SELECT e.to_key, count(*) AS n FROM edges e
       JOIN tasks t ON e.from_key = 'task:' || t.id
       WHERE e.kind IN ('works_on', 'reviews')
         AND t.status IN ('open', 'later')
       GROUP BY e.to_key HAVING n > 1`,
    )
    .all() as { to_key: string; n: number }[];
}

describe("today's gaps in a PR held by one open task", () => {
  test("a task made with a held PR as its URL also holds it", () => {
    const a = task();
    expect(store.addEdge(a.id, EdgeKind.worksOn, PR, "you")).toBeNull();
    task(store, PR);
    expect(doubleHolds()).toEqual([{ to_key: "github:acme/app#4", n: 2 }]);
  });

  test("a task whose URL changes to a held PR also holds it", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    const b = task();
    store.updateTask(b.id, { url: PR });
    expect(doubleHolds()).toEqual([{ to_key: "github:acme/app#4", n: 2 }]);
  });

  test("a closed holder reopened beside the new one holds it again", () => {
    const a = task();
    store.addEdge(a.id, EdgeKind.worksOn, PR, "you");
    store.updateTask(a.id, { status: TaskStatus.done });
    const b = task();
    expect(store.addEdge(b.id, EdgeKind.worksOn, PR, "you")).toBeNull();
    store.reopen(a.id);
    expect(doubleHolds()).toEqual([{ to_key: "github:acme/app#4", n: 2 }]);
  });

  test("addEdge holds across two connections with an await between", async () => {
    const file = join(process.env.RIKER_HOME!, "two.db");
    const one = makeStore(openDb(file));
    const two = makeStore(openDb(file));
    const a = task(one);
    const b = task(one);
    // Both callers read "nobody holds it", then await before writing.
    expect(one.holderOf(PR)).toBeNull();
    expect(two.holderOf(PR)).toBeNull();
    await Bun.sleep(1);
    expect(one.addEdge(a.id, EdgeKind.worksOn, PR, "you")).toBeNull();
    await Bun.sleep(1);
    expect(two.addEdge(b.id, EdgeKind.worksOn, PR, "you")?.heldBy.id).toBe(
      a.id,
    );
    expect(doubleHolds(one)).toEqual([]);
    one.db.close();
    two.db.close();
  });
});
```

On the base, with no guard:

```
 17 pass
 0 fail
```

The 17 passes are the four tests above and the 13 in `merge.test.ts`.

## The triggers as a guard

The prototype added the two triggers from the design to `openDb`, and no
store change. This test writes a hold from a second connection, first in
a deferred transaction that read before the first connection wrote, then
with no transaction open.

```ts
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "../src/db";
import { makeStore } from "../src/store";
import { Kind } from "../src/types";
import { freshHome } from "./support/helpers";

const INSERT =
  "INSERT INTO edges (from_key, kind, to_key, by, at) VALUES (?, 'works_on', 'github:acme/app#4', 'x', 't')";

test("a raw hold write after a stale read is refused by the database", async () => {
  freshHome();
  const file = join(process.env.RIKER_HOME!, "race.db");
  const one = makeStore(openDb(file));
  const two = makeStore(openDb(file));
  const mk = () =>
    one.createTask({ title: "t", kind: Kind.coding, channel: "owner" }).id;
  const a = mk();
  const b = mk();
  const c = mk();
  // A deferred transaction reads "nobody holds it" and keeps its snapshot.
  two.db.exec("BEGIN");
  expect(two.holderOf("github:acme/app#4")).toBeNull();
  await Bun.sleep(1);
  one.db.query(INSERT).run(`task:${a}`);
  let err = "";
  try {
    two.db.query(INSERT).run(`task:${b}`);
  } catch (e) {
    err = String(e);
  }
  two.db.exec("ROLLBACK");
  console.log("deferred, stale snapshot:", err);
  expect(err).not.toBe("");
  // A plain write with no transaction open.
  try {
    two.db.query(INSERT).run(`task:${c}`);
    err = "";
  } catch (e) {
    err = String(e);
  }
  console.log("autocommit:", err);
  expect(err).toContain("riker: held");
  one.db.close();
  two.db.close();
});
```

With the triggers, the three gap tests, the race test and `merge.test.ts`:

```
SQLiteError: riker: held
(fail) merged > an open, draft or closed PR is never merged [11.12ms]
SQLiteError: riker: held
(fail) today's gaps in a PR held by one open task > a task made with a held PR as its URL also holds it [11.77ms]
SQLiteError: riker: held
(fail) today's gaps in a PR held by one open task > a task whose URL changes to a held PR also holds it [10.97ms]
SQLiteError: riker: held
(fail) today's gaps in a PR held by one open task > a closed holder reopened beside the new one holds it again [11.20ms]
deferred, stale snapshot: SQLiteError: database is locked
autocommit: SQLiteError: riker: held
 14 pass
 4 fail
```

The three gap tests fail because the guard refuses the second holder.
The `merge.test.ts` failure is its fixture, which gives PR 12 to three
open tasks. The full suite with the triggers on had 2082 passes and the
same 4 failures.

## The owner's home

A read-only query on `~/.riker/riker.db` found no PR with two hold edges
from tasks of any status. Three PRs are held by open tasks, and 161
`works_on` edges belong to done tasks.

```sql
SELECT e.kind, t.status, count(*) FROM edges e
JOIN tasks t ON t.id = CAST(substr(e.from_key, 6) AS INTEGER)
WHERE e.from_key LIKE 'task:%' AND e.kind IN ('works_on', 'reviews')
GROUP BY 1, 2;
-- works_on|done|161
-- works_on|open|3
```

## The guard as built

`packages/core/test/pr-hold.test.ts` turns the gap tests above around:
each path now leaves one holder. Each change was taken out of the code in
turn, and the tests were run against what was left. A good test fails.

```
no route read after the model    caught: 1 failing
reopen keeps taken holds         caught: 2 failing
own URL ignores the holder       caught: 2 failing
no triggers                      caught: 5 failing
takeOver ignores sawHolder       caught: 1 failing
no repair                        caught: 1 failing
```

The full suite with the guard and the store changes:

```
 2100 pass
 0 fail
Ran 2109 tests across 209 files. [171.32s]
```
