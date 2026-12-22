import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { prsByTask } from "../src/pr";
import { buildRail, isPrRow, reviewTitle } from "../src/rail";
import { goToList, searchIndex } from "../src/search";
import type { Store } from "../src/store";
import {
  AgentState,
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  TaskStatus,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

describe("a Code Review task's rail title", () => {
  const pr = { repo: "acme/ledger", number: 16717 };

  test("drops the Review wording; the PR's ref leads", () => {
    expect(
      reviewTitle(
        "Review ledger#16717: rate limit each machine user (PLAT-42)",
        pr,
      ),
    ).toBe("ledger#16717: rate limit each machine user (PLAT-42)");
    expect(reviewTitle("review: acme/ledger#16717 - fix it", pr)).toBe(
      "ledger#16717: fix it",
    );
    expect(reviewTitle("Review PR ledger#16717: fix it", pr)).toBe(
      "ledger#16717: fix it",
    );
  });

  test("a ref at the end moves to the front", () => {
    expect(
      reviewTitle("Review: Add dark mode toggle (web#88)", {
        repo: "northwind/web",
        number: 88,
      }),
    ).toBe("web#88: Add dark mode toggle");
  });

  test("a title that is only the ref is the ref", () => {
    expect(reviewTitle("Review acme/ledger#16717", pr)).toBe("ledger#16717");
  });

  test("a title with no PR ref names the PR it reviews", () => {
    expect(reviewTitle("Review the rate limiter change", pr)).toBe(
      "ledger#16717: the rate limiter change",
    );
  });

  test("with no PR known, the ref the title names stands for it", () => {
    expect(reviewTitle("Review ledger#42: tidy logs")).toBe(
      "ledger#42: tidy logs",
    );
  });

  test("with no PR and no ref, only the Review wording goes", () => {
    expect(reviewTitle("Review the onboarding doc")).toBe("the onboarding doc");
    expect(reviewTitle("Look over the onboarding doc")).toBe(
      "Look over the onboarding doc",
    );
    expect(reviewTitle("Review")).toBe("Review");
  });

  test("a word that only starts with review is kept", () => {
    expect(reviewTitle("Reviewers list cleanup")).toBe(
      "Reviewers list cleanup",
    );
  });
});

describe("a Code Review task on the rail", () => {
  const URL = "https://github.com/acme/web/pull/7";

  function reviewTask() {
    const t = store.createTask({
      title: "Review web#7: tidy",
      kind: Kind.coding,
      channel: "github",
    });
    store.addEdge(t.id, EdgeKind.reviews, URL, "triage");
    store.setPrStatus({
      subject_key: "github:acme/web#7",
      repo: "acme/web",
      number: 7,
      url: URL,
      state: PrState.open,
      checks: PrChecks.pending,
      review: PrReview.required,
      mergeable: PrMergeable.clean,
      queue: PrQueue.none,
      queue_position: null,
      queue_reason: null,
      fetched_at: NOW.toISOString(),
      error: null,
    });
    return t;
  }

  function rail(reviews: Set<number>) {
    const { prs, states } = prsByTask(store);
    return buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: NOW,
      prs,
      prStates: states,
      reviews,
    });
  }

  test("wears its PR on its own row, with no child row", () => {
    const t = reviewTask();
    const reviews = rail(new Set([t.id])).find((s) => s.section === "reviews")!;
    expect(reviews.items.map((i) => i.key)).toEqual([`t${t.id}`]);
    expect(reviews.count).toBe(1);
    const [row] = reviews.items;
    expect(row.type === "task" && row.review).toBe(true);
    expect(row.type === "task" && row.reviewPr?.number).toBe(7);
    expect(row.type === "task" && row.prStatus?.checks).toBe(PrChecks.pending);
    expect(isPrRow(row)).toBe(false);
  });

  test("a task that is not a Code Review keeps its PR's child row", () => {
    const t = reviewTask();
    const tasks = rail(new Set()).find((s) => s.section === "tasks")!;
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/web#7`,
    ]);
    const [row] = tasks.items;
    expect(row.type === "task" && row.review).toBeFalsy();
  });

  test("with no PR linked, it is still a Code Review row", () => {
    const t = store.createTask({
      title: "Review the doc",
      kind: Kind.coding,
      channel: "github",
    });
    const reviews = rail(new Set([t.id])).find((s) => s.section === "reviews")!;
    const [row] = reviews.items;
    expect(row.type === "task" && row.review).toBe(true);
    expect(row.type === "task" && row.reviewPr).toBeUndefined();
  });
});

