import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { checkMerge, unmergedWork } from "../src/merge";
import { prsByTask, rollupState, taskPr, taskPrs, unmergedPr } from "../src/pr";
import { baseKey, buildRail, isPrRow, rowFor } from "../src/rail";
import type { Store } from "../src/store";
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
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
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
    fetched_at: NOW.toISOString(),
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
    expect(taskPrs(store, t).map((p) => p.url)).toEqual([API, WEB]);
    expect(taskPr(store, t)?.url).toBe(WEB);
    expect(store.holderOf("github:acme/api#12")?.id).toBe(t.id);
    expect(store.holderOf("github:acme/web#40")?.id).toBe(t.id);
  });

  test("each PR keeps its own last read", () => {
    const t = twoPrTask();
    read(API, PrState.merged);
    read(WEB, PrState.open);
    const { prs, states } = prsByTask(store);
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
    expect(await checkMerge(store, config(), t)).toBe(false);
    expect(store.getTask(t.id)!.merged_at).toBeNull();
    expect(unmergedPr(store, t)).toBe("PR #40 is open, not merged");
    expect(await unmergedWork(store, testSeams(), config(), t)).toEqual({
      why: "PR #40 is open, not merged",
    });

    read(WEB, PrState.closed);
    expect(await checkMerge(store, config(), t)).toBe(true);
    expect(store.getTask(t.id)!.merged_at).not.toBeNull();
    expect(
      await unmergedWork(store, testSeams(), config(), store.getTask(t.id)!),
    ).toBeNull();
  });

  test("all closed is not merged", async () => {
    const t = twoPrTask();
    read(API, PrState.closed);
    read(WEB, PrState.closed);
    expect(await checkMerge(store, config(), t)).toBe(false);
    expect(await unmergedWork(store, testSeams(), config(), t)).toEqual({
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
    const { prs, states } = prsByTask(store);
    return buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: NOW,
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
  test("a read says the PR's Subject's state too", () => {
    twoPrTask();
    read(API, PrState.merged);
    expect(store.subject("github:acme/api#12")?.state).toBe(PrState.merged);
  });
});
