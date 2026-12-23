// bun run bench:rail [--db <riker.db>]: how long the rail takes to move its
// cursor and to take a write, on the real App in opentui's test renderer,
// with the engine not started. With --db it reads a copy of that database
// (the original is never opened); without, a large made-up home: closed and
// open tasks, Code Reviews with messages, and a long Home chat.
//
// It prints medians: j/k until the frame with the moved cursor and the text
// buffers each key rewrote; the longest the event loop was held by one
// `tasks` write with Home selected, and the text buffers that write made;
// and read.rail alone.

import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolveRenderLib, TextBuffer } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { triagePlugin } from "@riker/triage";
import { githubPlugin } from "@riker/github";
import { slackPlugin } from "@riker/slack";
import { DEFAULT_CONFIG, fixedConfig } from "@riker/core/config";
import { openDb } from "@riker/core/db";
import { Engine } from "@riker/core/engine";
import { timedMux, TmuxMux } from "@riker/core/mux";
import { liveSeams } from "@riker/core/seams";
import { rikerBrain } from "../src/plugins";
import { readModel } from "@riker/core/read-model";
import { makeStore, type Store } from "@riker/core/store";

const { values: args } = parseArgs({
  options: {
    db: { type: "string" },
    keys: { type: "string", default: "40" },
    writes: { type: "string", default: "8" },
  },
});
const KEYS = Number(args.keys);
const WRITES = Number(args.writes);

const home = mkdtempSync(join(tmpdir(), "riker-rail-bench-"));
const engine = args.db ? copyHome(args.db) : bigHome();
const store = engine.store;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const ms = (n: number) => `${n.toFixed(1)} ms`;

// Every write of a text buffer's content, and every buffer made.
let writes = 0;
let made = 0;
const proto = TextBuffer.prototype as unknown as Record<
  "setText" | "setStyledText",
  (...a: unknown[]) => unknown
>;
for (const name of ["setText", "setStyledText"] as const) {
  const orig = proto[name];
  proto[name] = function (this: unknown, ...a: unknown[]) {
    writes++;
    return orig.apply(this, a);
  };
}
const lib = resolveRenderLib();
const create = lib.createTextBuffer.bind(lib);
lib.createTextBuffer = (...a: Parameters<typeof create>) => {
  made++;
  return create(...a);
};

const setup = await testRender(() => <App engine={engine} />, {
  width: 160,
  height: 50,
});
for (let i = 0; i < 10; i++) {
  await Bun.sleep(40);
  await setup.renderOnce();
}

const counts = store.listTasks().length;
console.log(
  `${args.db ? "copy of " + args.db : "made-up home"}: ${counts} tasks, ` +
    `${store.turnsForTask(store.homeTask().id).length} Home turns`,
);

// j/k: each key and the frame after it, as the renderer would draw it.
const keyTimes: number[] = [];
const keyWrites: number[] = [];
for (let i = 0; i < KEYS; i++) {
  const key = Math.floor(i / 10) % 2 === 0 ? "j" : "k";
  writes = 0;
  const t0 = performance.now();
  setup.mockInput.pressKey(key);
  await setup.renderOnce();
  keyTimes.push(performance.now() - t0);
  keyWrites.push(writes);
  await Bun.sleep(5);
}
console.log(
  `j/k to frame: median ${ms(median(keyTimes))}, ` +
    `text buffer writes per key: median ${median(keyWrites)}`,
);

// Home selected, then a tasks write from this process: the refresh runs on
// the event loop, so the longest gap between ticks is what keys waited.
setup.mockInput.pressKey("g");
setup.mockInput.pressKey("h");
for (let i = 0; i < 5; i++) {
  await Bun.sleep(40);
  await setup.renderOnce();
}
const target = store
  .listTasks()
  .find((t) => t.kind !== "home" && t.status === "open");
const blocked: number[] = [];
const madeByWrite: number[] = [];
for (let i = 0; i < WRITES && target; i++) {
  made = 0;
  store.updateTask(target.id, {
    agent_state: i % 2 ? "idle" : "waiting",
  });
  let last = performance.now();
  let worst = 0;
  const end = last + 400;
  while (performance.now() < end) {
    await Bun.sleep(1);
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }
  const r0 = performance.now();
  await setup.renderOnce();
  blocked.push(worst + (performance.now() - r0));
  madeByWrite.push(made);
}
console.log(
  `tasks write, Home selected: UI held median ${ms(median(blocked))}, ` +
    `text buffers made: median ${median(madeByWrite)}`,
);

