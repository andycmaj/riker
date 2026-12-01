import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { db, openDb, useDb } from "../src/db";
import { EdgeKind } from "../src/edges";
import { checkMerge, unmergedWork } from "../src/merge";
import { setMux } from "../src/mux";
import { prsByTask, rollupState, taskPr, taskPrs, unmergedPr } from "../src/pr";
import { baseKey, buildRail, isPrRow, rowFor } from "../src/rail";
import * as store from "../src/store";
import {
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  type PrStatusRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome } from "./support/helpers";

beforeEach(() => {
  freshHome();
  setMux(new FakeMux());
});

const API = "https://github.com/acme/api/pull/12";
const WEB = "https://github.com/acme/web/pull/40";

function read(url: string, state: PrState): PrStatusRow {
  const m = url.match(/github\.com\/(.+)\/pull\/(\d+)/)!;
  const row: PrStatusRow = {
    subject_key: `github:${m[1]}#${m[2]}`,
    repo: m[1],
    number: Number(m[2]),
    url,
    state,
    checks: PrChecks.pass,
    review: PrReview.approved,
    mergeable: PrMergeable.clean,
    queue: PrQueue.none,
    queue_position: null,
    queue_reason: null,
    fetched_at: new Date().toISOString(),
    error: null,
  };
  store.setPrStatus(row);
  return row;
}

function twoPrTask() {
  const t = store.createTask({
    title: "ship export",
    kind: Kind.coding,
    channel: "owner",
  });
  store.addEdge(t.id, EdgeKind.worksOn, API, "agent");
  store.addEdge(t.id, EdgeKind.worksOn, WEB, "agent");
  return store.getTask(t.id)!;
}

describe("a task with several PRs", () => {
  test("holds each, across repos; its PR is the latest", () => {
    const t = twoPrTask();
    expect(taskPrs(t).map((p) => p.url)).toEqual([API, WEB]);
    expect(taskPr(t)?.url).toBe(WEB);
    expect(store.holderOf("github:acme/api#12")?.id).toBe(t.id);
    expect(store.holderOf("github:acme/web#40")?.id).toBe(t.id);
  });

  test("each PR keeps its own last read", () => {
    const t = twoPrTask();
    read(API, PrState.merged);
    read(WEB, PrState.open);
    const { prs, states } = prsByTask();
    expect(prs.get(t.id)!.rows.map((w) => [w.number, w.status?.state])).toEqual(
      [
        [12, PrState.merged],
        [40, PrState.open],
      ],
    );
    // Two or more: no one PR's read words the task's lane.
    expect(prs.get(t.id)!.chip).toBeNull();
    expect(states.get(t.id)).toBe(PrState.open);
  });

  test("merged once every PR not closed is merged", async () => {
    const t = twoPrTask();
    read(API, PrState.merged);
    read(WEB, PrState.open);
    expect(await checkMerge(config(), t)).toBe(false);
    expect(store.getTask(t.id)!.merged_at).toBeNull();
    expect(unmergedPr(t)).toBe("PR #40 is open, not merged");
    expect(await unmergedWork(config(), t)).toEqual({
      why: "PR #40 is open, not merged",
    });

    read(WEB, PrState.closed);
    expect(await checkMerge(config(), t)).toBe(true);
    expect(store.getTask(t.id)!.merged_at).not.toBeNull();
    expect(await unmergedWork(config(), store.getTask(t.id)!)).toBeNull();
  });

  test("all closed is not merged", async () => {
    const t = twoPrTask();
    read(API, PrState.closed);
    read(WEB, PrState.closed);
    expect(await checkMerge(config(), t)).toBe(false);
    expect(await unmergedWork(config(), t)).toEqual({
      why: "PR #12, #40 were closed, not merged",
    });
  });
});

describe("rolling PR states up", () => {
  test("open while any is, merged when every live one is", () => {
    expect(rollupState([])).toBeNull();
    expect(rollupState([PrState.merged, PrState.open])).toBe(PrState.open);
    expect(rollupState([PrState.draft, PrState.merged])).toBe(PrState.draft);
    expect(rollupState([PrState.merged, PrState.closed])).toBe(PrState.merged);
    expect(rollupState([PrState.closed, PrState.closed])).toBe(PrState.closed);
    expect(rollupState([PrState.merged, null])).toBeNull();
  });
});

