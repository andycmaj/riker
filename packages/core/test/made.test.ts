import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookSettings } from "../src/agents";
import { EdgeKind } from "../src/edges";
import { handleHook, linkMadeArtifact } from "../src/hooks";
import {
  isDocument,
  isMadeTool,
  madeLink,
  madePrs,
  PR_CREATE_IF,
} from "../src/made";
import { paths } from "../src/paths";
import type { Store } from "../src/store";
import { Kind } from "../src/types";
import { freshHome } from "./support/helpers";

let store: Store;

// Every fixture sits in the OS temp folder, which counts as scratch: the
// tests name no temp roots, so only what they set up decides.
const NO_TEMP = { tempRoots: [] };

function dir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "riker-made-")));
}

function repo(): string {
  const root = dir();
  mkdirSync(join(root, ".git"));
  return root;
}

const write = (file_path: string, created = true) => ({
  tool_name: "Write",
  tool_input: { file_path, content: "# Hi" },
  tool_response: { type: created ? "create" : "update", filePath: file_path },
});

const edit = (file_path: string) => ({
  tool_name: "Edit",
  tool_input: { file_path, old_string: "a", new_string: "b" },
  tool_response: { filePath: file_path },
});

describe("documents an agent makes", () => {
  beforeEach(() => {
    store = freshHome();
  });

  const task = () =>
    store.createTask({ title: "Write up", kind: Kind.coding, channel: "owner" })
      .id;
  const linked = (id: number) =>
    store.linksForTask(id).map((l) => [l.title, l.url]);

  test("a document written outside a checkout is linked to the task", () => {
    const id = task();
    const report = join(dir(), "overtime-september.md");
    writeFileSync(report, "# Overtime");
    expect(linkMadeArtifact(store, id, write(report), NO_TEMP)).toBe(true);
    expect(linked(id)).toEqual([["overtime-september.md", report]]);
  });

  test("a new write-up in a checkout is linked; a source edit is not", () => {
    const id = task();
    const root = repo();
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "src"));
    const design = join(root, "docs", "connectors.md");
    expect(linkMadeArtifact(store, id, write(design), NO_TEMP)).toBe(true);

    for (const call of [
      write(join(root, "src", "app.ts")),
      edit(join(root, "src", "app.ts")),
      edit(join(root, "AGENTS.md")),
      write(join(root, "README.md")),
      write(join(root, "docs", "old.md"), false),
      write(join(root, "src", "page.html")),
      write(join(root, "test", "fixture.md")),
    ]) {
      expect(linkMadeArtifact(store, id, call, NO_TEMP)).toBe(false);
    }
    expect(linked(id)).toEqual([["connectors.md", design]]);
  });

  test("writing the same document again links it once", () => {
    const id = task();
    const report = join(dir(), "brief.md");
    writeFileSync(report, "# Brief");
    linkMadeArtifact(store, id, write(report), NO_TEMP);
    linkMadeArtifact(store, id, write(report, false), NO_TEMP);
    linkMadeArtifact(store, id, edit(report), NO_TEMP);
    expect(linked(id)).toEqual([["brief.md", report]]);
  });

  test("scratch, temp, dependencies and Claude's state are noise", () => {
    expect(isDocument("/tmp/notes.md", true)).toBe(false);
    const root = dir();
    for (const p of [
      join(root, "scratchpad", "plan.md"),
      join(root, "node_modules", "x", "README.md"),
      join(root, "notes.ts"),
    ]) {
      expect(isDocument(p, true, [])).toBe(false);
    }
  });

  test("Riker's home: a task's work folder and drafts, not its state", () => {
    const home = paths.home();
    expect(isDocument(join(home, "work", "7", "report.md"), true)).toBe(true);
    expect(isDocument(join(home, "drafts", "docs", "plan.md"), true)).toBe(
      true,
    );
    expect(
      isDocument(join(home, "work", "7", "launch", "brief.md"), true),
    ).toBe(false);
    expect(isDocument(join(home, "docs", "PERSONA.md"), true)).toBe(false);
  });

  test("the hook links a file through handleHook", () => {
    const id = task();
    const out = join(paths.home(), "work", String(id));
    mkdirSync(out, { recursive: true });
    const csv = join(out, "figures.csv");
    writeFileSync(csv, "a,b");
    handleHook(store, "made", write(csv), { taskId: id, sessionId: "s1" });
    handleHook(store, "made", write(csv, false), {
      taskId: id,
      sessionId: "s1",
    });
    expect(linked(id)).toEqual([["figures.csv", realpathSync(csv)]]);
  });

  test("a headless turn links connectors only", () => {
    const id = task();
    const report = join(dir(), "r.md");
    expect(
      linkMadeArtifact(store, id, write(report), { files: false, ...NO_TEMP }),
    ).toBe(false);
  });
});