// read.rail alone.
const reads = readModel(store, () => {}, engine.desk);
const railTimes: number[] = [];
for (let i = 0; i < 20; i++) {
  const t0 = performance.now();
  reads.rail(new Date(), new Set());
  railTimes.push(performance.now() - t0);
}
console.log(`read.rail: median ${ms(median(railTimes))}`);

setup.renderer.destroy();
rmSync(home, { recursive: true, force: true });
process.exit(0);

// The fixture day picks its own home; a copy is opened here instead, with
// coding agents on a private tmux server the bench never starts.
function copyHome(from: string): Engine {
  process.env.RIKER_HOME = home;
  copyFileSync(from, join(home, "riker.db"));
  return new Engine({
    store: makeStore(openDb()),
    seams: liveSeams({
      mux: timedMux(new TmuxMux("riker-bench")),
      brain: rikerBrain(),
    }),
    config: fixedConfig({ ...DEFAULT_CONFIG, autostart: false }),
    offline: true,
    noWorktrees: true,
    plugins: [triagePlugin(), githubPlugin(), slackPlugin()],
  });
}

function bigHome(): Engine {
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  seedBigHome(engine.store);
  return engine;
}

// Roughly the home the lag was seen on: about 1,400 tasks, 344 of them
// Code Reviews with a thread of messages each, and a long Home chat.
function seedBigHome(store: Store) {
  const d = store.db;
  const at = (i: number) =>
    new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString();
  d.transaction(() => {
    for (let i = 0; i < 900; i++) {
      d.run(
        "INSERT INTO tasks (title, summary, kind, priority, channel, status, created_at, updated_at) VALUES (?, '', 'general', 'regular', 'owner', 'done', ?, ?)",
        [`Closed task ${i}`, at(i), at(i)],
      );
    }
    for (let i = 0; i < 150; i++) {
      d.run(
        "INSERT INTO tasks (title, summary, kind, priority, channel, created_at, updated_at, agent_state) VALUES (?, '', 'general', 'regular', 'owner', ?, ?, ?)",
        [`Open task ${i}`, at(i), at(i), i % 3 ? "idle" : "waiting"],
      );
    }
    for (let i = 0; i < 344; i++) {
      const pr = `github:acme/app#${1000 + i}`;
      const id = Number(
        d.run(
          "INSERT INTO tasks (title, summary, kind, priority, channel, thread_key, created_at, updated_at) VALUES (?, '', 'coding', 'regular', 'github', ?, ?, ?)",
          [`Review PR ${1000 + i}`, pr, at(i), at(i)],
        ).lastInsertRowid,
      );
      for (let m = 0; m < 12; m++) {
        d.run(
          "INSERT INTO messages (channel, external_id, thread_key, author, author_name, title, body, received_at, task_id, from_me, meta, state) VALUES ('github', ?, ?, 'pat', 'Pat Lee', ?, ?, ?, ?, ?, ?, 'done')",
          [
            `bench-${i}-${m}`,
            pr,
            `PR ${1000 + i}`,
            `A comment on the change, number ${m}. `.repeat(8),
            at(i * 20 + m),
            id,
            m % 4 === 3 ? 1 : 0,
            JSON.stringify({ reason: "review_requested" }),
          ],
        );
      }
    }
    const homeId = store.homeTask().id;
    for (let i = 0; i < 434; i++) {
      const you = i % 2 === 0;
      d.run(
        "INSERT INTO turns (task_id, role, author, body, status, started_at, finished_at) VALUES (?, ?, ?, ?, 'done', ?, ?)",
        [
          homeId,
          you ? "you" : "agent",
          you ? "owner" : "riker",
          you
            ? `What is waiting on me, question ${i}?`
            : `## Answer ${i}\n\n- **RIKER-0005** waits on you\n- two reviews are open\n\n\`\`\`ts\nconst x = ${i};\n\`\`\`\n`,
          at(i),
          at(i),
        ],
      );
    }
  })();
}
