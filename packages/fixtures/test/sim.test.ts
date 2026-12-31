// The sim's fake GitHub, read through the real parsers: pollGithub and
// toMessage for notifications, readPrBatch and readPrView for PR status.
// If a shape drifts from what Riker parses, these fail.

import { triagePlugin } from "@riker/triage";
import { githubPlugin } from "@riker/github";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "@riker/core/engine";
import {
  feedbackText,
  markRead,
  readFeedback,
  unreadFeedback,
} from "@riker/core/feedback";
import { pollGithub } from "@riker/github/ingest";
import { prChip, prsByTask, type PrRef } from "@riker/core/pr";
import { prBatchQuery, prPeople, readPrView } from "@riker/github/pr-status";
import type { Store } from "@riker/core/store";
import { Kind, PrChecks, PrReview, PrState } from "@riker/core/types";
import {
  diffLines,
  makeCheckout,
  repoRoot,
  type SimCheckout,
} from "../src/sim/checkout";
import { applyEvent, SCENARIOS, type SimEvent } from "../src/sim/events";
import {
  emptyState,
  saveState,
  simApi,
  simPrFetch,
  SIM_ME,
  SIM_REPO,
  type SimState,
} from "../src/sim/github";
import { linkOpened } from "../src/sim/link";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import {
  fakeBrain,
  freshHome,
  prStatusOf,
  testConfig,
} from "@riker/core/test/support/helpers";
import { advanceClock, frozenClock } from "@riker/core/test/support/clock";
import { testSeams, useMux } from "@riker/core/test/support/seams";

let store: Store;

// The sim stamps each event with the clock: one second apart.
frozenClock();

let checkout: SimCheckout;
let file: string;
let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "riker-sim-test-"));
  checkout = makeCheckout(repoRoot(process.cwd()), scratch);
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function simState(over: Partial<SimState> = {}): SimState {
  return emptyState({
    checkout: checkout.path,
    base: checkout.base,
    commits: checkout.commits,
    work: { taskId: null, ...checkout.work },
    ...over,
  });
}

// Apply events and write the file the fakes read.
function happen(s: SimState, ...events: SimEvent[]): SimState {
  for (const e of events) {
    advanceClock(1000);
    applyEvent(s, e);
  }
  saveState(file, s);
  return s;
}

const ref = (n: number): PrRef => ({
  repo: SIM_REPO,
  number: n,
  url: `https://github.com/${SIM_REPO}/pull/${n}`,
});

async function status(n: number) {
  const got = (await simPrFetch(file)([ref(n)])).views.get(ref(n).url);
  if (!got || got instanceof Error) {
    throw got ?? new Error("missing");
  }
  return readPrView(got);
}

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
  file = join(process.env.RIKER_HOME ?? "", "sim", "github.json");
});

describe("the checkout", () => {
  test("has no remote, and main sits behind the work branch", () => {
    const remotes = Bun.spawnSync(["git", "-C", checkout.path, "remote"])
      .stdout.toString()
      .trim();
    expect(remotes).toBe("");
    expect(checkout.commits.length).toBeGreaterThan(0);
    expect(
      diffLines(checkout.path, "main", checkout.work.branch).files.length,
    ).toBeGreaterThan(0);
  });
});

