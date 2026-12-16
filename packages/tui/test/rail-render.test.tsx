import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorBoundary } from "solid-js";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { SOURCE_MARK } from "@riker/core/rail";
import { reviewNodes } from "@riker/core/reviews";
import { SEEN_AFTER_MS } from "../src/context/riker";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// The rail reuses its rows by position. A write that adds a section above a
// row turns that slot from a task row into a heading, and the row must go
// without reading the item it no longer has ("Stale read from <Match>").
test("the rail survives a write that turns a task row into a heading", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-render-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const errors: unknown[] = [];
  const setup = await testRender(
    () => (
      <ErrorBoundary
        fallback={(err: unknown) => {
          errors.push(err);
          return <text>crashed</text>;
        }}
      >
        <App engine={engine} />
      </ErrorBoundary>
    ),
    { width: 140, height: 45 },
  );
  destroy = () => setup.renderer.destroy();
  await setup.renderOnce();

  // Each write redraws once its burst is over (riker.tsx coalesces bumps).
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  store.updateTask(6, { status: "later" });
  await settle();
  store.createTask({ title: "new", kind: "general", channel: "github" });
  await settle();

  expect(errors.map(String)).toEqual([]);
});

// One header over the rail: the filter pills. A second row repeating the
// pills' counts said the same thing twice. The inbox badge (✉ and its count)
// is not work on the rail, so it sits at the foot's right end, beside the
// connections.
test("the rail's only header is the filter pills; the inbox badge is at its foot", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-render-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 51,
  });
  destroy = () => setup.renderer.destroy();
  await setup.renderOnce();
  await Bun.sleep(40);
  await setup.renderOnce();

  const lines = setup.captureCharFrame().split("\n");
  const rail = lines.map((l) => l.slice(0, 46));
  const pills = rail.findIndex((l) => /◆ \d/.test(l));
  expect(pills).toBeGreaterThanOrEqual(0);
  expect(rail[pills]).not.toContain("✉");
  expect(rail.filter((l) => /◆ \d/.test(l))).toHaveLength(1);
  const foot = rail.findIndex((l) => /○ github/.test(l));
  expect(foot).toBeGreaterThan(pills);
  expect(rail[foot].trimEnd()).toMatch(/○ slack\s+✉ \d+$/);
  expect(rail[foot].trimEnd().length).toBeGreaterThan(40);
  const above = rail.slice(0, pills).join("");
  expect(above).not.toMatch(/\d+ open/);
  expect(above).not.toContain("Work");
});

// The owner names tasks by their ref, so every task row's sub line leads
// with it, then its age and where it came from; the lane is the row's bar
// and mark, never a word there. The title line has the room to itself.
test("a task row's sub line is its ref, age and source; no lane word", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-render-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 90,
  });
  destroy = () => setup.renderer.destroy();
  await setup.renderOnce();
  await Bun.sleep(40);
  await setup.renderOnce();

  const rail = setup
    .captureCharFrame()
    .split("\n")
    .map((l) => l.slice(0, 46));
  const row = (title: string) => rail.find((l) => l.includes(title)) ?? "";
  const sub = (title: string) =>
    rail[rail.findIndex((l) => l.includes(title)) + 1];

  // The ref leads the sub line, whole, nested or not; no title line has it.
  expect(sub("Rotate staging certs")).toMatch(/\sRIKER-0008 \S+ \S+\s*$/);
  // A row with a detail line has it under the title, the ref line below.
  expect(sub("Badge printer quote")).toContain("slipped");
  expect(
    rail[rail.findIndex((l) => l.includes("Badge printer quote")) + 2],
  ).toMatch(/\sRIKER-0007 /);
  expect(sub("CSV import fails")).toMatch(/\sRIKER-0006 \S+ github\s*$/);
  expect(row("Rotate staging certs")).not.toContain("RIKER-");
  expect(row("CSV import fails")).not.toContain("RIKER-");
  expect(rail.join("\n")).not.toMatch(/R[A-Z-]*\d*…/);
  // A PR's child row and a project row carry no ref.
  expect(row("ledger#219")).not.toContain("RIKER-");
  expect(row("ledger fixes")).not.toContain("RIKER-");

  // Every PR is a row of its own, one line, one step in from its task's,
  // one PR or several, marked GitHub, so the task's row wears no PR chip.
  // The mark is the Nerd Font one where this machine has the font.
  const gh = rail.join("").includes(SOURCE_MARK.github.nerdMark)
    ? SOURCE_MARK.github.nerdMark
    : SOURCE_MARK.github.mark;
  const col = (text: string) => row(text).indexOf(text);
  expect(col(`${gh} ledger#219`)).toBe(col("↑ CSV import") + 2);
  expect(col(`${gh} schemas#57`)).toBe(col("↑ CSV import") + 2);
  expect(row("ledger#215")).toContain(gh);
  expect(sub("Bump pydantic")).not.toContain("#215");
  expect(row("ledger#215")).toContain("ledger#215 (merged)");
  // Nested rows sit right under their task's, no blank line between.
  expect(sub("ledger#219")).toContain("schemas#57");

  // A row with a PR child, and one without: no lane word either way.
  expect(sub("CSV import fails on a")).not.toContain("ready to send");
  expect(sub("Rotate staging certs")).not.toContain("waiting on them");
});

