// A review_requested notice on the owner's own PR (they asked others to
// review it) is not a Code Review, and a task's PRs nest under its Win row
// as they do under its own (RIKER-1038).
import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { putEdge, seeGithub } from "../src/identities";
import { claimGithubLogin } from "../src/people";
import { prsByTask } from "../src/pr";
import { buildRail } from "../src/rail";
import type { Store } from "../src/store";
import { Kind } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
  claimGithubLogin(store, "andy");
});

const at = (h: number) => new Date(Date.UTC(2026, 10, 5, h)).toISOString();

function task(title: string) {
  return store.createTask({ title, kind: Kind.coding, channel: "github" });
}

// A review_requested notice on acme/web#n, filed to the task.
function asked(taskId: number, n: number, openedBy: string | null) {
  const m = store.insertMessage({
    channel: "github",
    externalId: `gh:${n}:${taskId}`,
    threadKey: `github:acme/web#${n}`,
    author: openedBy ?? "github",
    authorName: openedBy ?? "github",
    title: `acme/web#${n} PR: t (review requested)`,
    body: "b",
    receivedAt: at(6),
    meta: {
      repo: "acme/web",
      number: n,
      type: "PullRequest",
      reason: "review_requested",
      ...(openedBy ? { openedBy } : {}),
    },
  })!;
  store.fileMessage(m.id, "reply", null, taskId);
}

const pull = (n: number) => `https://github.com/acme/web/pull/${n}`;

function rail(wins: number[] = []) {
  const { prs, states } = prsByTask(store);
  return buildRail({
    tasks: store.listTasks(),
    pendingActions: new Set(),
    reviews: store.tasksFromReviewRequests(),
    lastHeard: new Map(),
    now: new Date(at(12)),
    prs,
    prStates: states,
    wins,
  });
}

describe("Code Reviews leaves out the owner's own PRs", () => {
  test("a review request on a PR the owner opened is not a review", () => {
    const t = task("my change");
    asked(t.id, 1, "andy");
    expect([...store.tasksFromReviewRequests()]).toEqual([]);
  });

  test("nor one on a PR the graph says the owner authored", () => {
    const t = task("my change");
    const now = NOW.toISOString();
    putEdge(
      store.db,
      "github:acme/web#2",
      EdgeKind.authoredBy,
      seeGithub(store.db, "andy", now),
      "ingest",
      now,
    );
    asked(t.id, 2, null);
    expect([...store.tasksFromReviewRequests()]).toEqual([]);
  });

  test("nor one on a PR the task works on, and it stays in Tasks with its PR", () => {
    const t = task("my change");
    store.addEdge(t.id, EdgeKind.worksOn, pull(3), "agent");
    asked(t.id, 3, "priya");
    expect([...store.tasksFromReviewRequests()]).toEqual([]);
    const sections = rail();
    expect(sections.map((s) => s.section)).not.toContain("reviews");
    const tasks = sections.find((s) => s.section === "tasks")!;
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/web#3`,
    ]);
  });

  test("a review request on someone else's PR still is one", () => {
    const t = task("review web#4");
    asked(t.id, 4, "priya");
    expect([...store.tasksFromReviewRequests()]).toEqual([t.id]);
    const reviews = rail().find((s) => s.section === "reviews")!;
    expect(reviews.items.map((i) => i.key)).toEqual([`t${t.id}`]);
  });

  test("works on one PR and reviews another: a review, wearing the one it reviews", () => {
    const t = task("both");
    store.addEdge(t.id, EdgeKind.worksOn, pull(5), "agent");
    store.addEdge(t.id, EdgeKind.reviews, pull(6), "triage");
    expect([...store.tasksFromReviewRequests()]).toEqual([t.id]);
    const reviews = rail().find((s) => s.section === "reviews")!;
    const [row, ...children] = reviews.items;
    expect(row.type === "task" && row.reviewPr?.number).toBe(6);
    // The PR it works on is still a child row under it.
    expect(children.map((c) => c.key)).toEqual([`t${t.id}/github:acme/web#5`]);
  });
});

describe("a Win's PRs", () => {
  test("nest under its row under Wins, the ones it works on first", () => {
    const t = task("my change");
    store.addEdge(t.id, EdgeKind.worksOn, pull(7), "agent");
    store.addEdge(t.id, EdgeKind.refs, pull(8), "owner");
    const wins = rail([t.id]).find((s) => s.section === "wins")!;
    expect(wins.items.map((i) => i.key)).toEqual([
      `t${t.id}@wins`,
      `t${t.id}@wins/github:acme/web#7`,
    ]);
    expect(wins.count).toBe(1);
    // Its own row in Tasks keeps its child too, under a different key.
    const tasks = rail([t.id]).find((s) => s.section === "tasks")!;
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/web#7`,
    ]);
  });
});
