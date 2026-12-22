import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "@riker/core/edges";
import { Engine } from "@riker/core/engine";
import { myOpenPrs } from "@riker/core/my-prs";
import type { Store } from "@riker/core/store";
import {
  Kind,
  PrChecks,
  PrReview,
  PrState,
  TaskStatus,
} from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import type { GhRaw } from "../src/client";
import { githubPlugin } from "../src/index";
import {
  MY_PRS_QUERY,
  readMyPrs,
  refreshMyPrs,
  type GqlMyPr,
} from "../src/my-prs";
import type { GqlAnswer } from "../src/pr-status";
import { testSeams, useMux } from "@riker/core/test/support/seams";

let store: Store;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

function hit(repo: string, number: number, over: GqlMyPr = {}): GqlMyPr {
  return {
    number,
    title: `change ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    createdAt: "2026-12-01T10:00:00Z",
    headRefName: `b${number}`,
    repository: { nameWithOwner: repo },
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    commits: {
      nodes: [
        {
          commit: {
            committedDate: "2026-12-01T11:00:00Z",
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: "CheckRun",
                    status: "COMPLETED",
                    conclusion: "SUCCESS",
                  },
                ],
              },
            },
          },
        },
      ],
    },
    ...over,
  };
}

const answer = (...nodes: (GqlMyPr | null)[]): GqlAnswer => ({
  data: {
    rateLimit: { remaining: 4000, resetAt: "2026-12-01T12:00:00Z" },
    search: { nodes },
  },
});

describe("the owner's open PRs from GitHub's search", () => {
  test("asks only for the owner's open PRs", () => {
    expect(MY_PRS_QUERY).toContain("is:pr is:open author:@me");
  });

  test("reads each PR hit, its ref, title, age and branch beside its view", () => {
    const got = readMyPrs(
      answer(
        hit("acme/web", 7, { reviewDecision: "APPROVED" }),
        // An issue in the search's union answers no PR fields.
        {},
        null,
      ),
    );
    expect(got.budget?.remaining).toBe(4000);
    expect(got.prs.map((p) => p.pr)).toEqual([
      {
        key: "github:acme/web#7",
        repo: "acme/web",
        number: 7,
        url: "https://github.com/acme/web/pull/7",
        title: "change 7",
        createdAt: "2026-12-01T10:00:00Z",
        branch: "b7",
      },
    ]);
    expect(got.prs[0]!.view.reviewDecision).toBe("APPROVED");
    expect(got.prs[0]!.view.statusCheckRollup).toHaveLength(1);
  });

  test("an answer with no data throws GitHub's words", () => {
    expect(() =>
      readMyPrs({ errors: [{ message: "Bad credentials" }] }),
    ).toThrow("Bad credentials");
  });

  test("writes each PR's read and its title, and replaces the list", async () => {
    await refreshMyPrs(store, async () =>
      readMyPrs(
        answer(
          hit("acme/web", 7),
          hit("acme/api", 2, { isDraft: true, reviewDecision: null }),
        ),
      ),
    );
    expect(store.prStatus("github:acme/web#7")).toMatchObject({
      state: PrState.open,
      checks: PrChecks.pass,
      review: PrReview.required,
      error: null,
    });
    expect(store.prStatus("github:acme/api#2")?.state).toBe(PrState.draft);
    expect(store.subject("github:acme/web#7")?.title).toBe("change 7");
    expect(myOpenPrs(store).prs.map((p) => p.key)).toEqual([
      "github:acme/web#7",
      "github:acme/api#2",
    ]);
    // Merged since: the next search leaves it out.
    await refreshMyPrs(store, async () =>
      readMyPrs(answer(hit("acme/api", 2))),
    );
    expect(myOpenPrs(store).prs.map((p) => p.key)).toEqual([
      "github:acme/api#2",
    ]);
  });
});

describe("a PR no task has, from a task's branch", () => {
  const onBranch = (repo: string, branch: string) => {
    const t = store.createTask({
      title: "Fix it",
      kind: Kind.coding,
      channel: "owner",
    });
    store.updateTask(t.id, { repo, branch });
    return t.id;
  };
  const listing =
    (...nodes: GqlMyPr[]) =>
    async () =>
      readMyPrs(answer(...nodes));

  test("is linked to the open task whose worktree pushed it", async () => {
    const id = onBranch("acme/web", "b7");
    await refreshMyPrs(store, listing(hit("acme/web", 7), hit("acme/api", 7)));
    expect(store.openTaskWith("github:acme/web#7")?.id).toBe(id);
    expect(store.getTask(id)?.url).toBe("https://github.com/acme/web/pull/7");
    // The same branch name in another repo is another task's work.
    expect(store.openTaskWith("github:acme/api#7")).toBeNull();
  });

  test("a PR another task has stays with it", async () => {
    const holder = onBranch("acme/web", "other");
    store.addEdge(
      holder,
      EdgeKind.worksOn,
      "https://github.com/acme/web/pull/7",
      "agent",
    );
    onBranch("acme/web", "b7");
    await refreshMyPrs(store, listing(hit("acme/web", 7)));
    expect(store.openTaskWith("github:acme/web#7")?.id).toBe(holder);
  });

  test("a closed task's branch takes nothing", async () => {
    const id = onBranch("acme/web", "b7");
    store.updateTask(id, { status: TaskStatus.done });
    await refreshMyPrs(store, listing(hit("acme/web", 7)));
    expect(store.openTaskWith("github:acme/web#7")).toBeNull();
    expect(store.getTask(id)?.url).toBeNull();
  });
});

describe("the poll lists them", () => {
  // `gh api -i`'s print of a 200 with a JSON body.
  const ok = (resource: string, body: unknown): GhRaw => ({
    code: 0,
    stdout: `HTTP/2.0 200 OK\r\nX-Ratelimit-Resource: ${resource}\r\nX-Ratelimit-Remaining: 4000\r\nX-Ratelimit-Reset: 1800001800\r\n\r\n${JSON.stringify(body)}`,
    stderr: "",
  });

  test("each poll searches, and a failed search keeps the last list", async () => {
    let search: () => GhRaw = () => ok("graphql", answer(hit("acme/web", 7)));
    const run = async (args: string[]) =>
      args[1] === "graphql"
        ? search()
        : ok("core", args[2] === "user" ? { login: "me" } : []);
    const github = githubPlugin({ run });
    new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [github],
    });
    await github.connector.poll();
    expect(myOpenPrs(store).prs.map((p) => p.key)).toEqual([
      "github:acme/web#7",
    ]);
    search = () => ({
      code: 1,
      stdout: "",
      stderr: "gh: Bad gateway (HTTP 502)",
    });
    await github.connector.poll(true);
    expect(myOpenPrs(store).prs.map((p) => p.key)).toEqual([
      "github:acme/web#7",
    ]);
  });
});