describe("connector documents", () => {
  test("the hook fires on file writes and the tools that make things", () => {
    for (const t of [
      "Write",
      "Edit",
      "Artifact",
      "mcp__claude-artifacts__publish_files",
      "mcp__claude_ai_Notion__notion-create-pages",
      "mcp__claude_ai_Slack__slack_send_message_draft",
    ]) {
      expect(isMadeTool(t)).toBe(true);
    }
    for (const t of [
      "Read",
      "Bash",
      "mcp__claude-artifacts__read_artifact",
      "mcp__claude_ai_Notion__notion-create-comment",
      "mcp__claude_ai_Slack__slack_send_message",
    ]) {
      expect(isMadeTool(t)).toBe(false);
    }
    const post = (hookSettings().hooks as Record<string, { matcher: string }[]>)
      .PostToolUse[0].matcher;
    expect(new RegExp(post).test("Write")).toBe(true);
  });

  test("the artifacts server's publish, a Notion page and a Slack draft", () => {
    expect(
      madeLink({
        tool_name: "mcp__claude-artifacts__publish_files",
        tool_input: {
          title: "Release notes",
          files: [{ as: "index.html", path: "/x/notes.html" }],
        },
        tool_response: '{"url":"https://claude.ai/code/artifact/ab-12"}',
      }),
    ).toEqual({
      url: "https://claude.ai/code/artifact/ab-12",
      title: "Release notes",
    });
    expect(
      madeLink({
        tool_name: "mcp__claude_ai_Notion__notion-create-pages",
        tool_input: { pages: [{ properties: { title: "Q3 plan" } }] },
        tool_response:
          '{"pages":[{"url":"https://www.notion.so/Q3-plan-1f2e3d4c5b6a79881f2e3d4c5b6a7988"}]}',
      }),
    ).toEqual({
      url: "https://www.notion.so/Q3-plan-1f2e3d4c5b6a79881f2e3d4c5b6a7988",
      title: "Q3 plan",
    });
    expect(
      madeLink({
        tool_name: "mcp__claude_ai_Slack__slack_send_message_draft",
        tool_input: { channel_id: "C1", message: "hi" },
        tool_response: "Draft saved: https://acme.slack.com/archives/C1/p1700",
      }),
    ).toEqual({
      url: "https://acme.slack.com/archives/C1/p1700",
      title: "Slack draft",
    });
    // No URL in the result: nothing to link.
    expect(
      madeLink({
        tool_name: "mcp__claude_ai_Slack__slack_send_message_draft",
        tool_input: {},
        tool_response: "ok",
      }),
    ).toBeNull();
  });
});

describe("a PR an agent opens", () => {
  beforeEach(() => {
    store = freshHome();
  });

  const PR = "https://github.com/acme/web/pull/7";
  const bash = (command: string, tool_response: unknown) => ({
    tool_name: "Bash",
    tool_input: { command },
    tool_response,
  });
  const created = bash(
    "cd web && gh pr create --draft --title 'Fix' --body-file -",
    { stdout: `Creating draft pull request\n${PR}\n`, stderr: "" },
  );

  test("gh pr create's output names it, new or already open", () => {
    expect(madePrs(created)).toEqual([PR]);
    expect(
      madePrs(
        bash("gh pr create --fill", {
          stdout: "",
          stderr: `a pull request for branch "fix" into branch "main" already exists:\n${PR}`,
        }),
      ),
    ).toEqual([PR]);
    // A headless turn's result is the output as one string.
    expect(madePrs(bash("gh pr create --fill", `${PR}\n`))).toEqual([PR]);
  });

  test("other commands, and URLs inside other lines, name none", () => {
    expect(madePrs(bash("gh pr list", { stdout: `${PR}\n` }))).toEqual([]);
    expect(
      madePrs(bash("gh pr create --fill", { stdout: `see ${PR} first` })),
    ).toEqual([]);
    expect(madePrs({ ...created, tool_name: "Write" })).toEqual([]);
  });

  test("the hook links it as the task's work", () => {
    const id = store.createTask({
      title: "Fix",
      kind: Kind.coding,
      channel: "owner",
    }).id;
    handleHook(store, "made", created, { taskId: id, sessionId: "s1" });
    expect(store.openTaskWith("github:acme/web#7")?.id).toBe(id);
    expect(store.getTask(id)?.url).toBe(PR);
    expect(store.linksForTask(id)).toEqual([]);
  });

  test("one another open task holds stays with it", () => {
    const task = () =>
      store.createTask({ title: "Fix", kind: Kind.coding, channel: "owner" })
        .id;
    const holder = task();
    store.addEdge(holder, EdgeKind.worksOn, PR, "agent");
    expect(linkMadeArtifact(store, task(), created)).toBe(false);
    expect(store.openTaskWith("github:acme/web#7")?.id).toBe(holder);
  });

  test("the hook fires on gh pr create only, through Claude Code's if", () => {
    const post = (
      hookSettings().hooks as Record<
        string,
        { matcher: string; hooks: { if?: string }[] }[]
      >
    ).PostToolUse;
    const bashHook = post.find((g) => g.matcher === "Bash");
    expect(bashHook?.hooks[0]?.if).toBe(PR_CREATE_IF);
    expect(new RegExp(post[0]!.matcher).test("Bash")).toBe(false);
  });
});
