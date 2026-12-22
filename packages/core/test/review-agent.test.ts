// A review task's agent does the review itself, in Plannotator, by the
// riker:code-review skill: its own guide, its findings posted as live
// comments, and only the owner's Post to GitHub sends it. Riker's guide
// never runs for it; Riker only closes the task once the review is posted.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setGuideTool } from "@riker/code-review-plannotator/guide";
import { repo } from "@riker/code-review-plannotator/test/support/repo";
import { codingLaunch } from "../src/agents";
import { type ThoughtResult } from "../src/brain";
import { EdgeKind } from "../src/edges";
import { Engine } from "../src/engine";
import { guideOffer } from "../src/guide-turn";
import { writePrPeople } from "../src/identities";
import { runMove } from "../src/moves";
import { authorPushes, awaitsAuthor } from "../src/review-wait";
import { type MadeWorktree, type Worktree } from "../src/mux";
import { toolsCommand } from "../src/self";
import { type Store, taskRef } from "../src/store";
import { Kind, TurnRole } from "../src/types";
import { TEST_NOW } from "./support/clock";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome, testConfig } from "./support/helpers";
import { testSeams, useBrain, useMux } from "./support/seams";

let store: Store;

const PR = "https://github.com/acme/api/pull/40";

class PrMux extends FakeMux {
  constructor(private readonly checkout: string) {
    super();
  }
  override async worktree(w: Worktree): Promise<MadeWorktree> {
    this.worktrees.push({ ...w, path: this.checkout });
    return { path: this.checkout, branch: w.branch };
  }
}

// What plannotator review --json prints when it closes (0.29.1).
const record = (decision: string, message: string) =>
  JSON.stringify({ decision, message });
const POSTED = record("annotated", `Pull request reviewed on GitHub: ${PR}`);
const APPROVED_ON_GITHUB = record(
  "annotated",
  `Pull request approved on GitHub: ${PR}`,
);
const CHANGES = record("annotated", `Changes requested on GitHub: ${PR}`);
const DISMISSED = record(
  "dismissed",
  "Review session closed without feedback.",
);
const NOTES = record(
  "annotated",
  "# Code Review Feedback\n\n## a.ts\n\n### Line 3 (new)\nrename this",
);

let mux: PrMux;
let calls: number;
let saved: number;

beforeEach(() => {
  store = freshHome({ autostart: false, repos: { "acme/api": "/src/api" } });
  mux = new PrMux(repo());
  useMux(mux);
  calls = 0;
  saved = 0;
  useBrain(async (): Promise<ThoughtResult> => {
    calls++;
    return {
      text: "",
      structured: null,
      sessionId: null,
      durationMs: 1,
      isError: false,
    };
  });
  setGuideTool({
    async save() {
      saved++;
      return { id: "never" };
    },
  });
});
afterEach(() => setGuideTool(null));

// A PR someone asked the owner to review, as triage files it.
function reviewTask() {
  const engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
  });
  const t = engine.desk.newTask("Review acme/api#40", Kind.coding);
  store.updateTask(t.id, { repo: "acme/api", branch: "pr:40", url: PR });
  store.addEdge(t.id, EdgeKind.reviews, PR, "triage");
  return { engine, task: store.getTask(t.id)! };
}

const agentOf = (taskId: number) => `agent ${taskRef(taskId)}`;

function closed(engine: Engine, taskId: number, output: string, by?: string) {
  return runMove(
    store,
    engine.desk,
    "review_closed",
    { task: taskRef(taskId), output },
    by ?? agentOf(taskId),
  );
}

function briefOf(argv: string[]): string {
  return readFileSync(
    argv[argv.indexOf("--append-system-prompt-file") + 1]!,
    "utf8",
  );
}

