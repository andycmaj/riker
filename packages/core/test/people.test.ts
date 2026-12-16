import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { writeMembership, writePrPeople } from "../src/identities";
import { codingBrief } from "../src/agents";
import {
  claimGithubLogin,
  claimSlackSelf,
  githubToProfile,
  listPeople,
  mePerson,
  myIdentities,
  myTeams,
  namesByIdentity,
  peopleBlock,
  personFor,
  personText,
  runRules,
  seeGithubProfile,
  seeSlackProfile,
} from "../src/people";
import { acceptProposals, rejectProposals } from "../src/proposals";
import { searchIndex, search } from "../src/search";
import type { Store } from "../src/store";
import { Kind, type MessageRow } from "../src/types";
import { config, freshHome } from "./support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

type Row = { from_key: string; kind: string; to_key: string; by: string };

function edgesOf(kind: string): Row[] {
  return store.db
    .query(
      "SELECT from_key, kind, to_key, by FROM edges WHERE kind = ? ORDER BY from_key, to_key",
    )
    .all(kind) as Row[];
}

function pairs(kind: string): string[] {
  return edgesOf(kind).map((e) => `${e.from_key} -> ${e.to_key}`);
}

let n = 0;
function github(
  author: string,
  meta: Record<string, unknown> = {},
  thread = "github:acme/ledger#7",
): MessageRow {
  n++;
  return store.insertMessage({
    channel: "github",
    externalId: `gh:${n}`,
    threadKey: thread,
    author,
    authorName: author,
    title: "acme/ledger#7 PR: Faster CSV",
    body: "please look",
    receivedAt: `2026-12-01T10:${String(n).padStart(2, "0")}:00Z`,
    meta: { repo: "acme/ledger", number: 7, type: "PullRequest", ...meta },
  })!;
}

function slack(
  author: string,
  name: string,
  ts: string,
  threadTs?: string,
): MessageRow {
  n++;
  return store.insertMessage({
    channel: "slack",
    externalId: `slack:C1:${ts}`,
    threadKey: `slack:C1:${threadTs ?? ts}`,
    author,
    authorName: name,
    title: "#ledger",
    body: "hi",
    receivedAt: `2026-12-01T11:${String(n).padStart(2, "0")}:00Z`,
    meta: { channel: "C1", ts, thread_ts: threadTs, dm: false },
  })!;
}

