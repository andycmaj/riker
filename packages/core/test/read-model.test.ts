import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb, TABLES, Table, untracked } from "../src/db";
import {
  readModel,
  readTables,
  type ReadModel,
  type ReadName,
} from "../src/read-model";
import { EdgeKind } from "../src/edges";
import { planFile } from "../src/plan";
import { acceptProposal, addProposal } from "../src/sync";
import { setMyOpenPrs } from "../src/my-prs";
import { makeStore, type Store, type NewTask } from "../src/store";
import {
  Kind,
  NoteLabel,
  ProposalSource,
  SessionKind,
  SpendRole,
  TurnRole,
  Verdict,
  type TaskRow,
} from "../src/types";
import { DEFAULT_CONFIG } from "../src/config";
import { localDay } from "../src/rail";
import { freshHome } from "./support/helpers";
import { frozenClock } from "./support/clock";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
});

function task(title: string, extra: Partial<NewTask> = {}): TaskRow {
  return store.createTask({
    title,
    kind: Kind.general,
    channel: "owner",
    ...extra,
  });
}

function changedTables(before: Record<Table, number>): Table[] {
  const after = store.tableVersions();
  return TABLES.filter((t) => after[t] !== before[t]);
}

describe("table versions", () => {
  test("every table in the schema is tracked", () => {
    const rows = store.db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'table_versions'",
      )
      .all() as { name: string }[];
    expect(
      rows
        .map((r) => r.name)
        .filter((name) => !untracked(name))
        .sort(),
    ).toEqual([...TABLES].sort());
  });

  test("a write bumps only the table it touched", () => {
    const t = task("one");
    let before = store.tableVersions();
    store.addNote("you", NoteLabel.note, "hi");
    expect(changedTables(before)).toEqual([Table.notes]);

    before = store.tableVersions();
    store.updateTask(t.id, { title: "renamed" });
    expect(changedTables(before)).toEqual([Table.tasks]);

    before = store.tableVersions();
    store.addEdge(t.id, EdgeKind.refs, "https://example.com", "you", null);
    store.removeEdge(t.id, EdgeKind.refs, "https://example.com");
    // A link is an edge to its Subject.
    expect(changedTables(before).sort()).toEqual(
      [Table.subjects, Table.edges].sort(),
    );
  });

  test("a write from another connection shows in this one's versions", () => {
    const file = join(mkdtempSync(join(tmpdir(), "riker-tv-")), "riker.db");
    const mine = openDb(file);
    const theirs = openDb(file);
    store = makeStore(mine);
    const before = store.tableVersions();
    theirs
      .query(
        "INSERT INTO hub (topic, title, body, author, created_at) VALUES ('t', 't', 'b', 'agent', 'now')",
      )
      .run();
    expect(changedTables(before)).toEqual([Table.knowledge]);
    mine.close();
    theirs.close();
  });
});

