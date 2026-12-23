import { beforeEach, describe, expect, test } from "bun:test";
import { pluginOf } from "@riker/core/plugins";
import { type Thought } from "@riker/core/brain";
import { mergeConfig } from "@riker/core/config";
import { Engine } from "@riker/core/engine";
import { claudeEnv } from "@riker/core/self";
import { runMove } from "@riker/core/moves";
import {
  CONFIRM_MINUTES,
  pendingConfirms,
  SLACK_ASKER,
  SLACK_AUTHOR,
} from "../src/confirm";
import {
  notification,
  prNotifications,
  REPLY_MARK,
  Remote,
  RemoteNotPrivate,
  toSlack,
  type NotifyWhen,
  type RemoteLink,
  type RemoteMessage,
  type RemoteQuery,
} from "../src/remote";
import { remoteLink, TokenRemoteLink } from "../src/remote-links";
import { confirmGuard, slackAssistant } from "../src/index";
import { remoteConfig } from "../src/config";
import { SlackFailed, SlackUnset } from "../src/shared";
import { type Store, taskRef } from "@riker/core/store";
import { EdgeKind } from "@riker/core/edges";
import { reviewNodes } from "@riker/core/reviews";
import {
  AgentState,
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  SessionKind,
  TaskStatus,
  TurnRole,
  TurnStatus,
} from "@riker/core/types";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import { advanceClock, frozenClock } from "@riker/core/test/support/clock";
import { testSeams, useBrain } from "@riker/core/test/support/seams";

let store: Store;

const NOW = frozenClock();

const ME = "U_ME";
const CHANNEL = "D_SELF";

class FakeLink implements RemoteLink {
  readonly kind = "token" as const;
  members = [ME];
  messages: RemoteMessage[] = [];
  queries: RemoteQuery[] = [];
  posts: {
    channel: string;
    threadTs?: string;
    text: string;
    ts?: string;
    broadcast?: boolean;
  }[] = [];
  failPost = false;
  private nextTs = 1000;

  async read(query: RemoteQuery) {
    this.queries.push(query);
    return {
      channel: CHANNEL,
      me: ME,
      members: this.members,
      messages: this.messages,
    };
  }

  async post(
    channel: string,
    threadTs: string | undefined,
    text: string,
    broadcast?: boolean,
  ) {
    if (this.failPost) {
      throw new Error("slack unreachable");
    }
    const ts = String(this.nextTs++ + NOW.getTime() / 1000);
    this.posts.push({ channel, threadTs, text, ts, broadcast });
    return ts;
  }

  stop() {}
}

let calls: Thought[];
let link: FakeLink;
let engine: Engine;
let remote: Remote;
let ran: { verb: string; args: Record<string, string> }[];

// Each message a later ts than the last, as Slack gives them.
let tick = 0;
const nowTs = (offset = 0) =>
  (NOW.getTime() / 1000 + offset + tick++ / 1000).toFixed(6);

function owner(
  text: string,
  extra: Partial<RemoteMessage> = {},
): RemoteMessage {
  return { ts: nowTs(1), user: ME, bot: false, text, ...extra };
}

async function settled(taskId?: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const id = taskId ?? store.homeTask().id;
    const running = store
      .turnsForTask(id)
      .some((t) => t.status === TurnStatus.running);
    if (!running) {
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(async () => {
  store = freshHome({ remote: { enabled: true, pollSeconds: 15, notify: [] } });
  calls = [];
  useBrain(async (call) => {
    calls.push(call);
    return {
      text: "**Done.** Made RIKER-0002.",
      structured: null,
      sessionId: call.sessionId ?? call.resume ?? null,
      durationMs: 1,
      isError: false,
    };
  });
  link = new FakeLink();
  ran = [];
  // The Slack plugin's hold, without its pollers: this test drives a Remote.
  engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    plugins: [pluginOf("slack", { guards: [confirmGuard] })],
  });
  remote = new Remote({
    store,
    link,
    config: testConfig(),
    say: (id, text, author) =>
      engine.desk.run(engine.desk.say(id, text, author)),
    wake: (id) => {
      const home = store.getTask(id);
      if (home) {
        engine.drivers.for(home).wake(home, "test");
      }
    },
    runMove: (verb, args) => {
      ran.push({ verb, args });
      return engine.runMove(verb, args, "you via Slack");
    },
  });
  // The first look only marks where listening starts.
  await remote.tick();
});

