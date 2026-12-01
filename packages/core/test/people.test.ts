import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { db, openDb, useDb } from "../src/db";
import { EdgeKind } from "../src/edges";
import {
  IDENTITIES_BACKFILLED,
  writeMembership,
  writePrPeople,
} from "../src/identities";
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
import * as store from "../src/store";
import { Kind, type MessageRow } from "../src/types";
import { config, freshHome } from "./support/helpers";

beforeEach(() => freshHome());

type Row = { from_key: string; kind: string; to_key: string; by: string };

function edgesOf(kind: string): Row[] {
  return db()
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
    const subjects = db()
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
    const n = db()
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
    const titles = db()
      .query(
        "SELECT key, title FROM subjects WHERE type = 'identity' ORDER BY key",
      )
      .all();
    expect(titles).toEqual([
      { key: "slack:@U01ROOT", title: "Ruth Root" },
      { key: "slack:@U02REPLY", title: "Rex Reply" },
    ]);
  });

  test("messages stored before identities were kept get them once at open", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const old = openDb(file);
    useDb(old);
    github("erin", { openedBy: "erin" });
    slack("U01ROOT", "Ruth Root", "100.1");
    old.exec("DELETE FROM edges WHERE kind = 'authored_by'");
    old.exec("DELETE FROM subjects WHERE type = 'identity'");
    old.query("DELETE FROM kv WHERE key = ?").run(IDENTITIES_BACKFILLED);
    old.close();
    useDb(openDb(file));
    expect(pairs(EdgeKind.authoredBy)).toEqual([
      "github:acme/ledger#7 -> github:@erin",
      "slack:C1:100.1 -> slack:@U01ROOT",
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
      db(),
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
    claimGithubLogin("Andy");
    claimSlackSelf("U0ME", "Andy C");
    github("erin");
    const me = mePerson()!;
    expect(me.name).toBe("Andy");
    expect(myIdentities().sort()).toEqual(["github:@andy", "slack:@U0ME"]);
    expect(personFor("github:@erin")).toBeNull();
    expect(
      edgesOf(EdgeKind.identityOf)
        .map((e) => e.by)
        .sort(),
    ).toEqual(["rule:gh-login", "rule:slack-self"]);
    claimGithubLogin("andy");
    expect(listPeople()).toHaveLength(1);
  });

  test("the owner's teams are the ones their accounts are member_of", () => {
    claimGithubLogin("andy");
    writeMembership(
      db(),
      "github:@andy",
      ["acme/payments", "acme/everyone"],
      "2026-12-01T00:00:00Z",
    );
    expect(myTeams().sort()).toEqual(["acme/everyone", "acme/payments"]);
    writeMembership(
      db(),
      "github:@andy",
      ["acme/payments"],
      "2026-12-02T00:00:00Z",
    );
    expect(myTeams()).toEqual(["acme/payments"]);
  });
});

describe("exact rules", () => {
  test("one email on a Slack and a GitHub account links them, with its evidence", () => {
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile("U07JANE", "Jane Doe", "Jane@Acme.com");
    expect(githubToProfile(5)).toEqual(["jdoe"]);
    seeGithubProfile("jdoe", "J. Doe", "jane@acme.com");
    expect(githubToProfile(5)).toEqual([]);
    expect(runRules()).toEqual({ linked: 1, proposed: 0 });
    const p = personFor("github:@jdoe");
    expect(p).not.toBeNull();
    expect(personFor("slack:@U07JANE")).toBe(p);
    expect(listPeople().map((x) => x.name)).toEqual(["Jane Doe"]);
    const ev = db()
      .query(
        "SELECT by, evidence FROM edges WHERE kind = 'identity_of' AND from_key = 'github:@jdoe'",
      )
      .get() as { by: string; evidence: string };
    expect(ev.by).toBe("rule:email");
    expect(JSON.parse(ev.evidence)).toEqual({ rule: "email" });
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
  });

  test("with no Slack email to match (the token cannot read emails), no GitHub profile is read", () => {
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile("U07JANE", "Jane Doe", null);
    expect(githubToProfile(5)).toEqual([]);
  });

  test("a Slack account with the owner's GitHub email joins person:me", () => {
    claimGithubLogin("andy");
    slack("U0ME", "Andy C", "200.1");
    seeSlackProfile("U0ME", "Andy C", "a@x.com");
    seeGithubProfile("andy", null, "a@x.com");
    expect(runRules().linked).toBe(1);
    expect(personFor("slack:@U0ME")).toBe(mePerson()!.id);
  });

  test("an email rule never joins two people already apart", () => {
    claimGithubLogin("andy");
    claimSlackSelf("U0ME", "Andy C");
    github("jdoe");
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile("U07JANE", "Jane Doe", "jane@acme.com");
    seeGithubProfile("jdoe", null, "jane@acme.com");
    runRules();
    // Jane's Slack now claims the owner's GitHub email: two people already.
    seeGithubProfile("andy", null, "jane@acme.com");
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
    expect(personFor("github:@andy")).toBe(mePerson()!.id);
    expect(personFor("slack:@U07JANE")).not.toBe(mePerson()!.id);
  });
});

