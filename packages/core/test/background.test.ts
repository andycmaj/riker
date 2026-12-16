import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkBackground,
  claudePids,
  shellCounts,
  type BackgroundSource,
  type Proc,
} from "../src/background";
import { handleHook } from "../src/hooks";
import { Lane, laneOf, LANE_META } from "../src/lanes";
import { RAIL_FILTERS } from "../src/rail";
import type { Store } from "../src/store";
import { AgentState, Kind, SessionKind } from "../src/types";
import { freshHome } from "./support/helpers";

let store: Store;

const CLAUDE = 4242;
const shell = (pid: number, cmd: string): Proc => ({
  pid,
  ppid: CLAUDE,
  args: `/usr/bin/zsh -c source /home/me/.claude/shell-snapshots/snapshot-zsh-1-abc.sh 2>/dev/null || true && eval '${cmd}'`,
});
// Claude's other children: an MCP server is not a background task.
const mcp: Proc = {
  pid: 9000,
  ppid: CLAUDE,
  args: "/home/me/.venv/bin/python -m link_mcp",
};

function source(procs: Proc[]): BackgroundSource {
  return {
    claudePids: () => new Map([["s1", CLAUDE]]),
    processes: () => procs,
  };
}

function agent(state: AgentState) {
  const t = store.createTask({
    title: "t",
    kind: Kind.coding,
    channel: "owner",
  });
  store.createSession({
    id: "s1",
    taskId: t.id,
    kind: SessionKind.tmux,
    cwd: "/tmp",
    startedBy: "riker",
  });
  store.updateTask(t.id, { agent_state: state });
  return t.id;
}

const lane = (id: number) =>
  laneOf(store.getTask(id)!, { hasPendingAction: false });

describe("idle agent waiting on a background process", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("only claude's shells count, per parent", () => {
    const other: Proc = { ...shell(7, "sleep 9"), ppid: 1 };
    expect([
      ...shellCounts([shell(5, "bun test"), shell(6, "tail -f x"), mcp, other]),
    ]).toEqual([
      [CLAUDE, 2],
      [1, 1],
    ]);
  });

  test("an idle agent with a background shell is waiting on background", () => {
    const id = agent(AgentState.idle);
    expect(checkBackground(store, source([mcp, shell(5, "bun test")]))).toEqual(
      [id],
    );
    const task = store.getTask(id)!;
    expect(task.agent_state).toBe(AgentState.idle);
    expect(task.agent_background).toBe(1);
    expect(lane(id)).toBe(Lane.background);
    expect(LANE_META[Lane.background].word).toBe("agent waiting on background");
    // The idle pill still holds it.
    const idlePill = RAIL_FILTERS.find((f) => f.filter === "idle")!;
    expect(idlePill.lanes).toContain(Lane.background);
    expect(idlePill.lanes).toContain(Lane.idle);
  });

  test("an idle agent with nothing running stays plain idle", () => {
    const id = agent(AgentState.idle);
    expect(checkBackground(store, source([mcp]))).toEqual([]);
    expect(store.getTask(id)!.agent_background ?? 0).toBe(0);
    expect(lane(id)).toBe(Lane.idle);
  });

  test("when the shell ends the agent goes back to idle", () => {
    const id = agent(AgentState.idle);
    checkBackground(store, source([shell(5, "bun test")]));
    expect(lane(id)).toBe(Lane.background);
    expect(checkBackground(store, source([mcp]))).toEqual([id]);
    expect(lane(id)).toBe(Lane.idle);
  });

  test("a working agent's shell is its own Bash call, not background", () => {
    const id = agent(AgentState.working);
    checkBackground(store, source([shell(5, "bun test")]));
    expect(store.getTask(id)!.agent_background ?? 0).toBe(0);
    expect(lane(id)).toBe(Lane.working);
  });

  test("a new turn clears it; the stop hook counts again", () => {
    const id = agent(AgentState.idle);
    const env = { taskId: id, sessionId: "s1" };
    checkBackground(store, source([shell(5, "bun test")]));
    handleHook(store, "prompt", {}, env);
    expect(store.getTask(id)!.agent_background).toBe(0);
    expect(lane(id)).toBe(Lane.working);
    handleHook(
      store,
      "stop",
      { last_assistant_message: "Started the watcher." },
      env,
      () => source([shell(5, "bun test"), shell(6, "tail -f log")]),
    );
    expect(store.getTask(id)!.agent_state).toBe(AgentState.idle);
    expect(store.getTask(id)!.agent_background).toBe(2);
    expect(lane(id)).toBe(Lane.background);
    handleHook(store, "stop", { last_assistant_message: "Done." }, env, () =>
      source([]),
    );
    expect(lane(id)).toBe(Lane.idle);
  });

  test("claude's session files give each session's pid", () => {
    const dir = join(process.env.RIKER_HOME!, "claude-sessions");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "1.json"),
      JSON.stringify({ pid: 1, sessionId: "a", status: "idle" }),
    );
    writeFileSync(join(dir, "2.json"), "{half");
    expect([...claudePids(dir)]).toEqual([["a", 1]]);
  });
});
