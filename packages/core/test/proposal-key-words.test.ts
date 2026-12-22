// What core says about a System task's proposals names the moves (read the
// diff, accept, reject), never a key: core cannot read the keymap, and the
// text is stored on the task, so a key written here would go stale on a
// rebind. The Canvas's hints carry the keys.

import { beforeEach, expect, test } from "bun:test";
import { DocName } from "../src/docs";
import { Engine } from "../src/engine";
import { onboardBrief } from "../src/onboard";
import { propose, redraftProposals } from "../src/proposals";
import type { Store } from "../src/store";
import { Kind, ProposalSource } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";
import { freshHome, testConfig } from "./support/helpers";

let store: Store;

// A lone key letter as the old text spelled one: "e: read the diff",
// "y accepts", "x rejects", "y takes it", "e shows the diff".
const OLD_KEY =
  /(^|[\s(.])[eyx](:| (shows|accepts|rejects|takes|keeps|with no)\b)/;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

test("a proposal's task names accept and reject, not keys", () => {
  const p = propose(store, {
    doc: DocName.style,
    source: ProposalSource.evolve,
    proposed: "# STYLE\n\nTerse.\n",
    reason: "shorter",
  });
  const summary = store.getTask(p.task_id)!.summary ?? "";
  expect(summary).not.toMatch(OLD_KEY);
  expect(summary).toContain("accept");
  expect(summary).toContain("reject");
});

test("a shipped version's task says what accept and reject do", () => {
  const p = propose(store, {
    doc: DocName.style,
    source: ProposalSource.shipped,
    proposed: "# STYLE\n\nShipped.\n",
  });
  const summary = store.getTask(p.task_id)!.summary ?? "";
  expect(summary).not.toMatch(OLD_KEY);
  expect(summary).toContain("accept takes the shipped one");
  expect(summary).toContain("reject keeps yours");
});

test("notes with nothing to redraft say accept or reject", async () => {
  const task = store.createTask({
    title: "docs",
    kind: Kind.system,
    channel: "owner",
  });
  await redraftProposals(
    store,
    testSeams(),
    testConfig().get(),
    task.id,
    "why?",
  );
  const said = store.turnsForTask(task.id).at(-1)!.body;
  expect(said).toContain("Nothing here to redraft");
  expect(said).not.toMatch(OLD_KEY);
});

test("the onboarding interview tells the owner the moves, not keys", () => {
  const task = store.createTask({
    title: "onboard",
    kind: Kind.system,
    channel: "owner",
  });
  const brief = onboardBrief(testConfig().get(), task);
  const step = brief.split("\n").find((l) => l.startsWith("5. "))!;
  expect(step).not.toMatch(OLD_KEY);
  expect(step).toContain("accept");
});

test("Start on a System task with no agent names accept and reject", async () => {
  const engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
  });
  const task = store.createTask({
    title: "docs",
    kind: Kind.system,
    channel: "owner",
  });
  const started = await engine.desk.run(engine.desk.startAgent(task.id));
  engine.stop();
  expect(started.type).toBe("failed");
  const error = started.type === "failed" ? started.error : "";
  expect(error).not.toMatch(OLD_KEY);
  expect(error).toContain("accept");
});