describe("notifications, through pollGithub and toMessage", () => {
  test("a review asked of you: a PR message naming you, with its head", async () => {
    happen(simState(), { type: "pr-open", by: "bob", title: "Tidy up" });
    const [m] = await pollGithub(null, simApi(file));
    expect(m.threadKey).toBe(`github:${SIM_REPO}#1`);
    expect(m.author).toBe("bob");
    expect(m.fromMe).toBe(false);
    expect(m.title).toBe(`${SIM_REPO}#1 PR: Tidy up (review requested)`);
    expect(m.url).toBe(`https://github.com/${SIM_REPO}/pull/1`);
    expect(m.meta).toMatchObject({
      repo: SIM_REPO,
      number: 1,
      type: "PullRequest",
      reason: "review_requested",
      head: "sim/pr-1",
      requested: { me: true, teams: [] },
    });
  });

  test("your own PR is heard only when someone else acts on it", async () => {
    const s = happen(simState(), { type: "pr-open", mine: true });
    expect(await pollGithub(null, simApi(file))).toEqual([]);
    happen(s, { type: "comment", by: "alice", body: "Why this?" });
    const [m] = await pollGithub(null, simApi(file));
    expect(m.body).toBe("Why this?");
    expect(m.meta?.reason).toBe("author");
    expect(m.url).toMatch(/pull\/1#issuecomment-\d+$/);
  });

  test("a mention says so; your own comment is not heard", async () => {
    const s = happen(simState(), { type: "pr-open", by: "bob" });
    happen(
      s,
      { type: "comment", by: SIM_ME, body: "looking" },
      { type: "mention", by: "bob" },
    );
    const [m] = await pollGithub(null, simApi(file));
    expect(m.meta?.reason).toBe("mention");
    expect(m.body).toContain(`@${SIM_ME}`);
  });

  test("a review's line comments sit on lines of the PR's diff", async () => {
    const s = happen(simState(), { type: "pr-open", mine: true });
    happen(s, { type: "review", by: "alice", verdict: "changes", comments: 3 });
    const [m] = await pollGithub(null, simApi(file));
    expect(m.author).toBe("alice");
    expect(m.url).toMatch(/#pullrequestreview-\d+$/);
    const diff = diffLines(checkout.path, "main", checkout.work.branch);
    const spots = m.body.split("\n").slice(1);
    expect(spots).toHaveLength(3);
    for (const spot of spots) {
      const [path, line] = spot.split(":");
      expect(diff.lines).toContainEqual({ path, line: Number(line) });
    }
  });

  test("since: only what changed after it", async () => {
    const s = happen(simState(), { type: "pr-open", by: "bob" });
    const since = advanceClock(1).toISOString();
    expect(await pollGithub(since, simApi(file))).toEqual([]);
    happen(s, { type: "comment", by: "bob", body: "ping" });
    const got = await pollGithub(since, simApi(file));
    expect(got.map((m) => m.body)).toEqual(["ping"]);
  });

  test("a path the sim does not have is a 404", async () => {
    happen(simState());
    await expect(simApi(file)("repos/acme/x/pulls/1")).rejects.toThrow(
      "HTTP 404",
    );
  });
});

describe("PR status, through readPrBatch and readPrView", () => {
  test("the review cycle, step by step", async () => {
    const s = happen(simState(), { type: "pr-open", mine: true });
    expect(await status(1)).toMatchObject({
      state: PrState.open,
      checks: PrChecks.pending,
      review: PrReview.required,
    });
    happen(s, { type: "review", by: "alice", verdict: "changes" });
    expect((await status(1)).review).toBe(PrReview.changes);
    happen(s, { type: "ci", result: "fail" });
    expect((await status(1)).checks).toBe(PrChecks.fail);
    happen(s, { type: "push" });
    expect((await status(1)).checks).toBe(PrChecks.pending);
    happen(s, { type: "ci", result: "pass" });
    expect((await status(1)).checks).toBe(PrChecks.pass);
    happen(s, { type: "review", by: "alice", verdict: "approve" });
    expect((await status(1)).review).toBe(PrReview.approved);
    happen(s, { type: "merge" });
    expect((await status(1)).state).toBe(PrState.merged);
  });

  test("names who opened, reviewed and is asked, through prPeople", async () => {
    const s = happen(simState(), {
      type: "pr-open",
      by: "bob",
      team: "reviewers",
    });
    happen(s, { type: "review", by: "alice", verdict: "comment" });
    const got = (await simPrFetch(file)([ref(1)])).views.get(ref(1).url);
    if (!got || got instanceof Error) {
      throw got ?? new Error("missing");
    }
    expect(prPeople(got)).toMatchObject({
      author: "bob",
      reviewers: ["alice"],
      requestedTeams: [`${s.repo.split("/")[0]}/reviewers`],
    });
  });

  test("a PR or repo the sim does not have comes back as an error, per PR", async () => {
    happen(simState(), { type: "pr-open", by: "bob" });
    const other = {
      repo: "acme/x",
      number: 1,
      url: "https://github.com/acme/x/pull/1",
    };
    const batch = await simPrFetch(file)([ref(1), ref(9), other]);
    expect(batch.views.get(ref(1).url)).not.toBeInstanceOf(Error);
    expect(batch.views.get(ref(9).url)).toBeInstanceOf(Error);
    expect(batch.views.get(other.url)).toBeInstanceOf(Error);
    expect(batch.budget?.remaining).toBe(5000);
  });

  test("answers the aliases the real query asks for", () => {
    expect(prBatchQuery([ref(1), ref(2)])).toContain("p1: repository");
  });
});

describe("the engine on the sim", () => {
  test("review-cycle: feedback on the work task, its PR merged", async () => {
    fakeBrain(() => null);
    const work = store.createTask({
      title: "work",
      kind: Kind.coding,
      repo: SIM_REPO,
      branch: checkout.work.branch,
      channel: "github",
    });
    store.createSession({
      id: "s1",
      taskId: work.id,
      kind: "tmux",
      cwd: "/tmp",
      startedBy: "riker",
    });
    const s = simState({ work: { taskId: work.id, ...checkout.work } });
    const github = githubPlugin({ api: simApi(file), prs: simPrFetch(file) });
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [triagePlugin(), github],
    });
    for (const step of SCENARIOS["review-cycle"].steps) {
      advanceClock(1000);
      const done = applyEvent(s, step.event);
      saveState(file, s);
      linkOpened(store, s, done);
      await github.connector.poll(true);
      await engine.triageInbox();
    }
    const feedback = unreadFeedback(store, work.id);
    expect(feedback.map((m) => m.author)).toEqual(["alice", "alice"]);
    const pr = prStatusOf(store, work.id);
    expect(pr?.state).toBe(PrState.merged);
    expect(prChip(pr!).text).toBe("#1 merged");
    expect(store.getTask(work.id)?.merged_at).not.toBeNull();
  });

  test("with forwarding on, a review and a comment reach the task's agent once, as the PR read has them", async () => {
    store = freshHome({ forwardReviews: { enabled: true } });
    fakeBrain(() => null);
    const work = store.createTask({
      title: "work",
      kind: Kind.coding,
      repo: SIM_REPO,
      branch: checkout.work.branch,
      channel: "github",
    });
    const s = simState({ work: { taskId: work.id, ...checkout.work } });
    const github = githubPlugin({ api: simApi(file), prs: simPrFetch(file) });
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [triagePlugin(), github],
    });
    const events: SimEvent[] = [
      { type: "pr-open", mine: true, reviewer: "alice" },
      { type: "review", verdict: "changes", comments: 2, body: "Not yet." },
      { type: "comment", by: "bob", body: "And the docs?" },
    ];
    for (const e of events) {
      advanceClock(1000);
      linkOpened(store, s, applyEvent(s, e));
      saveState(file, s);
      await github.connector.poll(true);
      await engine.triageInbox();
      await engine.checkMerges();
    }
    await engine.checkMerges();
    expect(store.pendingTurns(work.id).map((t) => t.body)).toEqual([
      expect.stringContaining("a review by @alice on sim/riker#1"),
      expect.stringContaining("a comment by @bob on sim/riker#1"),
    ]);
    const read = readFeedback(store, work.id);
    const text = feedbackText(read);
    for (const c of s.comments.filter((x) => x.review)) {
      expect(text).toContain(`${c.path}:${c.line}\n> ${c.body}`);
    }
    expect(text.match(/> Not yet\./g)).toHaveLength(1);
    expect(text.match(/And the docs\?/g)).toHaveLength(1);
    markRead(store, work.id, read);
    expect(feedbackText(readFeedback(store, work.id))).toBe("No new feedback.");
  });

  test("a review on the owner's PR is a node, and its task waits on it until it is handled", async () => {
    fakeBrain(() => null);
    const work = store.createTask({
      title: "work",
      kind: Kind.coding,
      repo: SIM_REPO,
      branch: checkout.work.branch,
      channel: "github",
    });
    const s = simState({ work: { taskId: work.id, ...checkout.work } });
    const github = githubPlugin({ api: simApi(file), prs: simPrFetch(file) });
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [triagePlugin(), github],
    });
    const step = async (e?: SimEvent) => {
      if (e) {
        advanceClock(1000);
        linkOpened(store, s, applyEvent(s, e));
      }
      saveState(file, s);
      await github.connector.poll(true);
      await engine.idle();
    };
    const key = `github:${SIM_REPO.toLowerCase()}#1`;
    const waiting = () => prsByTask(store).feedback.get(work.id) ?? null;
    // The first read watches the PR from then on.
    await step({ type: "pr-open", mine: true, reviewer: "alice" });
    expect(store.reviewsSince(key)).not.toBeNull();
    await step({ type: "review", by: "alice", verdict: "changes" });
    expect(store.reviewsOfPr(key)).toMatchObject([
      { state: "changes", meta: { author: "alice", handled: false } },
    ]);
    expect(waiting()).toBe("changes requested");
    await step({ type: "resolve" });
    expect(store.reviewsOfPr(key)[0].meta.why).toBe("threads resolved");
    expect(waiting()).toBeNull();
    // A comment with no threads waits for a push.
    await step({ type: "review", by: "bob", verdict: "comment", comments: 0 });
    expect(waiting()).toBe("review submitted");
    await step({ type: "push" });
    expect(store.reviewsOfPr(key)[1].meta.why).toBe("pushed after");
    expect(waiting()).toBeNull();
    // Approved with CI green: GitHub calls it ready, nothing waits.
    await step({
      type: "review",
      by: "alice",
      verdict: "comment",
      comments: 1,
    });
    expect(waiting()).toBe("review submitted");
    // Alice's approval replaces her change request in GitHub's decision.
    await step({ type: "review", by: "alice", verdict: "approve" });
    await step({ type: "ci", result: "pass" });
    await step({ type: "resolve" });
    expect(store.prStatus(key)?.merge_state).toBe("clean");
    expect(waiting()).toBeNull();
  });

  test("every scenario plays", () => {
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      const s = simState();
      for (const step of scenario.steps) {
        expect(() => applyEvent(s, step.event), name).not.toThrow();
      }
    }
  });
});

