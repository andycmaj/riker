import { expect, test } from "bun:test";
import { AppServerClient, AppServerError } from "@riker/codex/client";
import { FakeAppServer } from "./support/fake-server";

const INFO = { name: "riker", title: null, version: "0" };

test("initialize asks for the experimental API, then says initialized", async () => {
  const server = new FakeAppServer();
  const client = new AppServerClient(server);
  await client.initialize(INFO);
  expect(server.methods()).toEqual(["initialize", "initialized"]);
  expect(server.paramsOf("initialize")[0]).toEqual({
    clientInfo: INFO,
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  client.close();
});

test("a response finds its request, and an error rejects it", async () => {
  const server = new FakeAppServer()
    .on("thread/start", () => ({ thread: { id: "t1" }, model: "m" }))
    .on("thread/resume", () => {
      throw new Error("no rollout found for thread id t9");
    });
  const client = new AppServerClient(server);
  const [started, resumed] = await Promise.allSettled([
    client.request("thread/start", {}),
    client.request("thread/resume", { threadId: "t9" }),
  ]);
  expect(started).toEqual({
    status: "fulfilled",
    value: { thread: { id: "t1" }, model: "m" },
  });
  expect(resumed.status).toBe("rejected");
  expect((resumed as PromiseRejectedResult).reason.message).toBe(
    "thread/resume: no rollout found for thread id t9",
  );
  client.close();
});

test("notifications reach every listener", async () => {
  const server = new FakeAppServer().on("turn/start", (_p, ctx) => {
    ctx.notify("turn/started", { threadId: "t1" });
    return { turn: { id: "u1" } };
  });
  const client = new AppServerClient(server);
  const seen: string[] = [];
  client.onNotification((method) => seen.push(method));
  await client.request("turn/start", {});
  await Bun.sleep(0);
  expect(seen).toEqual(["turn/started"]);
  client.close();
});

test("the server's own requests go to the handler and back", async () => {
  let answer: unknown;
  const server = new FakeAppServer().on("turn/start", async (_p, ctx) => {
    answer = await ctx.ask("item/commandExecution/requestApproval", {
      command: "ls",
    });
    return {};
  });
  const client = new AppServerClient(server);
  client.setRequestHandler((method, params) => ({
    decision: method.endsWith("requestApproval") && params ? "decline" : "x",
  }));
  await client.request("turn/start", {});
  expect(answer).toMatchObject({ result: { decision: "decline" } });
  client.close();
});

test("a server request with no handler is refused, not left hanging", async () => {
  let answer: unknown;
  const server = new FakeAppServer().on("turn/start", async (_p, ctx) => {
    answer = await ctx.ask("item/tool/call", {});
    return {};
  });
  const client = new AppServerClient(server);
  await client.request("turn/start", {});
  expect(answer).toMatchObject({
    error: { code: -32601, message: "item/tool/call: not served" },
  });
  client.close();
});

test("when the server goes away, waiting requests fail with why", async () => {
  const server = new FakeAppServer().on(
    "turn/start",
    () => new Promise(() => {}),
  );
  const client = new AppServerClient(server);
  const waiting = client.request("turn/start", {});
  server.exit("exited 137: killed");
  await expect(waiting).rejects.toThrow(
    "codex app-server ended: exited 137: killed",
  );
  expect(await client.closed).toBe(
    "codex app-server ended: exited 137: killed",
  );
  await expect(client.request("thread/start", {})).rejects.toBeInstanceOf(
    AppServerError,
  );
});
