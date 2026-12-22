import { beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { paneCommand } from "../src/mux";
import { runInPane } from "../src/pane";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";

let fake: FakeMux;

beforeEach(() => {
  fake = new FakeMux();
  useMux(fake);
});

test("without --wait it splits the caller's window and answers the pane", async () => {
  const result = await runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff", "HEAD"],
    zoom: true,
    wait: false,
  });
  expect(result.exitCode).toBeNull();
  expect(fake.splits).toEqual([
    {
      paneId: "%3",
      cwd: "/repo",
      argv: ["revdiff", "HEAD"],
      zoom: true,
      id: result.paneId,
    },
  ]);
});

test("--wait blocks until the pane closes and passes its exit code on", async () => {
  const running = runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff"],
    zoom: true,
    wait: true,
    pollMs: 5,
  });
  await Bun.sleep(20);
  const split = fake.splits[0];
  expect(split?.exitFile).toBeString();
  writeFileSync(split?.exitFile ?? "", "10\n");
  fake.livePanes.delete(split?.id ?? "");
  expect((await running).exitCode).toBe(10);
});

test("a pane killed before its command finished counts as a failure", async () => {
  const running = runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff"],
    zoom: false,
    wait: true,
    pollMs: 5,
    aliveMs: 20,
  });
  await Bun.sleep(20);
  fake.livePanes.clear();
  expect((await running).exitCode).toBe(1);
});

test("waiting reads the exit file and asks tmux only every aliveMs", async () => {
  const running = runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff"],
    zoom: false,
    wait: true,
    pollMs: 5,
    aliveMs: 50,
  });
  await Bun.sleep(120);
  writeFileSync(fake.splits[0]?.exitFile ?? "", "0\n");
  expect((await running).exitCode).toBe(0);
  // ~25 polls of the file, two or three of tmux.
  expect(fake.aliveChecks).toBeGreaterThanOrEqual(1);
  expect(fake.aliveChecks).toBeLessThanOrEqual(3);
});

test("an exit file still being written is not read as a code", async () => {
  const running = runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff"],
    zoom: false,
    wait: true,
    pollMs: 5,
  });
  await Bun.sleep(20);
  const file = fake.splits[0]?.exitFile ?? "";
  writeFileSync(file, "");
  await Bun.sleep(20);
  writeFileSync(file, "3\n");
  expect((await running).exitCode).toBe(3);
});

test("the pane's command line records the exit code before the pane closes", () => {
  expect(paneCommand(["revdiff", "--output=/tmp/a b"])).toBe(
    "revdiff '--output=/tmp/a b'",
  );
  expect(paneCommand(["revdiff"], "/tmp/x/exit")).toBe(
    "revdiff; echo $? > /tmp/x/exit",
  );
});
