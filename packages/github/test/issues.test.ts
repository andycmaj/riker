// Issues in a watched repo come in when the owner takes no part in them;
// what they take part in is the notifications' to bring, once.

import { beforeEach, describe, expect, test } from "bun:test";
import { fixedConfig } from "@riker/core/config";
import { Engine } from "@riker/core/engine";
import { messageMeta } from "@riker/core/meta";
import type { Store } from "@riker/core/store";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import { testSeams, useMux } from "@riker/core/test/support/seams";
import { githubPlugin } from "../src/index";
import type { GhNotification } from "../src/ingest";
import {
  ISSUE_PAGE,
  pollWatchedRepo,
  type GhIssue,
  type GhIssueComment,
} from "../src/issues";

const REPO = "acme/ledger";
const SINCE = "2026-11-28T00:00:00Z";
const STARTED = "2026-11-29T00:00:00Z";

let store: Store;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

function issue(n: number, extra: Partial<GhIssue> = {}): GhIssue {
  return {
    number: n,
    title: `Issue ${n}`,
    user: { login: "erin" },
    body: `body of ${n}`,
    html_url: `https://github.com/${REPO}/issues/${n}`,
    created_at: "2026-11-28T10:00:00Z",
    updated_at: "2026-11-28T10:00:00Z",
    state: "open",
    assignees: [],
    ...extra,
  };
}

function comment(
  id: number,
  n: number,
  extra: Partial<GhIssueComment> = {},
): GhIssueComment {
  return {
    id,
    issue_url: `https://api.github.com/repos/${REPO}/issues/${n}`,
    user: { login: "devon" },
    body: `comment ${id}`,
    html_url: `https://github.com/${REPO}/issues/${n}#issuecomment-${id}`,
    created_at: "2026-11-28T11:00:00Z",
    updated_at: "2026-11-28T11:00:00Z",
    ...extra,
  };
}

function fakeApi(state: {
  issues: GhIssue[];
  comments: GhIssueComment[];
  lookups?: Record<number, GhIssue>;
  notifications?: GhNotification[];
  fail?: Record<string, string>;
}) {
  const calls: string[] = [];
  const api = async (path: string): Promise<unknown> => {
    calls.push(path);
    const [route] = path.split("?");
    for (const [repo, error] of Object.entries(state.fail ?? {})) {
      if (route!.startsWith(`repos/${repo}/`)) {
        throw new Error(error);
      }
    }
    if (route === "user") {
      return { login: "me" };
    }
    if (route === "notifications") {
      return state.notifications ?? [];
    }
    if (route === `repos/${REPO}/issues`) {
      return state.issues;
    }
    if (route === `repos/${REPO}/issues/comments`) {
      return state.comments;
    }
    const one = route!.match(/issues\/(\d+)$/);
    if (one && state.lookups?.[Number(one[1])]) {
      return state.lookups[Number(one[1])];
    }
    return {};
  };
  return { api, calls };
}

const read = (
  state: Parameters<typeof fakeApi>[0],
  notified: (k: string) => boolean = () => false,
) => {
  const { api, calls } = fakeApi(state);
  return pollWatchedRepo(REPO, SINCE, STARTED, api, "me", notified).then(
    (r) => ({ ...r, calls }),
  );
};

describe("a watched repo's issues", () => {
  test("a new issue and a new comment are messages on the issue's thread", async () => {
    const { messages, cursor } = await read({
      issues: [issue(7)],
      comments: [comment(70, 7)],
    });
    expect(messages.map((m) => m.externalId)).toEqual([
      `ghi:${REPO}#7`,
      "ghc:70",
    ]);
    expect(messages.every((m) => m.threadKey === `github:${REPO}#7`)).toBe(
      true,
    );
    expect(messages[0]!.title).toBe(
      `${REPO}#7 issue: Issue 7 (opened, watched repo)`,
    );
    expect(messages[1]!.author).toBe("devon");
    expect(messages[0]!.meta).toMatchObject({
      repo: REPO,
      number: 7,
      type: "Issue",
      reason: "watched",
    });
    expect(cursor).toBe(STARTED);
  });

  test("what the owner takes part in is left to the notifications", async () => {
    const { messages } = await read(
      {
        issues: [
          issue(1, { user: { login: "Me" } }),
          issue(2, { assignees: [{ login: "me" }] }),
          issue(3, { body: "cc @me please" }),
          issue(4),
          issue(5),
        ],
        comments: [
          comment(10, 1),
          comment(20, 2),
          comment(40, 4, { body: "@me thoughts?" }),
          comment(50, 5),
        ],
      },
      (k) => k === `github:${REPO}#5`,
    );
    expect(messages.map((m) => m.externalId)).toEqual([`ghi:${REPO}#4`]);
  });

  test("an @mention of someone whose login starts with the owner's is not one", async () => {
    const { messages } = await read({
      issues: [issue(1, { body: "cc @meredith" })],
      comments: [],
    });
    expect(messages).toHaveLength(1);
  });

  test("pull requests, edits and older issues make no message", async () => {
    const { messages } = await read({
      issues: [
        issue(1, { pull_request: { url: "x" } }),
        issue(2, {
          created_at: "2026-11-20T00:00:00Z",
          updated_at: "2026-11-28T09:00:00Z",
        }),
      ],
      comments: [
        comment(10, 1),
        comment(20, 2, {
          created_at: "2026-11-20T00:00:00Z",
          updated_at: "2026-11-28T12:00:00Z",
        }),
        comment(21, 2),
      ],
    });
    expect(messages.map((m) => m.externalId)).toEqual(["ghc:21"]);
  });

  test("a comment on an issue the page did not hold reads that issue", async () => {
    const { messages, calls } = await read({
      issues: [],
      comments: [comment(90, 9), comment(91, 9)],
      lookups: { 9: issue(9, { created_at: "2026-11-01T00:00:00Z" }) },
    });
    expect(messages.map((m) => m.externalId)).toEqual(["ghc:90", "ghc:91"]);
    expect(calls.filter((c) => c === `repos/${REPO}/issues/9`)).toHaveLength(1);
  });

  test("a full page stops the cursor at its last row", async () => {
    const issues = Array.from({ length: ISSUE_PAGE }, (_, i) =>
      issue(i + 1, {
        updated_at: `2026-11-28T${String(10 + (i % 10)).padStart(2, "0")}:00:00Z`,
      }),
    );
    issues.at(-1)!.updated_at = "2026-11-28T15:30:00Z";
    const { cursor } = await read({ issues, comments: [] });
    expect(cursor).toBe("2026-11-28T15:30:00Z");
  });
});

