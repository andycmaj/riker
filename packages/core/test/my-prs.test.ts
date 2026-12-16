import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { Engine } from "../src/engine";
import {
  buildPrLens,
  lensKey,
  lensPrs,
  lensWords,
  myOpenPrs,
  setMyOpenPrs,
  type MyPr,
} from "../src/my-prs";
import { baseKey, Section, type RailMinePr } from "../src/rail";
import type { Store } from "../src/store";
import {
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  TaskStatus,
  type PrStatusRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

beforeEach(() => {
  store = freshHome({ repos: {} });
  fakeBrain(() => null);
  useMux(new FakeMux());
});

const T0 = Date.parse("2026-12-01T10:00:00Z");
const at = (hours: number) => new Date(T0 + hours * 3600_000).toISOString();

function mine(repo: string, number: number, opened = 0): MyPr {
  return {
    key: `github:${repo}#${number}`,
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    title: `${repo} change ${number}`,
    createdAt: at(opened),
    branch: `b${number}`,
  };
}

function status(pr: MyPr, over: Partial<PrStatusRow> = {}): PrStatusRow {
  return {
    subject_key: pr.key,
    repo: pr.repo,
    number: pr.number,
    url: pr.url,
    state: PrState.open,
    checks: PrChecks.pass,
    review: PrReview.required,
    mergeable: PrMergeable.clean,
    queue: PrQueue.none,
    queue_position: null,
    queue_reason: null,
    fetched_at: at(0),
    error: null,
    ...over,
  };
}

const lens = (pr: MyPr, extra: Partial<RailMinePr> = {}): RailMinePr => ({
  ...pr,
  status: status(pr),
  task: null,
  ...extra,
});

describe("the PR lens", () => {
  test("groups the PRs by repo, repos by name, each repo's oldest first", () => {
    const sections = buildPrLens([
      lens(mine("acme/web", 9, 5)),
      lens(mine("acme/api", 3, 2)),
      lens(mine("acme/web", 7, 1)),
      lens(mine("acme/web", 8, 3)),
    ]);
    expect(sections.map((s) => [s.section, s.title, s.count])).toEqual([
      [Section.mine, "acme/api", 1],
      [Section.mine, "acme/web", 3],
    ]);
    expect(
      sections[1]!.items.map((i) => (i.type === "pr" ? i.mine.number : i.type)),
    ).toEqual([7, 8, 9]);
  });

  test("leaves out a PR a read has found merged or closed since", () => {
    const a = mine("acme/web", 1);
    const b = mine("acme/web", 2);
    const c = mine("acme/web", 3);
    const sections = buildPrLens([
      lens(a, { status: status(a, { state: PrState.merged }) }),
      lens(b, { status: status(b, { state: PrState.closed }) }),
      lens(c, { status: status(c, { state: PrState.draft }) }),
    ]);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.items.map((i) => i.key)).toEqual([`m/${c.key}`]);
  });

  test("a PR a task has is that task's row; selecting it selects the task", () => {
    const task = store.createTask({
      title: "web work",
      kind: Kind.coding,
      channel: "owner",
    });
    const pr = mine("acme/web", 4);
    const [section] = buildPrLens([lens(pr, { task })]);
    const row = section!.items[0]!;
    expect(row.type).toBe("task");
    expect(row.key).toBe(`t${task.id}@mine/${pr.key}`);
    expect(baseKey(row.key)).toBe(`t${task.id}`);
    // The PR's own keys (ghdash, open) reach it as on a task's PR row.
    expect(row.type === "task" && row.pr?.url).toBe(pr.url);
  });

  test("finds the open task that has each PR: holds it, else links it", () => {
    const held = mine("acme/web", 1);
    const linked = mine("acme/web", 2);
    const loose = mine("acme/web", 3);
    const closed = mine("acme/web", 4);
    const a = store.createTask({
      title: "a",
      kind: Kind.coding,
      channel: "owner",
      url: held.url,
    });
    const b = store.createTask({
      title: "b",
      kind: Kind.task,
      channel: "owner",
    });
    store.addEdge(b.id, EdgeKind.refs, linked.url, "you");
    const c = store.createTask({
      title: "c",
      kind: Kind.coding,
      channel: "owner",
      url: closed.url,
    });
    store.updateTask(c.id, { status: TaskStatus.done });
    setMyOpenPrs(store, [held, linked, loose, closed], at(0));
    const got = lensPrs(store).map((p) => [p.number, p.task?.id ?? null]);
    expect(got).toEqual([
      [1, a.id],
      [2, b.id],
      [3, null],
      [4, null],
    ]);
    expect(lensPrs(store).map(lensKey)).toEqual([
      `t${a.id}@mine/${held.key}`,
      `t${b.id}@mine/${linked.key}`,
      `m/${loose.key}`,
      `m/${closed.key}`,
    ]);
  });

  test("the search's list replaces the last one whole", () => {
    setMyOpenPrs(store, [mine("acme/web", 1), mine("acme/web", 2)], at(0));
    setMyOpenPrs(store, [mine("acme/web", 2)], at(1));
    expect(myOpenPrs(store)).toEqual({ at: at(1), prs: [mine("acme/web", 2)] });
  });

  test("says CI, then review, then what else stands in the way", () => {
    const pr = mine("acme/web", 1);
    const words = (over: Partial<PrStatusRow>) =>
      lensWords(status(pr, over)).map((w) => `${w.text}:${w.tone}`);
    expect(words({})).toEqual(["✓ ci:success", "● waiting:warning"]);
    expect(words({ checks: PrChecks.fail, review: PrReview.changes })).toEqual([
      "✗ ci:error",
      "✗ changes:error",
    ]);
    expect(
      words({ checks: PrChecks.pending, review: PrReview.approved }),
    ).toEqual(["● ci:warning", "✓ approved:success"]);
    expect(words({ state: PrState.draft, checks: PrChecks.none })).toEqual([
      "no ci:muted",
      "draft:muted",
    ]);
    expect(
      words({
        review: PrReview.approved,
        queue: PrQueue.queued,
        queue_position: 2,
      }),
    ).toEqual(["✓ ci:success", "✓ approved:success", "↠ MQ 2:info"]);
    expect(words({ mergeable: PrMergeable.conflict, error: "502" })).toEqual([
      "✓ ci:success",
      "● waiting:warning",
      "✗ conflict:error",
      "stale:muted",
    ]);
    expect(lensWords(null).map((w) => w.text)).toEqual(["not read yet"]);
  });
});