describe("the rail", () => {
  function rail() {
    const { prs, states } = prsByTask();
    return buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: new Date(),
      prs,
      prStates: states,
    });
  }

  test("a task's PRs are child rows, one or several, uncounted", () => {
    const t = twoPrTask();
    read(API, PrState.merged);
    const one = store.createTask({
      title: "one PR",
      kind: Kind.coding,
      channel: "owner",
    });
    store.addEdge(
      one.id,
      EdgeKind.worksOn,
      "https://github.com/acme/api/pull/99",
      "agent",
    );
    read("https://github.com/acme/api/pull/99", PrState.open);

    const tasks = rail().find((s) => s.section === "tasks")!;
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/api#12`,
      `t${t.id}/github:acme/web#40`,
      `t${one.id}`,
      `t${one.id}/github:acme/api#99`,
    ]);
    expect(tasks.count).toBe(2);
    const [, api, web, single, singlePr] = tasks.items;
    expect(isPrRow(api)).toBe(true);
    expect(api.type === "task" && api.prStatus?.state).toBe(PrState.merged);
    expect(web.type === "task" && web.prStatus).toBeNull();
    // One PR: a child row too; the task's row keeps its read for the lane.
    expect(isPrRow(singlePr)).toBe(true);
    expect(singlePr.type === "task" && singlePr.pr?.number).toBe(99);
    expect(single.type === "task" && single.prStatus?.number).toBe(99);
    expect(baseKey(api.key)).toBe(`t${t.id}`);
    expect(rowFor(tasks.items, `t${t.id}`)?.key).toBe(`t${t.id}`);
  });

  test("a PR the task reviews, and no work PR, is a child row too", () => {
    const t = store.createTask({
      title: "review",
      kind: Kind.coding,
      channel: "github",
    });
    store.addEdge(
      t.id,
      EdgeKind.reviews,
      "https://github.com/acme/web/pull/7",
      "triage",
    );
    read("https://github.com/acme/web/pull/7", PrState.open);
    const tasks = rail().find((s) => s.section === "tasks")!;
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/web#7`,
    ]);
    expect(tasks.count).toBe(1);
  });
});

describe("pr_status by Subject", () => {
  test("rows keyed by task become their PR's rows", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const old = openDb(file);
    old.exec("DROP TABLE pr_status");
    old.exec(`CREATE TABLE pr_status (
      task_id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
      url TEXT NOT NULL, state TEXT NOT NULL, checks TEXT NOT NULL,
      review TEXT NOT NULL, mergeable TEXT NOT NULL, fetched_at TEXT NOT NULL,
      error TEXT, queue TEXT NOT NULL DEFAULT 'none', queue_position INTEGER,
      queue_reason TEXT, base TEXT)`);
    const insert = old.query(
      `INSERT INTO pr_status (task_id, repo, number, url, state, checks, review, mergeable, fetched_at)
       VALUES (?, 'Acme/Api', 12, 'https://github.com/Acme/Api/pull/12', ?, 'pass', 'none', 'clean', ?)`,
    );
    // Two tasks read the same PR: the later read is the one kept.
    insert.run(1, "open", "2026-11-01T00:00:00Z");
    insert.run(2, "merged", "2026-11-02T00:00:00Z");
    old.close();

    useDb(openDb(file));
    expect(
      db().query("SELECT subject_key, state FROM pr_status").all(),
    ).toEqual([{ subject_key: "github:acme/api#12", state: "merged" }]);
    expect(store.prStatus("github:acme/api#12")?.url).toBe(
      "https://github.com/Acme/Api/pull/12",
    );
  });

  test("a read says the PR's Subject's state too", () => {
    twoPrTask();
    read(API, PrState.merged);
    expect(store.subject("github:acme/api#12")?.state).toBe(PrState.merged);
  });
});