describe("Code Reviews leaves out a review whose PR is over", () => {
  const URL = "https://github.com/acme/web/pull/9";

  function reviewOn(state: PrState, review: PrReview = PrReview.required) {
    const t = store.createTask({
      title: "Review web#9: tidy",
      kind: Kind.coding,
      channel: "github",
    });
    store.addEdge(t.id, EdgeKind.reviews, URL, "triage");
    store.setPrStatus({
      subject_key: "github:acme/web#9",
      repo: "acme/web",
      number: 9,
      url: URL,
      state,
      checks: PrChecks.pass,
      review,
      mergeable: PrMergeable.clean,
      queue: PrQueue.none,
      queue_position: null,
      queue_reason: null,
      fetched_at: NOW.toISOString(),
      error: null,
    });
    return t;
  }

  function sections(reviews: Set<number>, wins: number[] = []) {
    const { prs, states } = prsByTask(store);
    return buildRail({
      tasks: store.listTasks(),
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: NOW,
      prs,
      prStates: states,
      reviews,
      wins,
    });
  }

  const keysIn = (all: ReturnType<typeof sections>, section: string) =>
    all.find((s) => s.section === section)?.items.map((i) => i.key) ?? [];

  test("a PR closed unmerged: the task stays open, off the rail", () => {
    const t = reviewOn(PrState.closed);
    const all = sections(new Set([t.id]));
    expect(keysIn(all, "reviews")).toEqual([]);
    expect(keysIn(all, "tasks")).toEqual([]);
    expect(store.getTask(t.id)?.status).toBe(TaskStatus.open);
  });

  test("a PR merged: its done review leaves Code Reviews unread", () => {
    const t = reviewOn(PrState.merged);
    store.updateTask(t.id, {
      status: TaskStatus.done,
      agent_state: AgentState.ready,
      unread_result: 1,
    });
    expect(keysIn(sections(new Set([t.id])), "reviews")).toEqual([]);
  });

  test("a PR still open waiting on its author stays", () => {
    const t = reviewOn(PrState.open, PrReview.changes);
    expect(keysIn(sections(new Set([t.id])), "reviews")).toEqual([`t${t.id}`]);
  });

  test("a draft PR stays", () => {
    const t = reviewOn(PrState.draft);
    expect(keysIn(sections(new Set([t.id])), "reviews")).toEqual([`t${t.id}`]);
  });

  test("go-to finds it with done work shown, once", () => {
    const t = reviewOn(PrState.closed);
    const open = store.createTask({
      title: "Tidy web",
      kind: Kind.task,
      channel: "owner",
    });
    const docs = searchIndex(
      sections(new Set([t.id])),
      { messages: new Map(), turns: new Map() },
      [...store.openTasks(), ...store.closedTasks()],
    );
    const hits = (showDone: boolean) =>
      goToList(docs, "tidy", [], showDone).map((h) => [h.item.key, h.section]);
    expect(hits(false)).toEqual([[`t${open.id}`, "Tasks"]]);
    expect(hits(true)).toEqual([
      [`t${open.id}`, "Tasks"],
      [`t${t.id}`, "Off the rail"],
    ]);
  });

  test("a Win on a closed PR is still listed under Wins", () => {
    const t = reviewOn(PrState.closed);
    const all = sections(new Set([t.id]), [t.id]);
    expect(keysIn(all, "reviews")).toEqual([]);
    expect(keysIn(all, "wins")).toEqual([`t${t.id}`]);
  });
});
