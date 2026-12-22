// A task is made without the owner only when an escalation rule
// names the message (triage.escalate); other work waits in the Inbox, and
// m makes it a task. Joined messages fold into one Inbox row per task.

import { beforeEach, describe, expect, test } from "bun:test";
import { triagePlugin } from "../src/index";
import { DEFAULT_CONFIG, mergeConfig } from "@riker/core/config";
import { Engine } from "@riker/core/engine";
import {
  inboxCount,
  inboxRows,
  InboxFilter,
  InboxResult,
  inFilter,
  rowMessages,
} from "@riker/core/inbox";
import { type Store, taskRef } from "@riker/core/store";
import { escalation, triage } from "../src/triage";
import { Kind, type MessageRow } from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import {
  config,
  fakeBrain,
  freshHome,
  testConfig,
} from "@riker/core/test/support/helpers";
import { testSeams, useMux } from "@riker/core/test/support/seams";

let store: Store;

let n = 0;
function gh(
  meta: Record<string, unknown>,
  body = "please take a look",
): MessageRow {
  n++;
  return store.insertMessage({
    channel: "github",
    externalId: `gh:esc:${n}`,
    threadKey: `github:acme/web#${n}`,
    author: "devon",
    authorName: "devon",
    title: `acme/web#${n} PR: Add a toggle`,
    body,
    receivedAt: new Date(Date.UTC(2026, 10, 5, 9, n)).toISOString(),
    meta: { repo: "acme/web", number: n, type: "PullRequest", ...meta },
  })!;
}

function slack(
  meta: Record<string, unknown>,
  body = "can someone check the cutoff?",
): MessageRow {
  n++;
  return store.insertMessage({
    channel: "slack",
    externalId: `slack:C5:${n}`,
    threadKey: meta.dm ? `slack:D5:dm` : `slack:C5:${n}.0`,
    author: "U3",
    authorName: "Priya",
    title: "#payments",
    body,
    receivedAt: new Date(Date.UTC(2026, 10, 5, 10, n)).toISOString(),
    meta: { channel: "C5", ts: `${n}.0`, ...meta },
  })!;
}

const work = () =>
  fakeBrain(() => ({
    verdict: "coding",
    title: "Review the toggle PR",
    summary: "A PR waits on a review.",
    priority: "important",
    reason: "a review",
  }));

const rules = (extra: Partial<typeof DEFAULT_CONFIG.triage.escalate> = {}) => ({
  ...DEFAULT_CONFIG.triage.escalate,
  ...extra,
});
// triage.reviewTeams: none watched unless a test says.
const none: string[] = [];

describe("what escalates", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("GitHub: assigned, mentioned or asked to review by name", () => {
    expect(escalation(store, gh({ reason: "assign" }), rules(), none)).toBe(
      "assigned to you",
    );
    expect(escalation(store, gh({ reason: "mention" }), rules(), none)).toBe(
      "mentions you",
    );
    expect(
      escalation(
        store,
        gh({ reason: "review_requested", requested: { me: true, teams: [] } }),
        rules(),
        none,
      ),
    ).toBe("review requested of you");
    // Who was asked is unknown (the item read was a comment): it escalates.
    expect(
      escalation(store, gh({ reason: "review_requested" }), rules(), none),
    ).toBe("review requested of you");
    expect(
      escalation(store, gh({ reason: "comment" }), rules(), none),
    ).toBeNull();
    expect(
      escalation(store, gh({ reason: "author" }), rules(), none),
    ).toBeNull();
  });

  // On a PR these are the review ask rule's; on an issue they reach here.
  test("GitHub: a team's review request or tag only for a team in triage.reviewTeams", () => {
    const teamAsked = gh({
      reason: "review_requested",
      requested: { me: false, teams: ["acme/payroll"] },
    });
    expect(escalation(store, teamAsked, rules(), none)).toBeNull();
    expect(escalation(store, teamAsked, rules(), ["acme/payroll"])).toBe(
      "review requested of acme/payroll",
    );
    const teamMention = gh(
      { reason: "team_mention", type: "Issue" },
      "@acme/payroll can you check this?",
    );
    expect(escalation(store, teamMention, rules(), none)).toBeNull();
    expect(escalation(store, teamMention, rules(), ["payroll"])).toBe(
      "mentions acme/payroll",
    );
    expect(escalation(store, teamMention, rules(), ["acme/infra"])).toBeNull();
  });

  test("GitHub: a watched repo's issue only when triage.escalate.github lists it", () => {
    const watched = gh({ reason: "watched", type: "Issue" });
    expect(escalation(store, watched, rules(), none)).toBeNull();
    expect(
      escalation(
        store,
        watched,
        rules({
          github: [...DEFAULT_CONFIG.triage.escalate.github, "watched"],
        }),
        none,
      ),
    ).toBe("an issue in a repo you watch");
  });

  test("Slack: a DM or a mention of you", () => {
    expect(escalation(store, slack({ dm: true }), rules(), none)).toBe(
      "a DM to you",
    );
    expect(escalation(store, slack({ mention: true }), rules(), none)).toBe(
      "mentions you",
    );
    expect(escalation(store, slack({}), rules(), none)).toBeNull();
    expect(
      escalation(
        store,
        slack({ mention: true }),
        rules({ slack: ["dm"] }),
        none,
      ),
    ).toBeNull();
  });

  test("a partial escalate in config keeps the other defaults", () => {
    const merged = mergeConfig({
      triage: { escalate: { slack: ["dm"] } },
    } as never);
    expect(merged.triage.escalate).toEqual({
      ...DEFAULT_CONFIG.triage.escalate,
      slack: ["dm"],
    });
    expect(merged.triage.noise).toEqual(DEFAULT_CONFIG.triage.noise);
  });
});