describe("Start on a review task", () => {
  test("starts the agent with the review skill, and Riker's guide never runs", async () => {
    const { engine, task } = reviewTask();
    // The branch dialog's answer, as the start move gives it.
    const started = await engine.desk.run(
      engine.desk.startAgent(task.id, { branch: "pr:40" }),
    );
    expect(started).toMatchObject({ type: "started" });
    expect(calls).toBe(0);
    expect(saved).toBe(0);
    expect(
      store.turnsForTask(task.id).filter((t) => t.role === TurnRole.action),
    ).toEqual([]);
    const argv = mux.windows[0]!.argv;
    expect(argv).toContain("--plugin-dir");
  });

  test("its plugin carries the code-review skill and nothing else", () => {
    const { task } = reviewTask();
    const launch = codingLaunch(store, config(), task);
    const dir = launch.argv[launch.argv.indexOf("--plugin-dir") + 1]!;
    expect(readdirSync(join(dir, "skills"))).toEqual(["code-review"]);
    const manifest = JSON.parse(
      readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name: string };
    expect(manifest.name).toBe("riker");
  });

  test("its brief says to review in Plannotator with the skill, and how to hand back the close", () => {
    const { task } = reviewTask();
    const brief = briefOf(codingLaunch(store, config(), task).argv);
    expect(brief).toContain("## The review");
    expect(brief).toContain(`This task reviews ${PR} for the owner`);
    expect(brief).toContain("riker:code-review");
    expect(brief).toContain("live annotation API");
    expect(brief).toContain(
      toolsCommand(
        "move",
        "review_closed",
        taskRef(task.id),
        "--file",
        "<file>",
      ),
    );
    expect(brief).toContain("Never post a review or comment to GitHub");
  });

  test("its brief overrides an older task text that says to review another way", () => {
    const { task } = reviewTask();
    store.updateTask(task.id, {
      summary: `Do a guided Plannotator review of ${PR} (/plannotator-review ${PR}).`,
    });
    const brief = briefOf(
      codingLaunch(store, config(), store.getTask(task.id)!).argv,
    );
    const review = brief.indexOf("## The review");
    const said = brief.indexOf(
      "where the task below says to review another way",
    );
    expect(review).toBeGreaterThan(-1);
    expect(said).toBeGreaterThan(review);
    expect(said).toBeLessThan(brief.indexOf("## The task"));
  });

  test("a coding task that reviews no PR gets neither", () => {
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    const t = engine.desk.newTask("Fix export", Kind.coding);
    const launch = codingLaunch(store, config(), store.getTask(t.id)!);
    expect(launch.argv).not.toContain("--plugin-dir");
    expect(briefOf(launch.argv)).not.toContain("## The review");
  });

  test("the guide's offer says what Start does instead", () => {
    const { task } = reviewTask();
    expect(guideOffer(store, config(), task)).toContain(
      "Start runs the review agent instead: it reviews the PR itself",
    );
  });
});

describe("the skill", () => {
  const skill = () => {
    const { task } = reviewTask();
    const launch = codingLaunch(store, config(), task);
    const dir = launch.argv[launch.argv.indexOf("--plugin-dir") + 1]!;
    return readFileSync(join(dir, "skills", "code-review", "SKILL.md"), "utf8");
  };

  test("has the agent write and import its own guide before the review opens", () => {
    const text = skill();
    expect(text).toContain(
      "plannotator guide import --guide guide.json --patch guide.patch --pr <url>",
    );
    expect(text).toContain(
      "PLANNOTATOR_PORT=<port> plannotator review --json <url>",
    );
  });

  test("posts the findings through Plannotator's live annotation API", () => {
    const text = skill();
    expect(text).toContain("/api/external-annotations");
    expect(text).toContain('"source": "riker-review"');
    expect(text).toContain("move review_closed");
  });

  test("never posts to GitHub itself nor runs Riker's guide", () => {
    const text = skill();
    expect(text).toContain("Never post to GitHub yourself");
    expect(text).not.toContain("riker-tools review");
    expect(text).not.toContain("move action");
  });
});

describe("review_closed", () => {
  test("a review posted to GitHub closes the task", async () => {
    const { engine, task } = reviewTask();
    const r = await closed(engine, task.id, POSTED);
    expect(r).toEqual({
      ok: true,
      result: `${taskRef(task.id)}: Pull request reviewed on GitHub: ${PR}; closed`,
    });
    expect(store.getTask(task.id)!.status).toBe("done");
  });

  test("closed with nothing posted, the task stays open", async () => {
    const { engine, task } = reviewTask();
    const r = await closed(engine, task.id, DISMISSED);
    expect(r).toEqual({
      ok: true,
      result: `${taskRef(task.id)}: nothing was posted to GitHub; the task stays open`,
    });
    expect(store.getTask(task.id)!.status).toBe("open");
  });

  test("notes the owner sent back are not handed on: the agent that ran the review has them", async () => {
    const { engine, task } = reviewTask();
    const before = store.turnsForTask(task.id).length;
    const r = await closed(engine, task.id, NOTES);
    expect(r.ok).toBe(true);
    expect(store.getTask(task.id)!.status).toBe("open");
    expect(store.turnsForTask(task.id)).toHaveLength(before);
    expect(mux.windows).toHaveLength(0);
  });

  test("another task's agent may not close it", async () => {
    const { engine, task } = reviewTask();
    const other = engine.desk.newTask("Something else", Kind.coding);
    const r = await closed(engine, task.id, POSTED, agentOf(other.id));
    expect(r.ok).toBe(false);
    expect(r.result).toContain("an agent changes only its own task");
    expect(store.getTask(task.id)!.status).toBe("open");
  });

  test("a task that reviews no PR asked of the owner is refused", async () => {
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    const t = engine.desk.newTask("Fix export", Kind.coding);
    const r = await closed(engine, t.id, POSTED);
    expect(r).toEqual({
      ok: false,
      result: `${taskRef(t.id)} reviews no pull request asked of you`,
    });
    expect(store.getTask(t.id)!.status).toBe("open");
  });
});

