// l and a digit open the links on the task or project under the keys: the
// numbering (1 to 9, then 0, then l,m), the links read for a task and for a
// project, the popup that names each by its title, and the open itself,
// pressed through the real keymap on the demo day.

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import * as store from "@riker/core/store";
import type { LinkRow } from "@riker/core/types";
import {
  LINK_COMMANDS,
  linkDigit,
  linkEntries,
  linkLabel,
  rowLinks,
} from "../src/link-keys";
import { linkPopupLines } from "../src/components/link-keys-popup";

const link = (n: number, title: string | null = `Doc ${n}`): LinkRow => ({
  subject_key: `url:https://example.com/${n}`,
  url: `https://example.com/${n}`,
  title,
  added_by: "you",
  created_at: "2026-12-10T12:00:00.000Z",
});

test("the digits run 1 to 9, then 0 for the tenth", () => {
  expect(LINK_COMMANDS.map((_, i) => linkDigit(i)).join("")).toBe("1234567890");
});

test("a link is named by its title, else its address without the scheme", () => {
  expect(linkLabel(link(1))).toBe("Doc 1");
  expect(linkLabel(link(2, null))).toBe("example.com/2");
  expect(linkLabel(link(3, "  "))).toBe("example.com/3");
});

test("past ten links the popup counts the rest for l,m", () => {
  const links = Array.from({ length: 12 }, (_, i) => link(i + 1));
  const { entries, more } = linkEntries(links);
  expect(entries).toHaveLength(10);
  expect(entries[9]).toEqual({ key: "0", label: "Doc 10" });
  expect(more).toBe(2);
  const lines = linkPopupLines(links);
  expect(lines.at(-1)).toEqual({ key: "m", desc: "+2 more: pick from all" });
});

test("with no links the popup says so rather than showing nothing", () => {
  expect(linkPopupLines([])).toEqual([
    { key: "", desc: "no links", muted: true },
  ]);
  expect(linkPopupLines([link(1)])).toEqual([{ key: "1", desc: "Doc 1" }]);
});

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-link-keys-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => {
    setup.renderer.destroy();
    engine.stop();
  };
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  return { setup, settle, frame: () => setup.captureCharFrame() };
}

// Every row's links as one set, so whichever row the cursor starts on has
// them: a task's titled for tasks, a project's for projects.
function linkEverything(titles: { task: string[]; project: string[] }) {
  const tasks = [store.homeTask(), ...store.listTasks()];
  for (const t of tasks) {
    for (const link of store.linksForTask(t.id)) {
      store.removeEdge(t.id, EdgeKind.refs, link.url);
    }
    titles.task.forEach((title, i) =>
      store.addEdge(
        t.id,
        EdgeKind.refs,
        `https://example.com/t${t.id}/${i}`,
        "you",
        title,
      ),
    );
  }
  for (const p of store.listProjects()) {
    for (const link of store.linksForProject(p.id)) {
      store.removeProjectEdge(p.id, link.url);
    }
    titles.project.forEach((title, i) =>
      store.addProjectEdge(
        p.id,
        `https://example.com/p${p.id}/${i}`,
        "you",
        title,
      ),
    );
  }
}

test("a task's and a project's links are read from their own edges", async () => {
  await boot();
  linkEverything({ task: ["Spec", "Runbook"], project: ["Roadmap"] });
  const reads = {
    taskLinks: store.linksForTask,
    projectLinks: store.linksForProject,
  };
  const task = store.listTasks()[0];
  const project = store.listProjects()[0];
  expect(project).toBeDefined();
  const asTask = { type: "task", task } as Parameters<typeof rowLinks>[0];
  const asProject = { type: "project", project } as Parameters<
    typeof rowLinks
  >[0];
  expect(rowLinks(asTask, reads).map(linkLabel)).toEqual(["Spec", "Runbook"]);
  expect(rowLinks(asProject, reads).map(linkLabel)).toEqual(["Roadmap"]);
  expect(rowLinks(null, reads)).toEqual([]);
});

// The popup's title row carries the pending key, " l ".
const popup = (frame: string) => {
  const lines = frame.split("\n");
  const top = lines.findIndex((l) => l.includes("─ l ─"));
  return top < 0 ? [] : lines.slice(top, top + 6);
};

test("l names each link on the row by its title, beside its digit", async () => {
  const { setup, settle, frame } = await boot();
  linkEverything({
    task: ["Design doc", "Incident thread"],
    project: ["Project roadmap"],
  });
  await settle();
  expect(frame()).toContain("l links");
  setup.mockInput.pressKey("l");
  // Past the default whichKeyMs (300), inside sequenceMs (1000).
  await settle(450);
  // The cursor starts on Home, a task.
  const shown = popup(frame()).join("\n");
  expect(shown).toContain("1  Design doc");
  expect(shown).toContain("2  Incident thread");
  // which-key's own popup does not list them too.
  expect(shown).not.toContain("open link");
  setup.mockInput.pressKey("escape");
  await settle();
});

test("on a project's row, l lists the project's links", async () => {
  const { setup, settle, frame } = await boot();
  linkEverything({ task: ["Design doc"], project: ["Project roadmap"] });
  await settle();
  let shown = "";
  for (let i = 0; i < 12 && !shown.includes("1  Project roadmap"); i++) {
    setup.mockInput.pressKey("j");
    await settle();
    setup.mockInput.pressKey("l");
    await settle(450);
    shown = popup(frame()).join("\n");
    setup.mockInput.pressKey("escape");
    await settle();
  }
  expect(shown).toContain("1  Project roadmap");
  expect(shown).not.toContain("Design doc");
});

test("l on a row with no links says so", async () => {
  const { setup, settle, frame } = await boot();
  linkEverything({ task: [], project: [] });
  await settle();
  expect(frame()).not.toContain("l links");
  setup.mockInput.pressKey("l");
  await settle(450);
  expect(popup(frame()).join("\n")).toContain("no links");
  setup.mockInput.pressKey("escape");
  await settle();
});

test("l and a digit open that link through the opener", async () => {
  const opened: string[] = [];
  const realSpawn = Bun.spawn;
  const openers = new Set(["open", "xdg-open", "wslview"]);
  const spawn = spyOn(Bun, "spawn").mockImplementation(((
    cmd: string[],
    opts?: object,
  ) => {
    if (Array.isArray(cmd) && openers.has(cmd[0] ?? "")) {
      opened.push(cmd.at(-1) ?? "");
      return { unref() {} };
    }
    return realSpawn(cmd, opts);
  }) as unknown as typeof Bun.spawn);
  try {
    const { setup, settle } = await boot();
    linkEverything({ task: ["One", "Two"], project: ["Only"] });
    await settle();
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("1");
    await settle();
    const homeLink = (n: number) =>
      `https://example.com/t${store.homeTask().id}/${n}`;
    expect(opened).toEqual([homeLink(0)]);
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("2");
    await settle();
    expect(opened).toEqual([homeLink(0), homeLink(1)]);
    // There is no third: nothing opens.
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("3");
    await settle();
    expect(opened).toHaveLength(2);
  } finally {
    spawn.mockRestore();
  }
});