describe("work no rule names is held for you", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("the model calls it work, but no task is made", async () => {
    work();
    const m = gh({ reason: "comment" });
    const out = await triage(store, m, {
      seams: testSeams(),
      config: config(),
    });
    expect(out).toMatchObject({ verdict: "held", taskId: null });
    expect(store.listTasks()).toHaveLength(0);
    const row = inboxRows(store).find((r) => r.key === `m${m.id}`)!;
    expect(row.result).toBe(InboxResult.held);
    expect(inFilter(row, InboxFilter.attention)).toBe(true);
    expect(inboxCount(store)).toBe(1);
    const [run] = store.triageRunsFor(m.id);
    expect(run!.rule).toBe("escalation");
  });

  test("a watched repo's issue says how to make such issues tasks", async () => {
    work();
    const out = await triage(store, gh({ reason: "watched", type: "Issue" }), {
      seams: testSeams(),
      config: config(),
    });
    expect(out).toMatchObject({ verdict: "held", taskId: null });
    expect(out.reason).toContain('add "watched" to triage.escalate.github');
  });

  test("an escalated one still becomes a task", async () => {
    work();
    const out = await triage(store, gh({ reason: "review_requested" }), {
      seams: testSeams(),
      config: config(),
    });
    expect(out.verdict).toBe("coding");
    expect(out.taskId).not.toBeNull();
  });

  test("m makes the task its verdict describes, and it leaves needs-you", async () => {
    useMux(new FakeMux());
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [triagePlugin()],
    });
    work();
    const m = gh({ reason: "comment" });
    await triage(store, m, { seams: testSeams(), config: config() });
    const task = engine.desk.heldToTask(m.id)!;
    expect(task.title).toBe("Review the toggle PR");
    expect(task.kind).toBe(Kind.coding);
    expect(task.priority).toBe("important");
    const row = inboxRows(store).find((r) => r.key === `m${m.id}`)!;
    expect(row.result).toBe(InboxResult.task);
    expect(row.taskId).toBe(task.id);
    expect(inboxCount(store)).toBe(0);
  });
});

describe("joined messages fold into one row per task", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("the newest carries the rest, and is read only when all are", () => {
    const task = store.createTask({
      title: "t",
      kind: Kind.task,
      channel: "slack",
    });
    const joined = [1, 2, 3].map(() => {
      const m = slack({ mention: true });
      store.fileMessage(m.id, null, `joined ${taskRef(task.id)}`, task.id);
      return m;
    });
    const other = slack({ dm: true });
    const rows = inboxRows(store).filter(
      (r) => r.type === "message" && r.result === InboxResult.attached,
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.key).toBe(`m${joined[2]!.id}`);
    expect(rowMessages(row!).map((m) => m.id)).toEqual(
      joined.map((m) => m.id).reverse(),
    );
    expect(inboxRows(store).some((r) => r.key === `m${other.id}`)).toBe(true);

    store.markMessageRead(joined[2]!.id);
    expect(inboxRows(store).find((r) => r.key === row!.key)!.read).toBe(false);
    for (const m of joined) {
      store.markMessageRead(m.id);
    }
    const read = inboxRows(store).find((r) => r.key === row!.key)!;
    expect(read.read).toBe(true);
    expect(inFilter(read, InboxFilter.actionable)).toBe(false);
  });
});