describe("read model", () => {
  test("a read tracks its tables before it queries", () => {
    const tracked: Table[][] = [];
    const reads = readModel(store, (tables) => tracked.push([...tables]), {
      isLive: () => false,
    });
    const t = task("one");
    reads.turns(t.id);
    reads.task(t.id);
    expect(tracked).toEqual([[Table.turns], [Table.tasks]]);
  });

  // Each read's declared tables must cover every table its SQL reads, or a
  // write there would leave the view stale.
  test("every read declares the tables its queries touch", () => {
    const project = store.createProject({ name: "p", tmuxSession: "p" });
    const plain = task("plain", {
      projectId: project.id,
      threadKey: "slack:C1:1",
    });
    const withPr = task("pr", {
      projectId: project.id,
      threadKey: "github:o/r#7",
      url: "https://github.com/o/r/pull/7",
    });
    const bare = task("bare");
    store.addEdge(plain.id, EdgeKind.follows, "github:o/r#8", "riker");
    mkdirSync(dirname(planFile(store, project)), { recursive: true });
    writeFileSync(
      planFile(store, project),
      `# p\n## Now\n- [ ] one [work](task:${plain.id})\n- [ ] two [pr](https://github.com/o/r/pull/7)\n- [ ] three [x](https://example.com/x)\n`,
    );
    const message = store.insertMessage({
      channel: "github",
      externalId: "m1",
      threadKey: "github:o/r#7",
      author: "a",
      authorName: "A",
      title: "t",
      body: "b",
      receivedAt: NOW.toISOString(),
      meta: { channel: "github", type: "PullRequest" },
    })!;
    store.fileMessage(message.id, Verdict.task, "test", withPr.id);
    store.addTurn({ taskId: plain.id, role: TurnRole.agent, body: "hi" });
    store.createSession({
      id: "s1",
      taskId: plain.id,
      kind: SessionKind.tmux,
      cwd: "/",
      startedBy: "riker",
    });
    store.addEdge(plain.id, EdgeKind.refs, "https://example.com", "you", null);
    store.addProjectEdge(project.id, "https://example.com/doc", "you", null);
    store.addProposal({
      taskId: plain.id,
      doc: "PERSONA.md",
      source: ProposalSource.evolve,
      base: "",
      proposed: "x",
    });
    store.addIdea("idea", "body", plain.id);
    store.addNote("you", NoteLabel.note, "hi");
    store.addKnowledge("t", "t", "b", "you");
    setMyOpenPrs(
      store,
      [7, 9].map((n) => ({
        key: `github:o/r#${n}`,
        repo: "o/r",
        number: n,
        url: `https://github.com/o/r/pull/${n}`,
        title: `PR ${n}`,
        createdAt: NOW.toISOString(),
        branch: null,
      })),
      NOW.toISOString(),
    );
    store.addWin(localDay(NOW), plain.id);
    store.addSpend({
      day: localDay(NOW),
      taskId: plain.id,
      role: SpendRole.general,
      model: "sonnet",
      costUsd: 0.1,
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });

    acceptProposal(
      store,
      addProposal(store, {
        projectId: project.id,
        settings: {
          target: "fake",
          taskStates: {},
          projectStates: {},
          targetSettings: {},
        },
        itemUrl: "https://tracker.example/i/1",
        by: "you",
      }),
    );

    const queried: string[] = [];
    const d = store.db;
    const query = d.query.bind(d);
    d.query = ((sql: string) => {
      queried.push(sql);
      return query(sql);
    }) as typeof d.query;
    const reads = readModel(store, () => {}, { isLive: () => false });
    const pending = reads.tasksWithPendingAction();
    const calls: Record<ReadName, (r: ReadModel) => unknown> = {
      home: (r) => r.home(),
      manager: (r) => r.manager(project.id),
      task: (r) => r.task(plain.id),
      tasksForProject: (r) => r.tasksForProject(project.id),
      tasksWithPendingAction: (r) => r.tasksWithPendingAction(),
      turns: (r) => r.turns(plain.id),
      pendingAction: (r) => r.pendingAction(plain.id),
      latestActionTurns: (r) => r.latestActionTurns(),
      nextSteps: (r) => r.nextSteps(),
      messages: (r) => r.messages(withPr.id),
      message: (r) => r.message(message.id),
      taskLinks: (r) => r.taskLinks(plain.id),
      taskSubjects: (r) => r.taskSubjects(withPr.id),
      related: (r) => r.related("github:o/r#7"),
      timers: (r) => r.timers(plain.id),
      notesLeft: (r) => r.notesLeft(plain.id),
      taskNotes: (r) => r.taskNotes(plain.id),
      followedThreads: (r) => r.followedThreads(plain.id),
      pendingTimers: (r) => r.pendingTimers(),
      timerList: (r) => r.timerList(),
      story: (r) => r.story(plain.id),
      latestSession: (r) => r.latestSession(plain.id),
      isLive: (r) => r.isLive(plain),
      prStatus: (r) => r.prStatus("github:o/r#7"),
      taskPr: (r) => [r.taskPr(plain), r.taskPr(withPr), r.taskPr(bare)],
      reviewNode: (r) => r.reviewNode("github:o/r#7/review/1"),
      reviewSend: (r) => r.reviewSend("github:o/r#7/review/1"),
      sendable: (r) => r.sendable(message.id),
      taskPrStatus: (r) => [r.taskPrStatus(plain), r.taskPrStatus(bare)],
      workPrs: (r) => [r.workPrs(plain), r.workPrs(withPr)],
      briefEditable: (r) => r.briefEditable(plain.id),
      startedTasks: (r) => r.startedTasks(),
      proposals: (r) => r.proposals(plain.id),
      project: (r) => r.project(project.id),
      projects: (r) => r.projects(),
      projectsById: (r) => r.projectsById(),
      projectLinks: (r) => r.projectLinks(project.id),
      projectSummary: (r) => r.projectSummary(project),
      plan: (r) => r.plan(project.id),
      syncStatus: (r) => r.syncStatus(project.id),
      knowledge: (r) => r.knowledge(),
      notes: (r) => r.notes(),
      searchSources: (r) => r.searchSources([plain.id, withPr.id]),
      closedTasks: (r) => r.closedTasks(),
      openTasks: (r) => r.openTasks(),
      rail: (r) => r.rail(NOW, pending),
      board: (r) => r.board(pending),
      prLens: (r) => r.prLens(),
      blockers: (r) => r.blockers(plain.id),
      wins: (r) => r.wins("2026-11-15"),
      inbox: (r) => r.inbox(),
      documents: (r) => r.documents(),
      inboxCount: (r) => r.inboxCount(),
      inboxRuns: (r) => r.inboxRuns(message.id),
      spendOn: (r) => r.spendOn("2026-11-15"),
      taskSpend: (r) => r.taskSpend(plain.id),
      spendReport: (r) => r.spendReport(DEFAULT_CONFIG, NOW),
      winsDay: (r) => [
        r.winsDay(localDay(NOW), NOW),
        r.winsDay("2026-11-15", NOW),
      ],
      winDetail: (r) => [
        r.winDetail(plain.id, localDay(NOW)),
        r.winDetail(withPr.id, localDay(NOW)),
      ],
    };
    const known = new Set<string>(TABLES);
    for (const [name, call] of Object.entries(calls) as [
      ReadName,
      (r: ReadModel) => unknown,
    ][]) {
      queried.length = 0;
      call(reads);
      const touched = new Set(
        queried.flatMap((sql) =>
          [...sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+(\w+)/gi)]
            .map((m) => m[1]!)
            .filter((t) => known.has(t)),
        ),
      );
      // Reads that create a missing row (home) write; the write is not a read.
      // The fake desk's isLive asks nothing of the database.
      if (name !== "isLive") {
        expect({ read: name, queried: queried.length > 0 }).toEqual({
          read: name,
          queried: true,
        });
      }
      const writes = queried.some((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q));
      if (name !== "home") {
        expect({ read: name, writes }).toEqual({ read: name, writes: false });
      }
      for (const table of touched) {
        expect({
          read: name,
          table,
          declared: readTables(store, name).includes(table as Table),
        }).toEqual({
          read: name,
          table,
          declared: true,
        });
      }
    }
    d.query = query;
  });
});

describe("last heard", () => {
  const say = (id: number, n: number, minutes: number, fromMe = false) =>
    store.fileMessage(
      store.insertMessage({
        channel: "github",
        externalId: `heard-${id}-${n}`,
        threadKey: `github:o/r#${id}`,
        author: fromMe ? "me" : "pat",
        authorName: fromMe ? "Me" : "Pat",
        title: "t",
        body: "b",
        receivedAt: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
        fromMe,
      })!.id,
      Verdict.task,
      "test",
      id,
    );

  test("is each task's newest message the owner did not write", () => {
    const asked = task("asked");
    const mine = task("only mine");
    const quiet = task("quiet");
    const other = task("not asked about");
    say(asked.id, 1, 1);
    say(asked.id, 2, 3);
    say(asked.id, 3, 5, true);
    say(mine.id, 1, 2, true);
    say(other.id, 1, 9);
    expect(store.lastHeardByTask([asked.id, mine.id, quiet.id])).toEqual(
      new Map([[asked.id, new Date(NOW.getTime() + 3 * 60_000).toISOString()]]),
    );
    expect(store.lastHeardByTask([]).size).toBe(0);
  });
});
