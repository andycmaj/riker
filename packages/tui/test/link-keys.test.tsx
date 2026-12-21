// l and a digit open the links on the task or project under the keys: the
// numbering (1 to 9, then 0, then l,m), the links read for a task and for a
// project, which-key naming each by its title, and the open itself, pressed
// through the real keymap on the demo day.

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import type { Store } from "@riker/core/store";
import type { LinkRow } from "@riker/core/types";
import {
  LINK_COMMANDS,
  keyLabel,
  linkDigit,
  linkLabel,
  moreLabel,
  rowLinks,
} from "../src/link-keys";

let store: Store;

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

test("past ten, l,m counts the rest; a long title is cut", () => {
  expect(moreLabel(10)).toBeNull();
  expect(moreLabel(12)).toBe("+2 more: pick from all");
  expect(keyLabel("Doc 1")).toBe("Doc 1");
  expect(keyLabel("x".repeat(80))).toHaveLength(56);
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
  store = engine.store;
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

// Presses j until which-key's l names this project link first: the cursor
// is then on a project's row.
async function toProjectRow(
  setup: Awaited<ReturnType<typeof boot>>["setup"],
  settle: Awaited<ReturnType<typeof boot>>["settle"],
  frame: () => string,
  title: string,
) {
  for (let i = 0; i < 12; i++) {
    setup.mockInput.pressKey("j");
    await settle();
    setup.mockInput.pressKey("l");
    await settle(450);
    const shown = popup(frame()).join("\n");
    setup.mockInput.pressKey("escape");
    await settle();
    if (shown.includes(`1  ${title}`)) {
      return;
    }
  }
  throw new Error(`no project row with the link ${title}`);
}

function spyOpener() {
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
  return { opened, restore: () => spawn.mockRestore() };
}

test("o,o on a project's row with one linked doc opens it", async () => {
  const opener = spyOpener();
  try {
    const { setup, settle, frame } = await boot();
    linkEverything({ task: ["Design doc"], project: ["Project roadmap"] });
    await settle();
    await toProjectRow(setup, settle, frame, "Project roadmap");
    setup.mockInput.pressKey("o");
    setup.mockInput.pressKey("o");
    await settle();
    expect(opener.opened).toHaveLength(1);
    expect(opener.opened[0]).toMatch(/^https:\/\/example\.com\/p\d+\/0$/);
    expect(frame()).not.toContain("No link on this one");
  } finally {
    opener.restore();
  }
});

test("o,o on a project's row with several links offers them", async () => {
  const opener = spyOpener();
  try {
    const { setup, settle, frame } = await boot();
    linkEverything({ task: ["Design doc"], project: ["Roadmap", "Journal"] });
    await settle();
    await toProjectRow(setup, settle, frame, "Roadmap");
    setup.mockInput.pressKey("o");
    setup.mockInput.pressKey("o");
    await settle();
    const shown = frame();
    expect(shown).toContain("Roadmap");
    expect(shown).toContain("Journal");
    expect(shown).not.toContain("Design doc");
    expect(opener.opened).toEqual([]);
    setup.mockInput.pressEnter();
    await settle();
    expect(opener.opened).toHaveLength(1);
    expect(opener.opened[0]).toMatch(/^https:\/\/example\.com\/p\d+\/0$/);
  } finally {
    opener.restore();
  }
});