describe("review_closed with Request Changes", () => {
  const KEY = "github:acme/api#40";

  // The PR as a read leaves it: its author, and its head.
  function read(head: string) {
    store.setPrStatus({
      subject_key: KEY,
      repo: "acme/api",
      number: 40,
      url: PR,
      state: "open",
      checks: "pass",
      review: "changes",
      mergeable: "clean",
      queue: "none",
      queue_position: null,
      queue_reason: null,
      fetched_at: TEST_NOW.toISOString(),
      error: null,
      head_oid: head,
    });
  }

  function started() {
    const r = reviewTask();
    writePrPeople(
      store.db,
      KEY,
      {
        author: "alice",
        reviewers: [],
        requestedUsers: [],
        requestedTeams: [],
      },
      TEST_NOW.toISOString(),
    );
    read("a".repeat(40));
    return r;
  }

  test("keeps the task and its agent open, waiting on the PR's author", async () => {
    const { engine, task } = started();
    await engine.desk.run(engine.desk.startAgent(task.id, { branch: "pr:40" }));
    expect(mux.windows).toHaveLength(1);
    const r = await closed(engine, task.id, CHANGES);
    expect(r.ok).toBe(true);
    expect(r.result).toContain(
      `${taskRef(task.id)}: Changes requested on GitHub: ${PR}; waiting on @alice`,
    );
    expect(r.result).toContain("continue the review from there");
    const after = store.getTask(task.id)!;
    expect(after.status).toBe("open");
    expect(after.waiting_on).toBe("@alice");
    expect(mux.windows).toHaveLength(1);
    expect(awaitsAuthor(store, task.id)).toMatchObject({ author: "@alice" });
  });

  test("an author Riker has not read is waited on in words", async () => {
    const { engine, task } = reviewTask();
    await closed(engine, task.id, CHANGES);
    expect(store.getTask(task.id)!.waiting_on).toBe("the PR's author");
  });

  test("Approve and Comment posted to GitHub still close the task", async () => {
    for (const out of [APPROVED_ON_GITHUB, POSTED]) {
      const { engine, task } = started();
      const r = await closed(engine, task.id, out);
      expect(r.ok).toBe(true);
      expect(r.result).toContain("closed");
      expect(store.getTask(task.id)!.status).toBe("done");
    }
  });

  test("posted again after the author answered, the task closes and stops waiting", async () => {
    const { engine, task } = started();
    await closed(engine, task.id, CHANGES);
    await closed(engine, task.id, APPROVED_ON_GITHUB);
    expect(store.getTask(task.id)!.status).toBe("done");
    expect(awaitsAuthor(store, task.id)).toBeNull();
  });

  test("a push wakes the agent to continue the review, once", async () => {
    const { engine, task } = started();
    await engine.desk.run(engine.desk.startAgent(task.id, { branch: "pr:40" }));
    await closed(engine, task.id, CHANGES);
    // A read with the head unchanged is no push.
    read("a".repeat(40));
    expect(authorPushes(store)).toEqual([]);
    read("b".repeat(40));
    await engine.checkMerges();
    const after = store.getTask(task.id)!;
    expect(after.waiting_on).toBeNull();
    expect(awaitsAuthor(store, task.id)).toBeNull();
    const line = store
      .turnsForTask(task.id)
      .filter((t) => t.role === TurnRole.trigger)
      .at(-1)!.body;
    expect(line).toContain("@alice pushed to acme/api#40");
    expect(line).toContain("Continue the review from there");
    await engine.idle();
    expect(mux.sent.map((x) => x.text).join("\n")).toContain(
      "@alice pushed to acme/api#40",
    );
    read("c".repeat(40));
    expect(authorPushes(store)).toEqual([]);
  });

  test("a head no read had when changes were asked is the one waited past", async () => {
    const { engine, task } = reviewTask();
    await closed(engine, task.id, CHANGES);
    read("a".repeat(40));
    expect(authorPushes(store)).toEqual([]);
    read("b".repeat(40));
    expect(authorPushes(store).map((p) => p.taskId)).toEqual([task.id]);
  });

  test("a closed review stops waiting", async () => {
    const { engine, task } = started();
    await closed(engine, task.id, CHANGES);
    await engine.desk.run(engine.desk.close(task.id));
    read("b".repeat(40));
    expect(authorPushes(store)).toEqual([]);
    expect(awaitsAuthor(store, task.id)).toBeNull();
  });
});
