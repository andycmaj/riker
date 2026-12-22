import { describe, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { docLinks, storyLinks, type LinkedSubject } from "../src/rows";
import { handleDone } from "../src/hooks";
import {
  journalFile,
  journalMarkdown,
  journalTick,
  JournalSave,
  saveJournalEdit,
  writeJournal,
} from "../src/journal";
import {
  sessionEnded,
  sessionStarted,
  workMerged,
  EndReason,
} from "../src/lifecycle";
import { editStory, parseStory, pin, storyMarkdown } from "../src/story";
import { type Store, taskRef } from "../src/store";
import { readFileSync } from "node:fs";
import { Kind, SessionKind } from "../src/types";
import { config, freshHome, testConfig } from "./support/helpers";
import { testSeams } from "./support/seams";

let store: Store;

let n = 0;

function setup() {
  store = freshHome({ journal: { enabled: true }, story: { enabled: true } });
  const project = store.createProject({
    name: `Reader ${++n}`,
    tmuxSession: `r${n}`,
  });
  const task = store.createTask({
    title: `Read the thing ${n}`,
    kind: Kind.coding,
    channel: "github",
    projectId: project.id,
  });
  return { project, task };
}

function start(taskId: number) {
  const id = `reader-sess-${++n}`;
  sessionStarted(store, {
    id,
    taskId,
    kind: SessionKind.tmux,
    cwd: "/w",
    startedBy: "owner",
  });
  return { taskId, sessionId: id };
}

describe("the story as markdown", () => {
  test("a heading per part, the owner's pins first, empty parts left out", () => {
    const { task } = setup();
    handleDone(
      store,
      start(task.id),
      { summary: "did it", digest: { next: ["n1", "n2"] } },
      undefined,
      config(),
    );
    pin(store, task.id, "owner goal");
    const md = storyMarkdown(store.currentStory(task.id));
    expect(md).toBe(
      "## Pinned by the owner\n\n- owner goal\n\n## Now\n\n- did it\n\n## Next steps\n\n- n1\n- n2",
    );
  });

  test("for $EDITOR every part's heading is there, empty or not", () => {
    expect(storyMarkdown(null, true).match(/^## /gm)).toHaveLength(7);
    expect(storyMarkdown(null)).toBe("");
  });

  test("read back: the same parts, with or without dashes, comments ignored", () => {
    const parsed = parseStory(
      "<!-- RIKER-1 story -->\n\n## Goals\n\n- ship it\nplain line\n\n## next steps:\n* one\n\n## Now\n",
    );
    expect(parsed).toEqual({
      fields: {
        pinned: "",
        goals: "ship it\nplain line",
        now: "",
        decisions: "",
        blocked: "",
        next: "one",
        questions: "",
      },
    });
  });

  test("a line under no part is refused, not dropped", () => {
    expect(parseStory("stray words\n## Goals\n- g")).toEqual({
      error: expect.stringContaining("stray words"),
    });
    expect(parseStory("## Goals\n- g\n## Ideas\n- i")).toEqual({
      error: expect.stringContaining("## Ideas"),
    });
  });

  test("a rewrite is a new version by the owner; the same parts make none", () => {
    const { task } = setup();
    handleDone(
      store,
      start(task.id),
      { summary: "half", digest: { next: ["finish"] } },
      undefined,
      config(),
    );
    const before = store.storiesFor(task.id).length;
    const same = editStory(
      store,
      task.id,
      storyMarkdown(store.currentStory(task.id), true),
    );
    expect(same).toEqual({ version: null });
    expect(store.storiesFor(task.id)).toHaveLength(before);

    const md = storyMarkdown(store.currentStory(task.id), true).replace(
      "- finish",
      "- finish\n- then test",
    );
    const edited = editStory(store, task.id, md);
    expect("version" in edited && edited.version?.by).toBe("owner");
    const cur = store.currentStory(task.id)!;
    expect(cur.next).toBe("finish\nthen test");
    expect(cur.now).toBe("half");
    expect(store.storiesFor(task.id)).toHaveLength(before + 1);
  });

  test("the desk's edit says what happened and ctrl+z names it", async () => {
    const { task } = setup();
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    const ref = taskRef(task.id);
    expect(engine.desk.storyDoc(task.id)).toBeNull();
    const saved = engine.desk.editStory(
      task.id,
      `${engine.desk.storyTemplate()}\n`.replace(
        "## Goals",
        "## Goals\n- a goal",
      ),
    );
    expect(saved).toEqual({
      ok: true,
      text: `${ref}: story saved as a new version (story_undo steps back)`,
    });
    expect(engine.desk.storyDoc(task.id)!.text).toBe("## Goals\n\n- a goal");
    expect(engine.desk.editStory(task.id, "## Goals\n- a goal")).toEqual({
      ok: true,
      text: `${ref}: story unchanged`,
    });
    expect(engine.desk.editStory(task.id, "oops").ok).toBe(false);
    expect((await engine.desk.run(engine.desk.undo())).text).toContain(
      "story edit",
    );
  });
});

describe("the journal as markdown", () => {
  test("its plain lines become headings and list items; markers go; owner text stays", async () => {
    const { project, task } = setup();
    await journalTick(store, testSeams(), config());
    const ref = start(task.id);
    handleDone(
      store,
      ref,
      {
        summary: "built it",
        digest: { did: ["the writer"], next: ["toggle"] },
      },
      undefined,
      config(),
    );
    sessionEnded(store, ref, EndReason.exited);
    workMerged(store, task.id, "merged by hand");
    await journalTick(store, testSeams(), config());

    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    const found = engine.desk.journal(project.id)!;
    const md = journalMarkdown(`${found.text}\nMy own note.\n`);
    const r = taskRef(task.id);
    expect(md).toStartWith(`# ${project.name}: journal\n`);
    expect(md).toContain("## Now");
    expect(md).toMatch(
      new RegExp(`^- \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}  ${r}  merged`, "m"),
    );
    expect(md).toMatch(
      new RegExp(
        `^### \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}  ${r}  ${task.title}  \\(agent\\)$`,
        "m",
      ),
    );
    expect(md).not.toContain("<!--");
    expect(md).toEndWith("My own note.");
    expect(md).toContain("\nOutcome: ready for review");
  });

  test("no journal yet: nothing to read", () => {
    const { project } = setup();
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    expect(engine.desk.journal(project.id)).toBeNull();
  });
});

describe("saving an edit of the journal", () => {
  const entry = (n: number) =>
    `2026-11-24 1${n}:00  RIKER-000${n}  made  (task ${n})`;

  function opened() {
    const { project } = setup();
    writeJournal(store, project, entry(1), "2026-11-24T10:00:00Z");
    const base = readFileSync(journalFile(store, project), "utf8");
    return { project, base };
  }

  test("as it was: written whole; the same text: nothing", () => {
    const { project, base } = opened();
    expect(saveJournalEdit(store, project, base, base)).toBe(
      JournalSave.unchanged,
    );
    expect(saveJournalEdit(store, project, base, `${base}\nMy note.\n`)).toBe(
      JournalSave.saved,
    );
    expect(readFileSync(journalFile(store, project), "utf8")).toBe(
      `${base}\nMy note.\n`,
    );
  });

  test("an entry written while it was open is kept beside the owner's note", () => {
    const { project, base } = opened();
    writeJournal(store, project, entry(2), "2026-11-24T11:00:00Z");
    const edited = base.replace(
      /journal\n/,
      "journal\n\nMy note under the title.\n",
    );
    expect(saveJournalEdit(store, project, base, edited)).toBe(
      JournalSave.merged,
    );
    const now = readFileSync(journalFile(store, project), "utf8");
    expect(now).toContain("My note under the title.");
    expect(now).toContain(entry(2));
    expect(now).toContain(entry(1));
  });

  test("both on the same lines: nothing written, the engine's entry stays", () => {
    const { project, base } = opened();
    writeJournal(store, project, entry(2), "2026-11-24T11:00:00Z");
    const engineWrote = readFileSync(journalFile(store, project), "utf8");
    expect(
      saveJournalEdit(
        store,
        project,
        base,
        base.replace("(task 1)", "(task 1, edited)"),
      ),
    ).toBe(JournalSave.conflict);
    expect(readFileSync(journalFile(store, project), "utf8")).toBe(engineWrote);
  });

  test("the desk says which", () => {
    const { project, base } = opened();
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    writeJournal(store, project, entry(2), "2026-11-24T11:00:00Z");
    expect(
      engine.desk.saveJournal(project.id, base, `${base}\nEnd note.\n`),
    ).toEqual({
      ok: true,
      text: `${project.name} journal: saved, with what Riker wrote while you edited`,
    });
    expect(
      engine.desk.saveJournal(project.id, base, base.replace("(task 1)", "(x)"))
        .ok,
    ).toBe(false);
  });
});

describe("what the reader lists to open", () => {
  test("PR, thread, the task's links, then the project's docs; one row per URL", () => {
    const links = docLinks({
      pr: { repo: "o/r", number: 7, url: "https://github.com/o/r/pull/7" },
      source: "https://github.com/o/r/issues/3",
      task: [
        { url: "https://x.test/spec", title: "Spec" },
        { url: "https://github.com/o/r/pull/7", title: "the PR again" },
      ],
      project: [
        { url: "file:///home/me/notes.md", title: null },
        { url: "https://x.test/spec", title: "Spec, from the project" },
      ],
    });
    expect(links).toEqual([
      { label: "PR o/r#7", url: "https://github.com/o/r/pull/7" },
      { label: "thread", url: "https://github.com/o/r/issues/3" },
      { label: "Spec", url: "https://x.test/spec" },
      { label: "/home/me/notes.md (project)", url: "file:///home/me/notes.md" },
    ]);
    expect(docLinks({})).toEqual([]);
  });
});

describe("what the story reader lists", () => {
  const subject = (
    key: string,
    type: string,
    url: string | null,
    kinds: string[],
    extra: { title?: string; note?: string } = {},
  ): LinkedSubject => ({
    subject: { key, type, url, title: extra.title ?? null },
    kinds,
    note: extra.note ?? null,
  });

  test("every Subject under the edge that ties it, then the project's docs", () => {
    const links = storyLinks({
      subjects: [
        subject(
          "url:https://x.test/spec",
          "doc",
          "https://x.test/spec",
          ["refs"],
          { note: "Spec" },
        ),
        subject("github:o/r#7", "pr", "https://github.com/o/r/pull/7", [
          "works_on",
          "refs",
        ]),
        subject("slack:C1:1.2", "thread", null, ["follows"]),
        subject(
          "github:o/r#9",
          "pr",
          "https://github.com/o/r/pull/9",
          ["reviews"],
          { title: "Fix it" },
        ),
      ],
      threads: [
        { key: "slack:C1:1.2", url: null, title: "badge printer quote" },
      ],
      source: "https://github.com/o/r/issues/3",
      project: [
        { url: "https://x.test/spec", title: "Spec, from the project" },
        { url: "file:///home/me/notes.md", title: null },
      ],
    });
    expect(links).toEqual([
      {
        label: "PR o/r#7",
        url: "https://github.com/o/r/pull/7",
        group: "Works on",
      },
      {
        label: "PR o/r#9 Fix it",
        url: "https://github.com/o/r/pull/9",
        group: "Reviews",
      },
      {
        label: "thread",
        url: "https://github.com/o/r/issues/3",
        group: "Came from",
      },
      { label: "badge printer quote", url: "slack:C1:1.2", group: "Follows" },
      { label: "Spec", url: "https://x.test/spec", group: "Links" },
      {
        label: "/home/me/notes.md",
        url: "file:///home/me/notes.md",
        group: "Project docs",
      },
    ]);
    expect(storyLinks({ subjects: [] })).toEqual([]);
  });
});