describe("a reviewer's PR", () => {
  test("is one commit's change over main, not every commit since", () => {
    const s = happen(simState(), { type: "pr-open", by: "bob" });
    const p = s.pulls[0]!;
    const subject = Bun.spawnSync([
      "git",
      "-C",
      checkout.path,
      "log",
      "-1",
      "--format=%s",
      p.head,
    ])
      .stdout.toString()
      .trim();
    const sha = checkout.commits.find(
      (c) =>
        Bun.spawnSync([
          "git",
          "-C",
          checkout.path,
          "log",
          "-1",
          "--format=%s",
          c,
        ])
          .stdout.toString()
          .trim() === subject,
    )!;
    const own = Bun.spawnSync([
      "git",
      "-C",
      checkout.path,
      "diff",
      "--name-only",
      `${sha}^1`,
      sha,
    ])
      .stdout.toString()
      .split("\n")
      .filter(Boolean)
      .sort();
    expect([...p.files].sort()).toEqual(own);
    const parents = Bun.spawnSync([
      "git",
      "-C",
      checkout.path,
      "log",
      "-1",
      "--format=%P",
      p.head,
    ])
      .stdout.toString()
      .trim();
    const main = Bun.spawnSync([
      "git",
      "-C",
      checkout.path,
      "rev-parse",
      "main",
    ])
      .stdout.toString()
      .trim();
    expect(parents).toBe(main);
  });

  test("the guide reads its words and threads from the sim", async () => {
    const { simReviews } = await import("../src/sim/github");
    const s = happen(simState(), {
      type: "pr-open",
      by: "bob",
      title: "Tidy up",
      body: "Shorter words.",
    });
    happen(s, { type: "review", by: "carol", verdict: "changes", comments: 1 });
    const read = await simReviews(file).context(ref(1));
    expect(read.lastReviewed).toBeNull();
    expect(read.text).toContain("Title: Tidy up");
    expect(read.text).toContain("Shorter words.");
    expect(read.text).toContain("Review threads already on it");
    expect(read.text).toContain("Reviews so far: carol changes requested");
  });
});