describe("a task made from a PR in the lens", () => {
  test("works on the PR, on its repo and branch, under the repo's one project", () => {
    const desk = new Engine({ store, seams: testSeams(), config: testConfig() })
      .desk;
    const project = store.createProject({ name: "web", tmuxSession: "web" });
    store.addProjectRepo(project.id, "acme/web");
    const pr = mine("acme/web", 12);
    const task = desk.taskForPr(pr);
    expect(task).toMatchObject({
      title: pr.title,
      kind: Kind.coding,
      repo: "acme/web",
      branch: "b12",
      project_id: project.id,
      status: TaskStatus.open,
    });
    expect(
      store.edgesOfTask(task.id, [EdgeKind.worksOn]).map((e) => e.subject.key),
    ).toEqual([pr.key]);
    setMyOpenPrs(store, [pr], at(0));
    expect(lensPrs(store)[0]!.task?.id).toBe(task.id);
    // Asked again, it is the same task.
    expect(desk.taskForPr(pr).id).toBe(task.id);
  });

  test("files no project when the repo is in none, or in several", () => {
    const desk = new Engine({ store, seams: testSeams(), config: testConfig() })
      .desk;
    for (const name of ["one", "two"]) {
      const p = store.createProject({ name, tmuxSession: name });
      store.addProjectRepo(p.id, "acme/shared");
    }
    expect(desk.taskForPr(mine("acme/shared", 1)).project_id).toBeNull();
    expect(desk.taskForPr(mine("acme/solo", 2)).project_id).toBeNull();
  });
});
