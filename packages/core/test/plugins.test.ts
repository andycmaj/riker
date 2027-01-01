import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { configSection } from "../src/config";
import { Engine as EngineService } from "../src/engine-layer";
import { Engine } from "../src/engine";
import {
  type Connector,
  type ConnectorContext,
  type DraftKind,
  Plugin,
  pluginEnv,
  pluginOf,
  pluginsNow,
  type RikerPlugin,
} from "../src/plugins";
import { type Store, type NewMessage, taskRef } from "../src/store";
import { Kind, MessageState, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

let engine: Engine | null = null;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

afterEach(() => {
  engine?.stop();
  engine = null;
});

class FakeConnector implements Connector {
  readonly label = "Fake";
  ctx: ConnectorContext | null = null;
  started = 0;
  constructor(readonly name = "fake") {}
  attach(ctx: ConnectorContext) {
    this.ctx = ctx;
  }
  start() {
    this.started++;
    this.ctx!.setStatus({ state: "ok", detail: "listening", at: null });
  }
}

function message(n: number): NewMessage {
  return {
    // Channel is still core's closed list (github, slack, owner).
    channel: "slack",
    externalId: `fake:${n}`,
    threadKey: `fake:${n}`,
    author: "u",
    authorName: "U",
    title: "t",
    body: "hello",
    receivedAt: NOW.toISOString(),
  };
}

describe("a plugin's connectors", () => {
  test("are attached at construction, started with the engine, and keyed by name", () => {
    const c = new FakeConnector();
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [pluginOf("p", { connectors: [c] })],
    });
    expect(c.ctx).not.toBeNull();
    expect(engine.status.fake).toMatchObject({
      state: "off",
      detail: "not started",
    });
    expect(engine.connections().map((x) => x.name)).toEqual(["fake"]);
    engine.start();
    expect(c.started).toBe(1);
    expect(engine.status.fake).toMatchObject({
      state: "ok",
      detail: "listening",
    });
  });

  test("are not started on the fixture day, and say so", () => {
    const c = new FakeConnector();
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [pluginOf("p", { connectors: [c] })],
    });
    engine.start();
    expect(c.started).toBe(0);
    expect(engine.status.fake).toMatchObject({
      state: "off",
      detail: "fixture mode",
    });
  });

  test("two of one name are refused", () => {
    expect(
      () =>
        new Engine({
          store,
          seams: testSeams(),
          config: testConfig(),
          plugins: [
            pluginOf("a", {
              connectors: [new FakeConnector("x"), new FakeConnector("x")],
            }),
          ],
        }),
    ).toThrow("two connectors are called x");
  });

  test("ingest inserts once; without triage the message waits untriaged", async () => {
    const c = new FakeConnector();
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [pluginOf("p", { connectors: [c] })],
    });
    expect(c.ctx!.ingest([message(1), message(1)])).toBe(1);
    expect(await engine.triageInbox()).toBe(0);
    expect(store.recentMessages(10).map((m) => m.state)).toEqual([
      MessageState.new,
    ]);
  });
});

// A plugin as an outside package writes one: its parts made in its layer
// from core's services, a finalizer for what it holds open.
interface Seen {
  store?: Store;
  logged: string[];
  closed: number;
}

function layered(seen: Seen) {
  return {
    name: "outside",
    layer: Layer.effect(
      Plugin,
      Effect.gen(function* () {
        const env = yield* pluginEnv;
        seen.store = env.store;
        const log = env.log("outside");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            seen.closed++;
          }),
        );
        return Plugin.of({
          connectors: [new FakeConnector("outside")],
          assistant: () => {
            log.info("asked");
            return ["## Outside"];
          },
        });
      }),
    ),
  } satisfies RikerPlugin;
}

describe("a plugin's layer", () => {
  test("gets core's services from context and is closed when the engine stops", () => {
    const seen: Seen = { logged: [], closed: 0 };
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [layered(seen)],
    });
    expect(seen.store).toBe(store);
    expect(engine.connections().map((c) => c.name)).toEqual(["outside"]);
    expect(seen.closed).toBe(0);
    engine.stop();
    expect(seen.closed).toBe(1);
  });

  test("takes the logger its context gives", () => {
    const seen: Seen = { logged: [], closed: 0 };
    const log = (scope: string) => {
      const line = (msg: string) => {
        seen.logged.push(`${scope}: ${msg}`);
      };
      return {
        trace: line,
        debug: line,
        info: line,
        warn: line,
        error: line,
        time: () => () => {},
      };
    };
    const built = pluginsNow([layered(seen)], {
      config: testConfig(),
      store,
      seams: testSeams(),
      log,
    });
    expect(built.parts[0]!.assistant!(testConfig().get())).toEqual([
      "## Outside",
    ]);
    expect(seen.logged).toEqual(["outside: asked"]);
    built.close();
    expect(seen.closed).toBe(1);
  });

  test("on the engine's layer, is built in its scope and closed with it", async () => {
    const seen: Seen = { logged: [], closed: 0 };
    await runEngine(
      engineTest(store, new FakeMux(), {
        offline: true,
        plugins: [layered(seen)],
      }),
      Effect.gen(function* () {
        const { engine: running } = yield* EngineService;
        expect(seen.store).toBe(store);
        expect(running.connections().map((c) => c.name)).toEqual(["outside"]);
        expect(seen.closed).toBe(0);
      }),
    );
    expect(seen.closed).toBe(1);
  });
});