function engineWith(
  state: Parameters<typeof fakeApi>[0],
  watch: string[] = [REPO],
) {
  const { api, calls } = fakeApi(state);
  const source = fixedConfig({ ...testConfig().get(), github: { watch } });
  // The first read's default (a day back) moves with the real clock.
  for (const repo of watch) {
    store.kvSet(`github.watch.since.${repo}`, SINCE);
  }
  const github = githubPlugin({
    api,
    prs: async () => ({ views: new Map(), budget: null }),
  });
  const engine = new Engine({
    store,
    seams: testSeams(),
    config: source,
    offline: true,
    plugins: [github],
  });
  return { engine, github: github.connector, calls };
}

const watchedRows = () =>
  store
    .messagesForThread(`github:${REPO}#7`)
    .filter((m) => messageMeta(m).channel === "github");

describe("the poll reads watched repos", () => {
  test("their issues reach the inbox once, and the cursor moves on", async () => {
    const state = { issues: [issue(7)], comments: [comment(70, 7)] };
    const { engine, github, calls } = engineWith(state);
    await github.poll();
    expect(watchedRows().map((m) => m.external_id)).toEqual([
      `ghi:${REPO}#7`,
      "ghc:70",
    ]);
    expect(engine.status.github.detail).toBe("2 new");
    const since = store.kvGet(`github.watch.since.${REPO}`);
    expect(since).not.toBeNull();
    await github.poll();
    expect(watchedRows()).toHaveLength(2);
    expect(engine.status.github.detail).toBe("up to date");
    const issueCalls = calls.filter((c) =>
      c.startsWith(`repos/${REPO}/issues?`),
    );
    expect(issueCalls.at(-1)).toContain(`since=${encodeURIComponent(since!)}`);
  });

  test("no watched repo, no issue calls", async () => {
    const { github, calls } = engineWith({ issues: [], comments: [] }, []);
    await github.poll();
    expect(calls.some((c) => c.startsWith("repos/"))).toBe(false);
  });

  test("an issue a notification brought this poll is not brought again", async () => {
    const n: GhNotification = {
      id: "1",
      reason: "comment",
      updated_at: "2026-11-28T11:00:00Z",
      subject: {
        title: "Issue 7",
        url: `https://api.github.com/repos/${REPO}/issues/7`,
        latest_comment_url: null,
        type: "Issue",
      },
      repository: {
        full_name: REPO,
        html_url: `https://github.com/${REPO}`,
      },
    };
    const { github } = engineWith({
      issues: [issue(7)],
      comments: [comment(70, 7)],
      notifications: [n],
    });
    await github.poll();
    expect(watchedRows()).toHaveLength(1);
    expect(watchedRows()[0]!.external_id).toStartWith("gh:1:");
  });

  test("a repo that cannot be read is said, and the others still come in", async () => {
    const { engine, github } = engineWith(
      {
        issues: [issue(7)],
        comments: [],
        fail: { "acme/typo": "HTTP 404: Not Found" },
      },
      ["acme/typo", REPO],
    );
    await github.poll();
    expect(watchedRows()).toHaveLength(1);
    expect(engine.status.github.state).toBe("ok");
    expect(engine.status.github.detail).toBe(
      "1 new · watch acme/typo: HTTP 404: Not Found",
    );
    expect(store.kvGet("github.watch.since.acme/typo")).toBe(SINCE);
  });
});