describe("fuzzy rules propose, and only the owner decides", () => {
  function sameName() {
    github("janedoe");
    slack("U07JANE", "Jane Doe", "200.1");
  }

  test("the same name on two sources is one System task, asked once", () => {
    sameName();
    expect(runRules()).toEqual({ linked: 0, proposed: 1 });
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
    const tasks = store.listTasks().filter((t) => t.kind === Kind.system);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe(
      "Same person? Jane Doe on Slack, @janedoe on GitHub",
    );
    expect(personFor("github:@janedoe")).toBeNull();
    expect(edgesOf(EdgeKind.identityOf)).toEqual([]);
  });

  test("y links the pair as one person, by the owner", () => {
    sameName();
    runRules();
    const task = store.listTasks().find((t) => t.kind === Kind.system)!;
    expect(acceptProposals(task.id)).toBe(
      "linked github @janedoe and slack Jane Doe as Jane Doe",
    );
    expect(personFor("github:@janedoe")).toBe(personFor("slack:@U07JANE"));
    expect(edgesOf(EdgeKind.identityOf).map((e) => e.by)).toEqual([
      "owner",
      "owner",
    ]);
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
  });

  test("x keeps them apart for good", () => {
    sameName();
    runRules();
    const task = store.listTasks().find((t) => t.kind === Kind.system)!;
    expect(rejectProposals(task.id)).toBe("kept apart");
    expect(pairs(EdgeKind.notIdentityOf)).toEqual([
      "github:@janedoe -> slack:@U07JANE",
    ]);
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
    expect(personFor("github:@janedoe")).toBeNull();
  });

  test("short names say too little to pair", () => {
    github("bob");
    slack("U08BOB", "Bob", "300.1");
    expect(runRules()).toEqual({ linked: 0, proposed: 0 });
  });
});

describe("readers", () => {
  function linkedJane(): number {
    github("jdoe", { openedBy: "jdoe" });
    slack("U07JANE", "Jane Doe", "200.1");
    seeSlackProfile("U07JANE", "Jane Doe", "jane@acme.com");
    seeGithubProfile("jdoe", null, "jane@acme.com");
    runRules();
    return personFor("github:@jdoe")!;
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
      people: namesByIdentity(),
    });
    const hits = search(docs, "@jane");
    expect(hits.map((h) => h.why)).toEqual(["Jane Doe"]);
  });

  test("a coding brief names the people on the task's Subjects, never the owner", () => {
    claimGithubLogin("andy");
    const jane = linkedJane();
    const task = store.createTask({
      title: "Review CSV",
      summary: "",
      kind: Kind.coding,
      channel: "github",
      threadKey: "github:acme/ledger#7",
    });
    github("andy", {}, "github:acme/ledger#7");
    const block = peopleBlock(task.id)!;
    expect(block).toBe(
      `## People on this task\n- Jane Doe (p${jane}; github @jdoe, slack Jane Doe)`,
    );
    expect(codingBrief(config(), store.getTask(task.id)!)).toContain(block);
  });

  test("riker-tools person says accounts and what they opened", () => {
    linkedJane();
    expect(personText("jane")).toContain("opened github:acme/ledger#7");
    expect(personText("nobody-here")).toBe("no one goes by nobody-here");
  });
});