describe("a plugin's triage", () => {
  test("hears each fresh message and runs on the worker", async () => {
    const arrived: number[] = [];
    let ran = 0;
    const plugin: RikerPlugin = pluginOf("judge", {
      triage: {
        arrived: (_store, m) => void arrived.push(m.id),
        next: async () => {
          const due = store.dueMessages(NOW.toISOString())[0];
          if (!due || !store.claimMessage(due.id)) {
            return null;
          }
          ran++;
          store.settleMessage(due.id, MessageState.done);
          return {
            messages: [due.id],
            outcome: { verdict: "fyi", taskId: null, reason: "r", effects: [] },
          };
        },
        again: () => Promise.reject(new Error("unused")),
        fromHeld: () => null,
      },
    });
    const c = new FakeConnector();
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [plugin, pluginOf("p", { connectors: [c] })],
    });
    c.ctx!.ingest([message(1), message(2)]);
    expect(arrived).toHaveLength(2);
    expect(await engine.triageInbox()).toBe(2);
    expect(ran).toBe(2);
  });

  test("only one plugin may bring it", () => {
    const judge = {
      next: async () => null,
      again: () => Promise.reject(new Error()),
      fromHeld: () => null,
    };
    expect(
      () =>
        new Engine({
          store,
          seams: testSeams(),
          config: testConfig(),
          plugins: [
            pluginOf("a", { triage: judge }),
            pluginOf("b", { triage: judge }),
          ],
        }),
    ).toThrow("more than one plugin brings triage");
  });

  test("without it, r says so", async () => {
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
    });
    const m = store.insertMessage(message(1))!;
    expect(await engine.desk.run(engine.desk.retriage(m.id))).toEqual({
      ok: false,
      why: "no triage is installed",
    });
  });
});

describe("a plugin's drafts and guards", () => {
  function draft(): number {
    const t = store.createTask({
      title: "reply",
      kind: Kind.general,
      channel: "github",
    });
    const turn = store.addTurn({
      taskId: t.id,
      role: TurnRole.agent,
      body: "draft",
    });
    store.setTurnAction(turn.id, {
      type: "github_comment",
      repo: "a/b",
      number: 1,
      body: "thanks",
    });
    return t.id;
  }

  const comment: DraftKind = {
    type: "github_comment",
    build: () => null,
    describe: (a) => `comment on ${String(a.repo)}`,
    text: (a) => String(a.body),
    withText: (a, body) => ({ ...a, body }),
    send: async (a) => (sent.push(String(a.body)), "commented"),
  };
  let sent: string[] = [];
  beforeEach(() => (sent = []));

  test("a draft goes out through the kind that made it, in its words", async () => {
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [pluginOf("gh", { drafts: [comment] })],
    });
    expect(
      engine.desk.drafts.describe(store.pendingAction(draft())!.action),
    ).toBe("comment on a/b");
    expect(await engine.desk.run(engine.desk.send(draft()))).toBe("commented");
    expect(sent).toEqual(["thanks"]);
  });

  test("with no kind for its type, nothing goes and it says why", async () => {
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
    });
    await expect(engine.desk.run(engine.desk.send(draft()))).rejects.toThrow(
      "nothing is connected to send a github_comment draft",
    );
  });

  test("two plugins cannot bring one kind", () => {
    expect(
      () =>
        new Engine({
          store,
          seams: testSeams(),
          config: testConfig(),
          offline: true,
          plugins: [
            pluginOf("a", { drafts: [comment] }),
            pluginOf("b", { drafts: [comment] }),
          ],
        }),
    ).toThrow("two plugins draft github_comment");
  });

  test("a guard holds a move instead of running it", async () => {
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [
        pluginOf("g", {
          guards: [
            (_store, verb, _args, by) =>
              by === "remote" && verb === "done" ? "held for a yes" : null,
          ],
        }),
      ],
    });
    const t = store.createTask({
      title: "x",
      kind: Kind.general,
      channel: "owner",
    });
    const ref = taskRef(t.id);
    expect(await engine.runMove("done", { task: ref }, "remote")).toEqual({
      ok: true,
      result: "held for a yes",
    });
    expect(store.getTask(t.id)!.status).toBe("open");
    expect((await engine.runMove("done", { task: ref }, "you")).ok).toBe(true);
    expect(store.getTask(t.id)!.status).toBe("done");
  });
});

describe("a plugin's config", () => {
  test("a section may not take a core key, or one another plugin has", () => {
    const repos = configSection("repos", Schema.Struct({}), {});
    const mine = configSection("mine", Schema.Struct({}), {});
    expect(
      () =>
        new Engine({
          store,
          seams: testSeams(),
          config: testConfig(),
          offline: true,
          plugins: [pluginOf("a", {}, [repos])],
        }),
    ).toThrow("config key repos is taken");
    expect(
      () =>
        new Engine({
          store,
          seams: testSeams(),
          config: testConfig(),
          offline: true,
          plugins: [pluginOf("a", {}, [mine]), pluginOf("b", {}, [mine])],
        }),
    ).toThrow("config key mine is taken");
  });
});