test("a PR's files include the ones it deletes, which take no line comments", () => {
  const dir = mkdtempSync(join(tmpdir(), "riker-sim-diff-"));
  try {
    const git = (...args: string[]) =>
      Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.invalid",
          ...args,
        ],
        { cwd: dir },
      );
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "kept.txt"), "one\n");
    writeFileSync(join(dir, "gone.txt"), "two\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(dir, "kept.txt"), "one\nmore\n");
    rmSync(join(dir, "gone.txt"));
    git("checkout", "-q", "-b", "pr");
    git("commit", "-q", "-am", "change");
    const diff = diffLines(dir, "main", "pr");
    expect(diff.files.sort()).toEqual(["gone.txt", "kept.txt"]);
    expect(diff.lines).toEqual([{ path: "kept.txt", line: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("a PR's files", () => {
  test("a renamed file is listed by its new name, as GitHub lists it", () => {
    const repo = mkdtempSync(join(tmpdir(), "riker-sim-rename-"));
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", repo, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@riker.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@riker.invalid",
        },
      });
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "old.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "kept.ts"), "export const b = 1;\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "pr");
      git("mv", "old.ts", "renamed.ts");
      writeFileSync(join(repo, "kept.ts"), "export const b = 2;\n");
      git("commit", "-q", "-am", "rename and edit");
      expect(diffLines(repo, "main", "pr").files.sort()).toEqual([
        "kept.ts",
        "renamed.ts",
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
