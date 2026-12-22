// A Code Review task made by hand from a PR row (`t,c`, the `review` move):
// one per PR, the task it came from left open. Someone else's PR is held by
// the review; the owner's own stays with the task that works on it, and
// the review's notes go there.

import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { codingLaunch } from "../src/agents";
import { EdgeKind } from "../src/edges";
import { Engine } from "../src/engine";
import { putEdge, seeGithub } from "../src/identities";
import { runMove } from "../src/moves";
import { claimGithubLogin } from "../src/people";
import { prsByTask, selfReviewedPr, taskPr } from "../src/pr";
import { mergedReviews } from "../src/review-merge";
import { type Store, taskRef } from "../src/store";
import { Kind, PrState, TaskStatus, TurnRole } from "../src/types";
import { frozenClock } from "./support/clock";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const THEIRS = "https://github.com/acme/api/pull/40";
const MINE = "https://github.com/acme/api/pull/41";
const MINE_KEY = "github:acme/api#41";

const NOW = frozenClock();

let engine: Engine;
let mux: FakeMux;

beforeEach(() => {
  store = freshHome({ autostart: false, repos: { "acme/api": "/src/api" } });
  mux = new FakeMux();
  useMux(mux);
  claimGithubLogin(store, "andy");
  const now = NOW.toISOString();
  putEdge(
    store.db,
    MINE_KEY,
    EdgeKind.authoredBy,
    seeGithub(store.db, "andy", now),
    "ingest",
    now,
  );
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function source(title: string, edge: EdgeKind, url: string) {
  const t = engine.desk.newTask(title, Kind.coding);
  store.updateTask(t.id, { repo: "acme/api" });
  if (edge === EdgeKind.worksOn || edge === EdgeKind.refs) {
    store.addEdge(t.id, edge, url, "owner");
  }
  return store.getTask(t.id)!;
}

const made = (r: ReturnType<Engine["desk"]["reviewFromPr"]>) => {
  if ("error" in r) {
    throw new Error(r.error);
  }
  return r;
};

describe("someone else's PR", () => {
  test("a Code Review task holds it, on its repo and pr branch, made from the source", () => {
    const src = source("Talk about api#40", EdgeKind.refs, THEIRS);
    const r = made(engine.desk.reviewFromPr(THEIRS, src.id));
    expect(r.made).toBe(true);
    expect(r.own).toBe(false);
    expect(r.task).toMatchObject({
      kind: Kind.coding,
      repo: "acme/api",
      branch: "pr:40",
      from_task_id: src.id,
      project_id: src.project_id,
    });
    expect(store.holderOf("github:acme/api#40")?.id).toBe(r.task.id);
    expect(store.tasksFromReviewRequests().has(r.task.id)).toBe(true);
    expect(store.getTask(src.id)!.status).toBe(TaskStatus.open);
  });

  test("the task that worked on it keeps it as a link", () => {
    const src = source("Help on api#40", EdgeKind.worksOn, THEIRS);
    const r = made(engine.desk.reviewFromPr(THEIRS, src.id));
    expect(store.holderOf("github:acme/api#40")?.id).toBe(r.task.id);
    const kinds = store
      .edgesOfTask(src.id)
      .filter((e) => e.to_key === "github:acme/api#40")
      .map((e) => e.kind);
    expect(kinds).toEqual([EdgeKind.refs]);
  });

  test("asked again, the open review is the one", () => {
    const src = source("Talk about api#40", EdgeKind.refs, THEIRS);
    const first = made(engine.desk.reviewFromPr(THEIRS, src.id));
    const again = made(engine.desk.reviewFromPr(THEIRS, src.id));
    expect(again).toMatchObject({ made: false });
    expect(again.task.id).toBe(first.task.id);
  });

  test("both tasks say what happened", () => {
    const src = source("Talk about api#40", EdgeKind.refs, THEIRS);
    const r = made(engine.desk.reviewFromPr(THEIRS, src.id));
    const said = (id: number) =>
      store
        .turnsForTask(id)
        .filter((t) => t.role === TurnRole.trigger)
        .map((t) => t.body);
    expect(said(r.task.id)[0]).toContain(`Made from ${taskRef(src.id)}`);
    expect(said(src.id).at(-1)).toContain(
      `made ${taskRef(r.task.id)} to review acme/api#40`,
    );
  });
});

describe("the owner's own PR", () => {
  test("the review reads it without holding it: the source keeps its PR", () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    expect(r.own).toBe(true);
    expect(store.holderOf(MINE_KEY)?.id).toBe(src.id);
    expect(store.openTaskForThread(MINE_KEY)?.id).toBe(src.id);
    expect(selfReviewedPr(store, r.task)?.url).toBe(MINE);
    expect(taskPr(store, r.task)?.url).toBe(MINE);
    expect(store.tasksFromReviewRequests().has(r.task.id)).toBe(true);
    expect(store.tasksFromReviewRequests().has(src.id)).toBe(false);
  });

  test("the rail wears the PR on the review's own row, and the source keeps its child row", () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    const { prs } = prsByTask(store);
    expect(prs.get(r.task.id)?.review?.key).toBe(MINE_KEY);
    expect(prs.get(src.id)?.rows.map((p) => p.key)).toEqual([MINE_KEY]);
  });

  test("its brief reviews on the worktree and sends the notes to the source", () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    const launch = codingLaunch(store, config(), r.task);
    expect(launch.argv).toContain("--plugin-dir");
    const brief = readFileSync(
      launch.argv[launch.argv.indexOf("--append-system-prompt-file") + 1]!,
      "utf8",
    );
    expect(brief).toContain(`reviews the owner's own PR ${MINE}`);
    expect(brief).toContain("plannotator review --json --base origin/<base>");
    expect(brief).toContain(`notes go to ${taskRef(src.id)}`);
    expect(brief).not.toContain("Post to GitHub sends the review");
  });

  test("closed with notes, they go to the source's agent and the review closes", async () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    const notes = JSON.stringify({
      decision: "annotated",
      message: "# Code Review Feedback\n\n## a.ts\n\nrename this",
    });
    const said = await runMove(
      store,
      engine.desk,
      "review_closed",
      { task: taskRef(r.task.id), output: notes },
      `agent ${taskRef(r.task.id)}`,
    );
    expect(said.ok).toBe(true);
    expect(store.getTask(r.task.id)!.status).toBe(TaskStatus.done);
    const toSource = store
      .turnsForTask(src.id)
      .map((t) => t.body)
      .join("\n");
    expect(toSource).toContain("My notes from the guided review");
    expect(toSource).toContain("rename this");
  });

  test("closed with nothing, the review stays open", async () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    const said = await runMove(
      store,
      engine.desk,
      "review_closed",
      {
        task: taskRef(r.task.id),
        output: JSON.stringify({
          decision: "dismissed",
          message: "Review session closed without feedback.",
        }),
      },
      `agent ${taskRef(r.task.id)}`,
    );
    expect(said.ok).toBe(true);
    expect(store.getTask(r.task.id)!.status).toBe(TaskStatus.open);
  });

  test("merged, the review leaves Code Reviews like any other", () => {
    const src = source("Build the export", EdgeKind.worksOn, MINE);
    const r = made(engine.desk.reviewFromPr(MINE, src.id));
    store.setPrStatus({
      subject_key: MINE_KEY,
      repo: "acme/api",
      number: 41,
      url: MINE,
      state: PrState.merged,
      checks: "pass",
      review: "approved",
      mergeable: "unknown",
      queue: "none",
      queue_position: null,
      queue_reason: null,
      fetched_at: NOW.toISOString(),
      error: null,
    });
    expect(mergedReviews(store).map((m) => m.taskId)).toContain(r.task.id);
  });
});

describe("the review move", () => {
  test("makes one from a URL and a source, and says so", async () => {
    const src = source("Talk about api#40", EdgeKind.refs, THEIRS);
    const r = await runMove(
      store,
      engine.desk,
      "review",
      { url: THEIRS, from: taskRef(src.id) },
      "you",
    );
    expect(r.ok).toBe(true);
    expect(r.result).toContain("made to review it");
  });

  test("refuses what is not a pull request", async () => {
    const r = await runMove(
      store,
      engine.desk,
      "review",
      { url: "https://example.com/x" },
      "you",
    );
    expect(r).toEqual({
      ok: false,
      result: "https://example.com/x is not a pull request",
    });
  });
});