describe("the Slack remote", () => {
  test("starts listening now: a message from before it was on is never heard", async () => {
    store.kvSet("slack.remote", "");
    link.messages = [{ ts: nowTs(-600), user: ME, bot: false, text: "yes" }];
    const result = await remote.tick();
    expect(result?.heard).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("an owner line reaches Home and its answer comes back in the thread", async () => {
    const msg = owner("make a task for the flaky test");
    link.messages = [msg];
    const heard = await remote.tick();
    expect(heard?.heard).toBe(1);
    const home = store.homeTask();
    const said = store
      .turnsForTask(home.id)
      .find((t) => t.role === TurnRole.you);
    expect(said?.author).toBe(SLACK_AUTHOR);
    expect(said?.body).toBe("make a task for the flaky test");
    await settled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("The owner wrote from Slack");

    link.messages = [];
    await remote.tick();
    expect(link.posts).toHaveLength(1);
    expect(link.posts[0]).toMatchObject({
      channel: CHANNEL,
      threadTs: msg.ts,
      text: `${REPLY_MARK} *Done.* Made RIKER-0002.`,
    });
    // The thread stays live for replies, and nothing is posted twice.
    await remote.tick();
    expect(link.posts).toHaveLength(1);
    expect(link.queries.at(-1)?.threads).toEqual([msg.ts]);
  });

  test("a thread reply is answered in that thread", async () => {
    link.messages = [owner("and start it", { threadTs: "111.000" })];
    await remote.tick();
    await settled();
    await remote.tick();
    expect(link.posts[0]?.threadTs).toBe("111.000");
  });

  test("hears only the owner's own plain lines", async () => {
    link.messages = [
      owner("from someone else", { user: "U_OTHER" }),
      owner("from a bot", { bot: true }),
      owner("joined", { subtype: "channel_join" }),
      owner(`${REPLY_MARK} an earlier answer`),
      owner(`:robot_face: ${REPLY_MARK} an answer with an emoji`),
      owner("   "),
    ];
    const result = await remote.tick();
    expect(result?.heard).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("refuses a conversation with anyone else in it, and hears nothing", async () => {
    link.members = [ME, "U_OTHER"];
    link.messages = [owner("stop RIKER-0003")];
    await expect(remote.tick()).rejects.toThrow("other member");
    await expect(remote.tick()).rejects.toBeInstanceOf(RemoteNotPrivate);
    expect(calls).toHaveLength(0);
    // Turned private again, the line is still there to hear.
    link.members = [ME];
    expect((await remote.tick())?.heard).toBe(1);
  });

  test("an answer Slack would not take is posted on a later tick", async () => {
    link.failPost = true;
    link.messages = [owner("what is running?")];
    await remote.tick().catch(() => {});
    await settled();
    link.messages = [];
    await expect(remote.tick()).rejects.toThrow("slack unreachable");
    link.failPost = false;
    expect((await remote.tick())?.answered).toBe(1);
    expect(link.posts).toHaveLength(1);
  });

  test("a line heard while Home was mid-turn gets a turn of its own", async () => {
    let release = () => {};
    const first = new Promise<void>((r) => (release = r));
    let n = 0;
    useBrain(async (call) => {
      calls.push(call);
      if (n++ === 0) {
        await first;
      }
      return {
        text: n === 1 ? "about the terminal line" : "about the Slack line",
        structured: null,
        sessionId: call.sessionId ?? call.resume ?? null,
        durationMs: 1,
        isError: false,
      };
    });
    const home = store.homeTask();
    await engine.desk.run(engine.desk.say(home.id, "typed in the terminal"));
    link.messages = [owner("and also this")];
    await remote.tick();
    expect(calls).toHaveLength(1);
    release();
    await settled();
    link.messages = [];
    await remote.tick();
    await settled();
    expect(calls).toHaveLength(2);
    await remote.tick();
    expect(link.posts.map((p) => p.text)).toEqual([
      `${REPLY_MARK} about the Slack line`,
    ]);
  });
});

describe("the answer as Slack shows it", () => {
  test("bold and headings in Slack's mrkdwn, marked, and clipped", () => {
    expect(toSlack("## Plan\n**one** thing")).toBe(
      `${REPLY_MARK} *Plan*\n*one* thing`,
    );
    const long = toSlack("x".repeat(5000));
    expect(long.length).toBeLessThan(3700);
    expect(long).toContain("the rest is in Riker's Home");
  });
});

describe("config and links", () => {
  test("off by default, and slower under claude-mcp", () => {
    expect(remoteConfig.of(mergeConfig({}))).toEqual({
      enabled: false,
      pollSeconds: 15,
      notify: [],
    });
    expect(
      remoteConfig.of(
        mergeConfig({
          slack: { transport: "claude-mcp" },
          remote: { enabled: true },
        }),
      ).pollSeconds,
    ).toBe(60);
  });

  test("a token link finds the self-DM and calls a public channel not private", async () => {
    const asked: string[] = [];
    const api = async (method: string, params: Record<string, string>) => {
      asked.push(`${method} ${params.channel ?? params.users ?? ""}`);
      if (method === "auth.test") {
        return { ok: true, user_id: ME };
      }
      if (method === "conversations.open") {
        return { ok: true, channel: { id: CHANNEL } };
      }
      if (method === "conversations.info") {
        return params.channel === CHANNEL
          ? { ok: true, channel: { id: CHANNEL, is_im: true, user: ME } }
          : { ok: true, channel: { id: params.channel, is_private: false } };
      }
      if (method === "conversations.history") {
        return { ok: true, messages: [{ ts: "2.0", user: ME, text: "hi" }] };
      }
      return { ok: true };
    };
    const link = new TokenRemoteLink(api);
    const read = await link.read({ since: "1.0", threads: [] });
    expect(read.channel).toBe(CHANNEL);
    expect(read.members).toEqual([ME]);
    expect(read.messages[0]?.text).toBe("hi");
    expect(asked).toContain(`conversations.open ${ME}`);
    const pub = await link.read({
      channel: "C_PUBLIC",
      since: "1.0",
      threads: [],
    });
    expect(pub.members.length).toBeGreaterThan(1);
  });

  test("no token is an error the status line shows", () => {
    const prior = process.env.SLACK_TOKEN;
    delete process.env.SLACK_TOKEN;
    const link = remoteLink(
      store,
      mergeConfig({ remote: { enabled: true } }),
      testSeams(),
    );
    expect("error" in link && link.error).toContain("SLACK_TOKEN");
    if (prior) {
      process.env.SLACK_TOKEN = prior;
    }
  });

  test("claude-mcp needs the conversation named", async () => {
    const link = remoteLink(
      store,
      mergeConfig({
        slack: { transport: "claude-mcp" },
        remote: { enabled: true },
      }),
      testSeams(),
    );
    if ("error" in link) {
      throw new Error(link.error);
    }
    const read = link.read({ since: "1", threads: [] });
    await expect(read).rejects.toThrow("remote.channel");
    await expect(read).rejects.toBeInstanceOf(SlackUnset);
  });

  test("a conversation Slack does not know is a SlackFailed naming the call", async () => {
    const api = async (method: string) =>
      method === "auth.test" ? { ok: true, user_id: ME } : { ok: true };
    const link = new TokenRemoteLink(api);
    const read = link.read({ channel: "C_GONE", since: "1.0", threads: [] });
    await expect(read).rejects.toThrow("no conversation C_GONE");
    await expect(read).rejects.toMatchObject({
      _tag: "SlackFailed",
      method: "conversations.info",
    });
    await expect(read).rejects.toBeInstanceOf(SlackFailed);
  });

  test("an agent's environment never carries the Slack token", () => {
    process.env.SLACK_TOKEN = "xoxp-secret";
    try {
      expect(claudeEnv().SLACK_TOKEN).toBeUndefined();
    } finally {
      delete process.env.SLACK_TOKEN;
    }
  });
});

describe("held moves from Slack", () => {
  // The Assistant asks for `verb` mid-turn, the way riker-tools would.
  function assistantAsks(
    verb: string,
    args: Record<string, string>,
    says = "I'll do that.",
  ) {
    useBrain(async (call) => {
      calls.push(call);
      const moved = await runMove(
        store,
        engine.desk,
        verb,
        args,
        call.env?.RIKER_ASKED_BY ?? "assistant",
      );
      held.push(moved.result);
      return {
        text: says,
        structured: null,
        sessionId: call.sessionId ?? call.resume ?? null,
        durationMs: 1,
        isError: false,
      };
    });
  }

  let held: string[];
  let task: ReturnType<typeof store.createTask>;

  beforeEach(() => {
    held = [];
    task = store.createTask({
      title: "flaky test",
      kind: Kind.general,
      channel: "owner",
    });
  });

  async function askedInSlack(text: string): Promise<RemoteMessage> {
    const msg = owner(text);
    link.messages = [msg];
    await remote.tick();
    await settled();
    link.messages = [];
    await remote.tick();
    return msg;
  }

  test("a Slack turn asks as the Slack asker, a terminal turn as the Assistant", async () => {
    await askedInSlack("hi");
    expect(calls[0]?.env?.RIKER_ASKED_BY).toBe(SLACK_ASKER);
    const home = store.homeTask();
    await engine.desk.run(engine.desk.say(home.id, "from the terminal"));
    await settled();
    expect(calls[1]?.env?.RIKER_ASKED_BY).toBe("assistant");
  });

  test("stop is held, its answer asks for a yes, and yes in the thread runs it as the owner's", async () => {
    const ref = taskRef(task.id);
    assistantAsks("stop", { task: ref });
    const msg = await askedInSlack(`stop ${ref}`);
    expect(held[0]).toContain("held for the owner's yes");
    expect(ran).toHaveLength(0);
    expect(link.posts[0]?.text).toContain(
      `Reply *yes* in this thread to stop the agent on ${ref} (flaky test)`,
    );

    link.messages = [owner("yes", { threadTs: msg.ts })];
    await remote.tick();
    expect(ran).toEqual([{ verb: "stop", args: { task: ref } }]);
    expect(link.posts.at(-1)).toMatchObject({
      threadTs: msg.ts,
      text: `${REPLY_MARK} stopped ${ref}'s agent`,
    });
    // The yes is not a line for the Assistant; Home has a note of it.
    expect(calls).toHaveLength(1);
    const notes = store
      .turnsForTask(store.homeTask().id)
      .filter((t) => t.role === TurnRole.trigger);
    expect(notes.at(-1)?.body).toContain("said yes to stop the agent on");
    // Said once: a second yes is just a line.
    link.messages = [owner("yes", { threadTs: msg.ts })];
    await remote.tick();
    await settled();
    expect(ran).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  test("a move the Assistant may make anyway is not held", async () => {
    const ref = taskRef(task.id);
    assistantAsks("retitle", { task: ref, title: "flaky e2e test" });
    await askedInSlack("rename it");
    expect(held[0]).not.toContain("held");
    expect(store.getTask(task.id)?.title).toBe("flaky e2e test");
  });

  test("no leaves it, and says so", async () => {
    const ref = taskRef(task.id);
    assistantAsks("done", { task: ref });
    const msg = await askedInSlack(`close ${ref}`);
    link.messages = [owner("no", { threadTs: msg.ts })];
    await remote.tick();
    expect(ran).toHaveLength(0);
    expect(link.posts.at(-1)?.text).toBe(
      `${REPLY_MARK} Left as is: mark done ${ref} (flaky test).`,
    );
    expect(store.getTask(task.id)?.status).toBe("open");
  });

  test("anything else drops the hold and goes to the Assistant", async () => {
    const ref = taskRef(task.id);
    assistantAsks("done", { task: ref });
    const msg = await askedInSlack(`close ${ref}`);
    assistantAsks("retitle", { task: ref, title: "flaky test" });
    link.messages = [owner("wait, what is its PR?", { threadTs: msg.ts })];
    await remote.tick();
    await settled();
    expect(ran).toHaveLength(0);
    expect(calls).toHaveLength(2);
    expect(pendingConfirms(store)).toHaveLength(0);
  });

  test("a yes after the hold lapsed runs nothing", async () => {
    const ref = taskRef(task.id);
    assistantAsks("stop", { task: ref });
    const msg = await askedInSlack(`stop ${ref}`);
    const old = new Date(
      NOW.getTime() - (CONFIRM_MINUTES + 1) * 60_000,
    ).toISOString();
    const raw = JSON.parse(store.kvGet("slack.remote.confirm") ?? "[]") as {
      at: string;
    }[];
    store.kvSet(
      "slack.remote.confirm",
      JSON.stringify(raw.map((p) => ({ ...p, at: old }))),
    );
    link.messages = [owner("yes", { threadTs: msg.ts })];
    await remote.tick();
    expect(ran).toHaveLength(0);
  });

  test("a top-level yes counts when one hold waits", async () => {
    const ref = taskRef(task.id);
    assistantAsks("stop", { task: ref });
    const msg = await askedInSlack(`stop ${ref}`);
    link.messages = [owner("Yes!")];
    await remote.tick();
    expect(ran).toHaveLength(1);
    expect(link.posts.at(-1)?.threadTs).toBe(msg.ts);
  });

  test("a move from the terminal Assistant is never held", async () => {
    const out = await runMove(
      store,
      engine.desk,
      "stop",
      { task: taskRef(task.id) },
      "assistant",
    );
    expect(out.result).toContain("stopped");
    expect(pendingConfirms(store)).toHaveLength(0);
  });
});

describe("notifications", () => {
  async function on(when: NotifyWhen[]) {
    testConfig().update((c) => ({
      ...c,
      remote: { ...remoteConfig.of(c), notify: when },
    }));
    await remote.tick();
  }

  test("a coding agent finishing, and one waiting, are posted once, each top-level in its task's own thread", async () => {
    const coding = store.createTask({
      title: "fix login",
      kind: Kind.coding,
      channel: "owner",
    });
    const chat = store.createTask({
      title: "answer Ruth",
      kind: Kind.general,
      channel: "owner",
    });
    await on(["finished", "waiting"]);
    expect(link.posts).toHaveLength(0);

    store.updateTask(coding.id, { agent_state: AgentState.ready });
    store.updateTask(chat.id, { agent_state: AgentState.ready });
    await remote.tick();
    const ref = taskRef(coding.id);
    expect(link.posts.map((p) => p.text)).toEqual([
      `${REPLY_MARK} ${ref} finished: fix login`,
    ]);
    expect(link.posts[0]?.threadTs).toBeUndefined();

    store.updateTask(chat.id, {
      agent_state: AgentState.waiting,
      agent_says: "Send it as is?",
    });
    await remote.tick();
    expect(link.posts.at(-1)?.text).toBe(
      `${REPLY_MARK} ${taskRef(chat.id)} is waiting for you: answer Ruth\n> Send it as is?`,
    );
    expect(link.posts.at(-1)?.threadTs).toBeUndefined();
    await remote.tick();
    expect(link.posts).toHaveLength(2);

    // The coding task's next news goes in its thread, shown in the
    // conversation too.
    const finishedTs = link.posts[0]!.ts!;
    store.updateTask(coding.id, {
      agent_state: AgentState.waiting,
      agent_says: "Squash?",
    });
    await remote.tick();
    expect(link.posts.at(-1)).toMatchObject({
      threadTs: finishedTs,
      broadcast: true,
      text: `${REPLY_MARK} ${ref} is waiting for you: fix login\n> Squash?`,
    });
    expect(link.queries.at(-1)?.threads).toContain(finishedTs);
  });

  test("a reply in a chat task's thread goes to its agent, and its answer comes back there", async () => {
    const chat = store.createTask({
      title: "answer Ruth",
      kind: Kind.general,
      channel: "owner",
    });
    await on(["waiting"]);
    store.updateTask(chat.id, {
      agent_state: AgentState.waiting,
      agent_says: "Send it as is?",
    });
    await remote.tick();
    const thread = link.posts.at(-1)!.ts!;

    store.updateTask(chat.id, { agent_state: AgentState.ready });
    await remote.tick();
    // The agent's answer ends on a question, so it waits again.
    useBrain(async (call) => ({
      text: "",
      structured: {
        about: "answer Ruth",
        did: "Sent it.",
        next: "Tell Ruth's team too?",
        state: "asking",
      },
      sessionId: call.sessionId ?? call.resume ?? null,
      durationMs: 1,
      isError: false,
    }));
    const before = link.posts.length;
    link.messages = [owner("yes, send it", { threadTs: thread })];
    await remote.tick();
    const said = store
      .turnsForTask(chat.id)
      .findLast((t) => t.role === TurnRole.you);
    expect(said).toMatchObject({ body: "yes, send it", author: SLACK_AUTHOR });
    // Home heard nothing.
    expect(
      store
        .turnsForTask(store.homeTask().id)
        .some((t) => t.body.includes("yes, send it")),
    ).toBe(false);

    await settled(chat.id);
    await remote.tick();
    expect(store.getTask(chat.id)?.agent_state).toBe(AgentState.waiting);
    // The answer alone: not also a "waiting" notice.
    const after = link.posts.slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]?.threadTs).toBe(thread);
    expect(after[0]?.text).toContain("Sent it.");
  });

  test("a reply in a closed task's thread goes to Home, naming the task", async () => {
    const coding = store.createTask({
      title: "fix login",
      kind: Kind.coding,
      channel: "owner",
    });
    await on(["finished"]);
    store.updateTask(coding.id, {
      agent_state: AgentState.ready,
      status: TaskStatus.done,
      closed_by: "agent",
    });
    await remote.tick();
    const thread = link.posts.at(-1)!.ts!;
    link.messages = [owner("what changed?", { threadTs: thread })];
    await remote.tick();
    const said = store
      .turnsForTask(store.homeTask().id)
      .findLast((t) => t.role === TurnRole.you);
    expect(said?.body).toBe(`(About ${taskRef(coding.id)}) what changed?`);
  });

  describe("a reply in a coding task's thread", () => {
    let coding: ReturnType<Store["createTask"]>;
    let told: boolean;
    let codingRemote: Remote;

    beforeEach(async () => {
      coding = store.createTask({
        title: "fix login",
        kind: Kind.coding,
        channel: "owner",
      });
      told = true;
      // The tmux driver's say, without tmux: the line is kept, and sent
      // when a window is there.
      codingRemote = new Remote({
        store,
        link,
        config: testConfig(),
        say: async (id, text, author) => {
          store.addTurn({
            taskId: id,
            role: TurnRole.you,
            author,
            body: text,
            pending: !told,
          });
          return told;
        },
        wake: () => undefined,
        runMove: () => Promise.resolve({ ok: true, result: "" }),
      });
      await on(["finished"]);
      store.updateTask(coding.id, { agent_state: AgentState.ready });
      await codingRemote.tick();
    });

    test("with no agent running says the line waits for its start", async () => {
      told = false;
      const thread = link.posts.at(-1)!.ts!;
      link.messages = [owner("also fix logout", { threadTs: thread })];
      await codingRemote.tick();
      expect(link.posts.at(-1)).toMatchObject({
        threadTs: thread,
        text: `${REPLY_MARK} ${taskRef(coding.id)}'s agent is not running: your line waits in its chat until it starts.`,
      });
      expect(store.pendingTurns(coding.id).map((t) => t.body)).toEqual([
        "also fix logout",
      ]);
    });

    test("is answered with what the agent said when its turn ended", async () => {
      const thread = link.posts.at(-1)!.ts!;
      const transcript = `${process.env.TMPDIR}/remote-transcript.jsonl`;
      await Bun.write(
        transcript,
        `${JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "**Fixed** logout too." }],
          },
        })}\n`,
      );
      const session = store.createSession({
        id: "s-coding",
        taskId: coding.id,
        kind: SessionKind.tmux,
        cwd: "/tmp",
        startedBy: "owner",
      });
      store.updateSession(session.id, { transcript_path: transcript });
      link.messages = [owner("also fix logout", { threadTs: thread })];
      await codingRemote.tick();
      // Nothing from the agent since the line: no answer yet.
      const posts = link.posts.length;
      await codingRemote.tick();
      expect(link.posts).toHaveLength(posts);

      // A hook after the line: its turn runs.
      advanceClock(60_000);
      store.updateTask(coding.id, { agent_state: AgentState.working });
      store.updateSession(session.id, { state: AgentState.working });
      await codingRemote.tick();
      expect(link.posts).toHaveLength(posts);

      store.updateTask(coding.id, { agent_state: AgentState.idle });
      await codingRemote.tick();
      expect(link.posts.at(-1)).toMatchObject({
        threadTs: thread,
        text: `${REPLY_MARK} *Fixed* logout too.`,
      });
      await codingRemote.tick();
      expect(link.posts).toHaveLength(posts + 1);
    });
  });

  test("a review waiting on a task's PR, and its checks failing, are posted once", async () => {
    const t = store.createTask({
      title: "ship it",
      kind: Kind.coding,
      channel: "owner",
    });
    const url = "https://github.com/acme/app/pull/4";
    const key = "github:acme/app#4";
    store.addEdge(t.id, EdgeKind.worksOn, url, "agent");
    const read = (checks: PrChecks) =>
      store.setPrStatus({
        subject_key: key,
        repo: "acme/app",
        number: 4,
        url,
        state: PrState.open,
        checks,
        review: PrReview.changes,
        mergeable: PrMergeable.clean,
        queue: PrQueue.none,
        queue_position: null,
        queue_reason: null,
        fetched_at: NOW.toISOString(),
        error: null,
        merge_state: "blocked",
      });
    read(PrChecks.pass);
    await on(["feedback", "checks"]);
    expect(link.posts).toHaveLength(0);

    read(PrChecks.fail);
    await remote.tick();
    const ref = taskRef(t.id);
    expect(link.posts.map((p) => p.text)).toEqual([
      `${REPLY_MARK} ${ref} checks failing on app#4: ship it`,
    ]);

    store.setPrReviews(
      { repo: "acme/app", number: 4, key },
      reviewNodes(
        [
          {
            id: 1,
            state: "CHANGES_REQUESTED",
            body: "Needs a test.",
            submittedAt: NOW.toISOString(),
            author: "octo",
            bot: false,
            commit: "abc",
            comments: 0,
          },
        ],
        [],
        {
          since: "2000-01-01T00:00:00Z",
          headAt: null,
          me: new Set(["me"]),
          ignoreBots: new Set(),
        },
      ),
      NOW.toISOString(),
    );
    await remote.tick();
    expect(link.posts.at(-1)).toMatchObject({
      threadTs: link.posts[0]!.ts,
      broadcast: true,
      text: `${REPLY_MARK} ${ref} has feedback on its PR (changes requested): ship it`,
    });
    await remote.tick();
    expect(link.posts).toHaveLength(2);
  });

  test("turning PR news on takes stock first: what already waits is not posted", async () => {
    const t = store.createTask({
      title: "ship it",
      kind: Kind.coding,
      channel: "owner",
    });
    const url = "https://github.com/acme/app/pull/4";
    store.addEdge(t.id, EdgeKind.worksOn, url, "agent");
    store.setPrStatus({
      subject_key: "github:acme/app#4",
      repo: "acme/app",
      number: 4,
      url,
      state: PrState.open,
      checks: PrChecks.fail,
      review: PrReview.required,
      mergeable: PrMergeable.clean,
      queue: PrQueue.none,
      queue_position: null,
      queue_reason: null,
      fetched_at: NOW.toISOString(),
      error: null,
    });
    await on(["finished"]);
    await remote.tick();
    await on(["finished", "checks"]);
    await remote.tick();
    expect(link.posts).toHaveLength(0);
  });

  test("PR news: only new, only open tasks, nothing on a look from before PRs were watched", () => {
    const t = store.createTask({
      title: "ship it",
      kind: Kind.coding,
      channel: "owner",
    });
    const task = store.getTask(t.id)!;
    const all: NotifyWhen[] = ["feedback", "checks"];
    const now = { a: "idle", f: "review submitted", c: ["app#4", "app#5"] };
    expect(prNotifications(task, { a: "idle" }, now, all)).toEqual([]);
    expect(
      prNotifications(task, { a: "idle", f: "", c: ["app#4"] }, now, all),
    ).toEqual([
      `${REPLY_MARK} ${taskRef(t.id)} has feedback on its PR (review submitted): ship it`,
      `${REPLY_MARK} ${taskRef(t.id)} checks failing on app#5: ship it`,
    ]);
    expect(prNotifications(task, now, now, all)).toEqual([]);
    expect(
      prNotifications(task, { a: "idle", f: "", c: [] }, now, ["checks"]),
    ).toEqual([
      `${REPLY_MARK} ${taskRef(t.id)} checks failing on app#4, app#5: ship it`,
    ]);
    store.updateTask(t.id, { status: TaskStatus.done, closed_by: "you" });
    expect(
      prNotifications(
        store.getTask(t.id)!,
        { a: "idle", f: "", c: [] },
        now,
        all,
      ),
    ).toEqual([]);
  });

  test("only what was turned on", async () => {
    const coding = store.createTask({
      title: "fix login",
      kind: Kind.coding,
      channel: "owner",
    });
    await on(["waiting"]);
    store.updateTask(coding.id, { agent_state: AgentState.ready });
    await remote.tick();
    expect(link.posts).toHaveLength(0);
  });

  test("work the owner closed is no news", () => {
    const t = store.createTask({
      title: "x",
      kind: Kind.coding,
      channel: "owner",
    });
    store.updateTask(t.id, { status: TaskStatus.done, closed_by: "you" });
    expect(
      notification(store.getTask(t.id)!, AgentState.ready, ["finished"]),
    ).toBeNull();
    store.updateTask(t.id, { closed_by: "agent" });
    expect(
      notification(store.getTask(t.id)!, AgentState.ready, ["finished"]),
    ).toContain("closed itself");
  });
});

describe("what Slack tells the Assistant", () => {
  test("a line from Slack is answered there, and the moves it holds say so", () => {
    const lines = slackAssistant().join("\n");
    expect(lines).toContain("A line from Slack is answered in Slack");
    expect(lines).toContain(`lapses after ${CONFIRM_MINUTES} minutes`);
  });
});