async function demoRail() {
  home = mkdtempSync(join(tmpdir(), "riker-rail-render-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 90,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  await setup.renderOnce();
  await settle();
  const rail = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(0, 46));
  const press = async (key: string) => {
    pressKeys(setup.mockInput, key);
    await settle();
  };
  return { rail, press, settle, setup: () => setup };
}

// A lit pill is a mark and a count; the line under the pills says in words
// what the rail is showing, and how to show everything again.
test("a filter names what it shows, under the pills, until f,0 clears it", async () => {
  const { rail, press } = await demoRail();
  expect(rail().join("\n")).not.toContain("0 all");
  await press("f,1");
  const lines = rail();
  const pills = lines.findIndex((l) => /◆ \d/.test(l));
  const named = lines.findIndex((l) => l.includes("0 all"));
  expect(named).toBeGreaterThan(pills);
  expect(lines[named]).toContain("agent waiting on you");
  expect(lines[named]).not.toContain("f next");
  await press("f,0");
  expect(rail().join("\n")).not.toContain("0 all");
});

// A Slack thread a task follows nests under it, marked Slack, and says
// when a reply waits on you.
test("a followed Slack thread is a nested row with its source mark", async () => {
  const { rail, settle } = await demoRail();
  store.addEdge(
    8,
    "follows",
    "https://acme.slack.com/archives/C9/p1700000000000100",
    "owner",
  );
  store.insertMessage({
    channel: "slack",
    externalId: "slack:C9:1700000000.000100",
    threadKey: "slack:C9:1700000000.000100",
    author: "UBOB",
    authorName: "bob",
    title: "#infra",
    body: "certs expire friday",
    receivedAt: NOW.toISOString(),
  });
  await settle();
  const lines = rail();
  const at = lines.findIndex((l) => l.includes("certs expire friday"));
  expect(at).toBeGreaterThan(-1);
  const mark = lines.join("").includes(SOURCE_MARK.slack.nerdMark)
    ? SOURCE_MARK.slack.nerdMark
    : SOURCE_MARK.slack.mark;
  expect(lines[at]).toContain(`${mark} certs expire friday (new reply)`);
});

// A mark beside the title says priority without color.
test("an urgent or important row carries a priority mark beside its title", async () => {
  const { rail, settle } = await demoRail();
  store.updateTask(8, { priority: "important" });
  await settle();
  const title = (t: string) => rail().find((l) => l.includes(t)) ?? "";
  expect(title("September overtime")).toMatch(/◆ !! September/);
  expect(title("Rotate staging certs")).toMatch(/→ ! Rotate staging certs/);
  expect(title("Bump pydantic to 2.9")).not.toContain("!");
});

// A Code Review task is one node: its PR's ref and subject for a title, no
// "Review" wording and no task ref, and its PR's chip leading the sub line
// in place of a child row.
test("a Code Review task is one row: PR ref and subject, the PR's chip, no ref", async () => {
  const { rail, press } = await demoRail();
  await press("f,r");
  const lines = rail();
  const at = lines.findIndex((l) => l.includes("web#88: Add dark mode"));
  expect(at).toBeGreaterThanOrEqual(0);
  expect(lines[at]).not.toContain("Review");
  expect(lines[at]).not.toContain("RIKER-");
  // Checks pending: the chip says so, without the number the title has.
  expect(lines[at + 1]).toMatch(/● ci · /);
  expect(lines[at + 1]).not.toContain("#88");
  // No child row for its PR.
  expect(lines.join("\n")).not.toContain("↳ northwind/web#88");
});

// A task whose Canvas stays open a moment is seen; one the owner went
// to and straight on from is not.
test("a task looked at a moment gets a seen time; one passed over does not", async () => {
  const { settle, setup } = await demoRail();
  const goTo = async (words: string) => {
    setup().mockInput.pressKey("/");
    await settle();
    for (const c of words) {
      setup().mockInput.pressKey(c);
    }
    setup().mockInput.pressEnter();
    await settle();
  };
  const titled = (t: string) =>
    store.listTasks().find((x) => x.title.startsWith(t))!;
  const passed = titled("Rotate staging certs");
  const looked = titled("Bump pydantic");
  await goTo("rotate staging");
  await goTo("bump pydantic");
  await Bun.sleep(SEEN_AFTER_MS + 300);
  await settle();
  expect(store.getTask(passed.id)!.seen_at ?? null).toBeNull();
  expect(store.getTask(looked.id)!.seen_at).toBeTruthy();
}, 15000);

// A review on a task's PR is one line under the PR's, one step further in.
test("a review waiting on a PR is a row under it, its mark the verdict", async () => {
  const { rail, settle } = await demoRail();
  const key = "github:northwind/ledger#219";
  const status = store.prStatus(key)!;
  store.setPrStatus({ ...status, merge_state: "blocked" });
  store.setPrReviews(
    { repo: "northwind/ledger", number: 219, key },
    reviewNodes(
      [
        {
          id: 7,
          state: "CHANGES_REQUESTED",
          body: "Needs a test.",
          submittedAt: new Date(NOW.getTime() - 2.5 * 3600_000).toISOString(),
          author: "octo",
          bot: false,
          commit: null,
          comments: 1,
        },
      ],
      [
        {
          reviewId: 7,
          resolved: false,
          path: "a.ts",
          line: 1,
          body: "Why?",
        },
      ],
      {
        since: "2000-01-01T00:00:00Z",
        headAt: null,
        me: new Set(),
        ignoreBots: new Set(),
      },
    ),
    NOW.toISOString(),
  );
  await settle();
  const lines = rail();
  const pr = lines.findIndex((l) => l.includes("ledger#219"));
  expect(lines[pr + 1]).toMatch(/✗ @octo changes · 1 open · 2h/);
  const col = (l: string, text: string) => l.indexOf(text);
  // One step (two cells) in from the PR's mark: under its title.
  expect(col(lines[pr + 1], "✗")).toBe(col(lines[pr], "ledger#219"));
});