describe("identities at ingest", () => {
  test("a GitHub message names its author, who opened the PR, and whom it asks", () => {
    github("erin", {
      reason: "review_requested",
      openedBy: "Erin",
      requested: {
        me: false,
        users: ["Me", "dependabot[bot]"],
        teams: ["acme/payments"],
      },
    });
    const subjects = store.db
      .query(
        "SELECT key, type, title FROM subjects WHERE type IN ('identity', 'team') ORDER BY key",
      )
      .all();
    expect(subjects).toEqual([
      { key: "github:@acme/payments", type: "team", title: "acme/payments" },
      { key: "github:@erin", type: "identity", title: "erin" },
      { key: "github:@me", type: "identity", title: "Me" },
    ]);
    expect(pairs(EdgeKind.authoredBy)).toEqual([
      "github:acme/ledger#7 -> github:@erin",
    ]);
    expect(pairs(EdgeKind.reviewRequested)).toEqual([
      "github:acme/ledger#7 -> github:@acme/payments",
      "github:acme/ledger#7 -> github:@me",
    ]);
  });

  test("GitHub's stand-in author and app logins name nobody", () => {
    github("github");
    github("dependabot[bot]");
    const n = store.db
      .query("SELECT COUNT(*) AS n FROM subjects WHERE type = 'identity'")
      .get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("a Slack thread's root author opened it; a reply's author did not; a bot is no one", () => {
    slack("U01ROOT", "Ruth Root", "100.1");
    slack("U02REPLY", "Rex Reply", "100.2", "100.1");
    slack("B03BOT", "deploybot (bot)", "100.3");
    expect(pairs(EdgeKind.authoredBy)).toEqual([
      "slack:C1:100.1 -> slack:@U01ROOT",
    ]);
    const titles = store.db
      .query(
        "SELECT key, title FROM subjects WHERE type = 'identity' ORDER BY key",
      )
      .all();
    expect(titles).toEqual([
      { key: "slack:@U01ROOT", title: "Ruth Root" },
      { key: "slack:@U02REPLY", title: "Rex Reply" },
    ]);
  });
});

describe("a PR read", () => {
  test("names who opened and reviewed it, and replaces whom it asks", () => {
    github("erin", {
      reason: "review_requested",
      requested: { me: true, users: ["me", "sam"], teams: [] },
    });
    writePrPeople(
      store.db,
      "github:acme/ledger#7",
      {
        author: "erin",
        reviewers: ["sam"],
        requestedUsers: ["me"],
        requestedTeams: ["acme/payments"],
      },
      "2026-12-01T12:00:00Z",
    );
    expect(pairs(EdgeKind.reviewedBy)).toEqual([
      "github:acme/ledger#7 -> github:@sam",
    ]);
    expect(pairs(EdgeKind.reviewRequested)).toEqual([
      "github:acme/ledger#7 -> github:@acme/payments",
      "github:acme/ledger#7 -> github:@me",
    ]);
    expect(pairs(EdgeKind.authoredBy)).toEqual([
      "github:acme/ledger#7 -> github:@erin",
    ]);
  });
});

describe("the owner", () => {
  test("the gh login and the Slack self id are person:me, and nothing else is", () => {
    claimGithubLogin(store, "Andy");
    claimSlackSelf(store, "U0ME", "Andy C");
    github("erin");
    const me = mePerson(store)!;
    expect(me.name).toBe("Andy");
    expect(myIdentities(store).sort()).toEqual(["github:@andy", "slack:@U0ME"]);
    expect(personFor(store, "github:@erin")).toBeNull();
    expect(
      edgesOf(EdgeKind.identityOf)
        .map((e) => e.by)
        .sort(),
    ).toEqual(["rule:gh-login", "rule:slack-self"]);
    claimGithubLogin(store, "andy");
    expect(listPeople(store)).toHaveLength(1);
  });

  test("the owner's teams are the ones their accounts are member_of", () => {
    claimGithubLogin(store, "andy");
    writeMembership(
      store.db,
      "github:@andy",
      ["acme/payments", "acme/everyone"],
      "2026-12-01T00:00:00Z",
    );
    expect(myTeams(store).sort()).toEqual(["acme/everyone", "acme/payments"]);
    writeMembership(
      store.db,
      "github:@andy",
      ["acme/payments"],
      "2026-12-02T00:00:00Z",
    );
    expect(myTeams(store)).toEqual(["acme/payments"]);
  });
});

describe("exact rules", () => {
  test("one email on a Slack and a GitHub account links them, with its evidence", () => {
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile(store, "U07JANE", "Jane Doe", "Jane@Acme.com");
    expect(githubToProfile(store, 5)).toEqual(["jdoe"]);
    seeGithubProfile(store, "jdoe", "J. Doe", "jane@acme.com");
    expect(githubToProfile(store, 5)).toEqual([]);
    expect(runRules(store)).toEqual({ linked: 1, proposed: 0 });
    const p = personFor(store, "github:@jdoe");
    expect(p).not.toBeNull();
    expect(personFor(store, "slack:@U07JANE")).toBe(p);
    expect(listPeople(store).map((x) => x.name)).toEqual(["Jane Doe"]);
    const ev = store.db
      .query(
        "SELECT by, evidence FROM edges WHERE kind = 'identity_of' AND from_key = 'github:@jdoe'",
      )
      .get() as { by: string; evidence: string };
    expect(ev.by).toBe("rule:email");
    expect(JSON.parse(ev.evidence)).toEqual({ rule: "email" });
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
  });

  test("with no Slack email to match (the token cannot read emails), no GitHub profile is read", () => {
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile(store, "U07JANE", "Jane Doe", null);
    expect(githubToProfile(store, 5)).toEqual([]);
  });

  test("a Slack account with the owner's GitHub email joins person:me", () => {
    claimGithubLogin(store, "andy");
    slack("U0ME", "Andy C", "200.1");
    seeSlackProfile(store, "U0ME", "Andy C", "a@x.com");
    seeGithubProfile(store, "andy", null, "a@x.com");
    expect(runRules(store).linked).toBe(1);
    expect(personFor(store, "slack:@U0ME")).toBe(mePerson(store)!.id);
  });

  test("an email rule never joins two people already apart", () => {
    claimGithubLogin(store, "andy");
    claimSlackSelf(store, "U0ME", "Andy C");
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile(store, "U07JANE", "Jane Doe", "jane@acme.com");
    seeGithubProfile(store, "jdoe", null, "jane@acme.com");
    runRules(store);
    // Jane's Slack now claims the owner's GitHub email: two people already.
    seeGithubProfile(store, "andy", null, "jane@acme.com");
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
    expect(personFor(store, "github:@andy")).toBe(mePerson(store)!.id);
    expect(personFor(store, "slack:@U07JANE")).not.toBe(mePerson(store)!.id);
  });
});

describe("fuzzy rules propose, and only the owner decides", () => {
  function sameName() {
    github("janedoe");
    slack("U07JANE", "Jane Doe", "200.1");
  }

  test("the same name on two sources is one System task, asked once", () => {
    sameName();
    expect(runRules(store)).toEqual({ linked: 0, proposed: 1 });
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
    const tasks = store.listTasks().filter((t) => t.kind === Kind.system);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe(
      "Same person? Jane Doe on Slack, @janedoe on GitHub",
    );
    expect(personFor(store, "github:@janedoe")).toBeNull();
    expect(edgesOf(EdgeKind.identityOf)).toEqual([]);
  });

  test("y links the pair as one person, by the owner", () => {
    sameName();
    runRules(store);
    const task = store.listTasks().find((t) => t.kind === Kind.system)!;
    expect(acceptProposals(store, task.id)).toBe(
      "linked github @janedoe and slack Jane Doe as Jane Doe",
    );
    expect(personFor(store, "github:@janedoe")).toBe(
      personFor(store, "slack:@U07JANE"),
    );
    expect(edgesOf(EdgeKind.identityOf).map((e) => e.by)).toEqual([
      "owner",
      "owner",
    ]);
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
  });

  test("x keeps them apart for good", () => {
    sameName();
    runRules(store);
    const task = store.listTasks().find((t) => t.kind === Kind.system)!;
    expect(rejectProposals(store, task.id)).toBe("kept apart");
    expect(pairs(EdgeKind.notIdentityOf)).toEqual([
      "github:@janedoe -> slack:@U07JANE",
    ]);
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
    expect(personFor(store, "github:@janedoe")).toBeNull();
  });

  test("short names say too little to pair", () => {
    github("bob");
    slack("U08BOB", "Bob", "300.1");
    expect(runRules(store)).toEqual({ linked: 0, proposed: 0 });
  });
});

describe("readers", () => {
  function linkedJane(): number {
    github("jdoe", { openedBy: "jdoe" });
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile(store, "U07JANE", "Jane Doe", "jane@acme.com");
    seeGithubProfile(store, "jdoe", null, "jane@acme.com");
    runRules(store);
    return personFor(store, "github:@jdoe")!;
  }

  test("@jane in search finds a row her GitHub account wrote on", () => {
    linkedJane();
    const task = store.createTask({
      title: "Faster CSV",
      summary: "",
      kind: Kind.coding,
      channel: "github",
    });
    const m = github("jdoe", {}, "github:acme/ledger#9");
    store.fileMessage(m.id, "coding", "filed", task.id);
    const item = {
      type: "task" as const,
      key: `t${task.id}`,
      task: store.getTask(task.id)!,
      lane: "work",
      priority: 0,
      slipped: false,
      at: task.created_at,
      group: null,
      copy: false,
      tags: [],
    };
    const docs = searchIndex([{ section: "work", items: [item] } as never], {
      messages: store.messagesForTasks([task.id]),
      people: namesByIdentity(store),
    });
    const hits = search(docs, "@jane");
    expect(hits.map((h) => h.why)).toEqual(["Jane Doe"]);
  });

  test("a coding brief names the people on the task's Subjects, never the owner", () => {
    claimGithubLogin(store, "andy");
    const jane = linkedJane();
    const task = store.createTask({
      title: "Review CSV",
      summary: "",
      kind: Kind.coding,
      channel: "github",
      threadKey: "github:acme/ledger#7",
    });
    github("andy", {}, "github:acme/ledger#7");
    const block = peopleBlock(store, task.id)!;
    expect(block).toBe(
      `## People on this task\n- Jane Doe (p${jane}; github @jdoe, slack Jane Doe)`,
    );
    expect(codingBrief(store, config(), store.getTask(task.id)!)).toContain(
      block,
    );
  });

  test("riker-tools person says accounts and what they opened", () => {
    linkedJane();
    expect(personText(store, "jane")).toContain("opened github:acme/ledger#7");
    expect(personText(store, "nobody-here")).toBe("no one goes by nobody-here");
  });
});
