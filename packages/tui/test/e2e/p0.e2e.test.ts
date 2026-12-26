// The few things that must work for Riker's TUI to be usable at all, on the
// fixture day. Everything finer belongs in the render tests one folder up.

import { expect } from "bun:test";
import { defineTui } from "@andycmaj/tui-test";
import { DEMO, E2E } from "./demo-app";

const test = defineTui(DEMO).test.skipIf(!E2E);

// The default theme's accent, which paints the rail's cursor row.
const CURSOR = { bg: "#fab283" };
// An age on a rail row ("40m") counts from when the day was seeded.
const AGE = /\b\d+[smhd]\b/;
const FIRST = "Export drops inter-company";
const SECOND = "September overtime by site";

test("startup draws the rail with the seeded tasks", async ({ term }) => {
  await expect(term.getByText("Tasks (10)")).toBeVisible();
  await expect(term.getByText("Wins (0/2)")).toBeVisible();
  await expect(term.getByText("Badge printer quote from Marcus")).toBeVisible();
  await expect(term).toMatchScreenSnapshot({ mask: [AGE] });
});

test("j and k move the highlight", async ({ term }) => {
  const cursor = term.getByStyle(CURSOR);
  await expect(term.getByText("Tasks (10)")).toBeVisible();

  await term.press("j");
  await expect(cursor).toContainText(FIRST);
  await expect(cursor).not.toContainText(SECOND);

  await term.press("j");
  await expect(cursor).toContainText(SECOND);
  await expect(cursor).not.toContainText(FIRST);

  await term.press("k");
  await expect(cursor).toContainText(FIRST);
  await expect(cursor).not.toContainText(SECOND);
});

test("Enter opens the highlighted task on the Canvas", async ({ term }) => {
  const canvas = term.region({ left: 47 });
  await expect(canvas).toContainText("Home · the Assistant");

  await term.press("j");
  await expect(term.getByStyle(CURSOR)).toContainText(FIRST);
  await expect(canvas).not.toContainText(FIRST);

  await term.press("Enter");
  await expect(canvas).toContainText(/RIKER-0003 +Export drops inter-company/);
  await expect(canvas).toContainText("the month-end export is short by 4,180");
  await expect(canvas).not.toContainText("Home · the Assistant");
});

test(": opens the palette, typing filters it, Escape closes it", async ({
  term,
}) => {
  await expect(term.getByText("Tasks (10)")).toBeVisible();
  await term.press("j");
  await expect(term.getByStyle(CURSOR)).toContainText(FIRST);

  await term.press(":");
  await expect(term.getByText("Type to filter commands...")).toBeVisible();
  await expect(term.getByText("Mark done")).toBeVisible();
  await expect(term.getByText("Cycle priority")).toBeVisible();

  await term.type("mark done");
  await expect(term.getByText("Cycle priority")).not.toBeVisible();
  await expect(term.getByText("Mark done")).toBeVisible();

  await term.press("Escape");
  await expect(term.getByText("Mark done")).not.toBeVisible();
  await expect(term.getByText("Tasks (10)")).toBeVisible();
});

test("ctrl+c quits with status 0", async ({ term }) => {
  await expect(term.getByText("Tasks (10)")).toBeVisible();
  await term.press("Control+c");
  expect(await term.exited()).toEqual({ exitCode: 0, signalCode: null });
});
