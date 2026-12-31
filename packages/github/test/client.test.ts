import { beforeEach, describe, expect, test } from "bun:test";
import { GH_GET_TOOL, serveTools } from "@riker/core/agent-tools";
import { Engine } from "@riker/core/engine";
import { linkPr } from "@riker/core/feedback";
import { SendError } from "@riker/core/outbound";
import type { Store } from "@riker/core/store";
import { Kind } from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import * as Effect from "effect/Effect";
import {
  gh,
  GhEmpty,
  GhFailed,
  GhThrottled,
  GithubClient,
  parseIncluded,
  whyNotGettable,
  type GhRaw,
} from "../src/client";
import {
  GhBudget,
  GhTrouble,
  PauseWhy,
  REST_RESERVE,
  SECONDARY_FIRST_MS,
  troubleOf,
  UNKNOWN_RESET_PAUSE_MS,
} from "../src/gate";
import { githubPlugin } from "../src/index";
import { githubSend } from "../src/send";
import { testSeams, useMux } from "@riker/core/test/support/seams";

let store: Store;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

const T0 = 1_800_000_000_000;
const RESET_S = T0 / 1000 + 1800;

function clock() {
  const c = { t: T0, now: () => c.t, random: () => 0 };
  return c;
}

// What `gh api -i` prints: status line, headers, blank line, body.
function http(
  status: number,
  headers: Record<string, string | number>,
  body: unknown,
  stderr = "",
): GhRaw {
  const reason =
    status === 200
      ? "OK"
      : status === 403
        ? "Forbidden"
        : status === 429
          ? "Too Many Requests"
          : "";
  const head = [
    `HTTP/2.0 ${status} ${reason}`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
  ];
  return {
    code: status < 300 ? 0 : 1,
    stdout: `${head.join("\r\n")}\r\n\r\n${typeof body === "string" ? body : JSON.stringify(body)}`,
    stderr,
  };
}

const core = (remaining: number) => ({
  "X-Ratelimit-Resource": "core",
  "X-Ratelimit-Remaining": remaining,
  "X-Ratelimit-Reset": RESET_S,
});
const graphql = (remaining: number) => ({
  "X-Ratelimit-Resource": "graphql",
  "X-Ratelimit-Remaining": remaining,
  "X-Ratelimit-Reset": RESET_S,
});

// A fake gh: each call is answered by the next function in line (the last
// one repeats), and every call is kept.
function fakeGh(...answers: ((args: string[]) => GhRaw)[]) {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return answer(args);
  };
  return { run, calls };
}

async function throttled(p: Promise<unknown>): Promise<GhThrottled> {
  try {
    await p;
  } catch (err) {
    if (err instanceof GhThrottled) {
      return err;
    }
    throw err;
  }
  throw new Error("was not throttled");
}

describe("gh api -i", () => {
  test("status, headers and body", () => {
    const res = parseIncluded(
      http(
        404,
        core(4985),
        { message: "Not Found" },
        "gh: Not Found (HTTP 404)",
      ),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("x-ratelimit-remaining")).toBe("4985");
    expect(JSON.parse(res.body)).toEqual({ message: "Not Found" });
  });

  test("a plain gh command's output is all body", () => {
    expect(
      parseIncluded({ code: 0, stdout: "merged\n", stderr: "" }),
    ).toMatchObject({
      status: null,
      body: "merged\n",
    });
  });
});

describe("a primary rate limit", () => {
  test("REST spent: paused until its reset, and nothing more reaches gh", async () => {
    const c = clock();
    const gh = fakeGh(() =>
      http(403, core(0), { message: "API rate limit exceeded for user ID 1." }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.api("notifications"));
    expect(err.budget).toBe(GhBudget.rest);
    expect(err.pause).toEqual({
      until: RESET_S * 1000,
      why: PauseWhy.rateLimit,
    });
    expect(err.message).toMatch(/^GitHub rate limited until \d+:\d\d$/);
    // No rate_limit call: the headers said it all.
    expect(gh.calls).toHaveLength(1);
    await throttled(client.api("user"));
    await throttled(client.api("user"));
    expect(gh.calls).toHaveLength(1);
    // GraphQL is its own budget.
    expect(client.gate().pause(GhBudget.graphql)).toBeNull();
    c.t = RESET_S * 1000 + 1;
    gh.calls.length = 0;
    await throttled(client.api("user")).catch(() => null);
    expect(gh.calls).toHaveLength(1);
  });

  test("GraphQL spent answers 200 with RATE_LIMITED", async () => {
    const c = clock();
    const gh = fakeGh(() =>
      http(200, graphql(0), {
        errors: [
          {
            type: "RATE_LIMITED",
            message: "API rate limit already exceeded for user ID 1.",
          },
        ],
      }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.graphql("{ viewer { login } }"));
    expect(err.budget).toBe(GhBudget.graphql);
    expect(err.pause.until).toBe(RESET_S * 1000);
    expect(client.gate().pause(GhBudget.rest)).toBeNull();
  });

  test("GraphQL spent answers 200 with type RATE_LIMIT, code graphql_rate_limit", async () => {
    const c = clock();
    // As gh printed it: the answer on stdout, its message on stderr, exit 1.
    const gh = fakeGh(() => ({
      ...http(
        200,
        graphql(0),
        {
          errors: [
            {
              type: "RATE_LIMIT",
              code: "graphql_rate_limit",
              message: "API rate limit already exceeded for user ID 1.",
            },
          ],
        },
        "gh: API rate limit already exceeded for user ID 1.",
      ),
      code: 1,
    }));
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.graphql("{ viewer { login } }"));
    expect(err.pause).toEqual({
      until: RESET_S * 1000,
      why: PauseWhy.rateLimit,
    });
  });

  test("outlives a restart, kept in the store", async () => {
    const c = clock();
    const gh = fakeGh(() =>
      http(429, core(0), { message: "API rate limit exceeded" }),
    );
    await throttled(
      new GithubClient({ run: gh.run, clock: c, store }).api("user"),
    );
    const again = new GithubClient({ run: gh.run, clock: c, store });
    await throttled(again.api("user"));
    expect(gh.calls).toHaveLength(1);
  });

  test("only words, no headers: GraphQL's own headers say when it resets", async () => {
    const c = clock();
    const gh = fakeGh(
      () => ({
        code: 1,
        stdout: "",
        stderr: "GraphQL: API rate limit already exceeded for user ID 1.",
      }),
      // rate_limit's body can say budget is left while GraphQL's headers say 0.
      () => http(200, graphql(0), { data: { rateLimit: { remaining: 0 } } }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(
      client.cli(["pr", "merge", "3", "-R", "a/b", "--squash"]),
    );
    expect(gh.calls[1]?.slice(0, 3)).toEqual(["api", "graphql", "-i"]);
    expect(err.pause).toEqual({
      until: RESET_S * 1000,
      why: PauseWhy.rateLimit,
    });
  });

  test("REST in words only: rate_limit's body when it has no headers", async () => {
    const c = clock();
    const gh = fakeGh(
      () => ({
        code: 1,
        stdout: "",
        stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({
          resources: { core: { remaining: 0, reset: RESET_S } },
        }),
        stderr: "",
      }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    // A REST call whose answer gh did not print with headers.
    const err = await throttled(client.api("user"));
    expect(gh.calls[1]).toEqual(["api", "-i", "rate_limit"]);
    expect(err.pause).toEqual({
      until: RESET_S * 1000,
      why: PauseWhy.rateLimit,
    });
  });

  test("nothing settles it: wait a while, not a minute", async () => {
    const c = clock();
    const gh = fakeGh(
      () => ({ code: 1, stdout: "", stderr: "API rate limit exceeded" }),
      () => ({ code: 1, stdout: "", stderr: "could not resolve host" }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.cli(["issue", "close", "3"]));
    expect(err.pause.until - c.t).toBe(UNKNOWN_RESET_PAUSE_MS);
  });
});

describe("a secondary rate limit", () => {
  test("honors retry-after", async () => {
    const c = clock();
    const gh = fakeGh(() =>
      http(
        403,
        { ...core(4200), "Retry-After": 90 },
        { message: "You have exceeded a secondary rate limit." },
      ),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.api("notifications"));
    expect(err.pause).toEqual({ until: T0 + 90_000, why: PauseWhy.secondary });
    expect(err.message).toMatch(
      /^GitHub secondary rate limit, waiting until \d+:\d\d$/,
    );
    await throttled(client.api("notifications"));
    expect(gh.calls).toHaveLength(1);
  });

  test("without retry-after: a minute, then doubling while it keeps coming back", async () => {
    const c = clock();
    let limited = true;
    const gh = fakeGh(() =>
      limited
        ? http(403, core(4200), {
            message: "You have exceeded a secondary rate limit.",
          })
        : http(200, core(4199), { login: "me" }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const err = await throttled(client.api("user"));
      waits.push(err.pause.until - c.t);
      c.t = err.pause.until;
    }
    expect(waits).toEqual([
      SECONDARY_FIRST_MS,
      2 * SECONDARY_FIRST_MS,
      4 * SECONDARY_FIRST_MS,
    ]);
    // A call that works forgets the strikes.
    limited = false;
    await client.api("user");
    limited = true;
    const err = await throttled(client.api("user"));
    expect(err.pause.until - c.t).toBe(SECONDARY_FIRST_MS);
  });

  test("jitter only adds to the step", async () => {
    const c = { ...clock(), random: () => 1 };
    c.now = () => T0;
    const gh = fakeGh(() =>
      http(429, core(100), { message: "secondary rate limit" }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.api("user"));
    expect(err.pause.until - T0).toBe(SECONDARY_FIRST_MS * 1.25);
  });

  test("only words, budget left: rate_limit makes it secondary", async () => {
    const c = clock();
    const gh = fakeGh(
      () => ({
        code: 1,
        stdout: "",
        stderr: "gh: API rate limit exceeded (HTTP 403)",
      }),
      () =>
        http(200, graphql(4000), { data: { rateLimit: { remaining: 4000 } } }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    const err = await throttled(client.cli(["pr", "review", "3", "--approve"]));
    expect(err.pause).toEqual({
      until: T0 + SECONDARY_FIRST_MS,
      why: PauseWhy.secondary,
    });
  });
});

describe("what is not a rate limit", () => {
  test("an empty GraphQL answer says so, not a JSON parse error", async () => {
    const gh = fakeGh(() => http(200, graphql(4000), ""));
    const client = new GithubClient({ run: gh.run, clock: clock() });
    expect(client.graphql("{ viewer { login } }")).rejects.toThrow(
      "GitHub GraphQL answered empty (HTTP 200, likely a timeout)",
    );
  });

  test("a 403 for a permission is an error, and pauses nothing", async () => {
    const gh = fakeGh(() =>
      http(
        403,
        core(4900),
        { message: "Resource not accessible by integration" },
        "gh: Resource not accessible by integration (HTTP 403)",
      ),
    );
    const client = new GithubClient({ run: gh.run, clock: clock() });
    const err = await client.api("repos/a/b/pulls/1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GhThrottled);
    expect((err as Error).message).toBe(
      "gh: Resource not accessible by integration (HTTP 403)",
    );
    expect(client.gate().pause(GhBudget.rest)).toBeNull();
  });

  test("a GraphQL answer with some errors is still an answer", async () => {
    const gh = fakeGh(() => ({
      ...http(200, graphql(4000), {
        data: { p0: null },
        errors: [{ path: ["p0"], message: "not found" }],
      }),
      code: 1,
    }));
    const client = new GithubClient({ run: gh.run, clock: clock() });
    expect(await client.graphql("{ x }")).toMatchObject({ data: { p0: null } });
  });
});

describe("the reserve", () => {
  test("low REST budget pauses background calls until the reset; the owner's still go", async () => {
    const c = clock();
    const gh = fakeGh(() => http(200, core(REST_RESERVE - 1), {}));
    const client = new GithubClient({ run: gh.run, clock: c });
    await client.api("user");
    expect(client.gate().pause(GhBudget.rest)).toEqual({
      until: RESET_S * 1000,
      why: PauseWhy.reserve,
    });
    const err = await throttled(client.api("notifications"));
    expect(err.message).toMatch(
      /^GitHub rate limit budget low, saving it until \d+:\d\d$/,
    );
    expect(gh.calls).toHaveLength(1);
    await client.api(
      "repos/a/b/issues/3/comments",
      { body: "hi" },
      { owner: true },
    );
    expect(gh.calls).toHaveLength(2);
  });

  test("plenty left pauses nothing", async () => {
    const gh = fakeGh(() => http(200, graphql(4000), { data: {} }));
    const client = new GithubClient({ run: gh.run, clock: clock() });
    await client.graphql("{ x }");
    expect(client.gate().pause(GhBudget.graphql)).toBeNull();
  });
});

describe("a Send while rate limited", () => {
  test("says until when, and never reaches gh", async () => {
    const c = clock();
    const gh = fakeGh(() =>
      http(403, core(0), { message: "API rate limit exceeded" }),
    );
    const client = new GithubClient({ run: gh.run, clock: c });
    await throttled(client.api("user"));
    const err = await githubSend(
      client,
      { type: "github_comment", repo: "a/b", number: 3, body: "lgtm" },
      testConfig().get(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendError);
    expect((err as Error).message).toMatch(
      /^GitHub rate limited until \d+:\d\d$/,
    );
    expect(gh.calls).toHaveLength(1);
  });

  test("a plain failure stays a SendError with gh's words", async () => {
    const gh = fakeGh(() =>
      http(
        422,
        core(4000),
        { message: "Validation Failed" },
        "gh: Validation Failed (HTTP 422)",
      ),
    );
    const client = new GithubClient({ run: gh.run, clock: clock() });
    const err = await githubSend(
      client,
      { type: "github_comment", repo: "a/b", number: 3, body: "" },
      testConfig().get(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendError);
    expect((err as Error).message).toBe("gh: Validation Failed (HTTP 422)");
  });
});

// The whole poll on the real client, with only gh faked.
describe("the poll through the client", () => {
  function prTask(n: number) {
    const t = store.createTask({
      title: `PR ${n}`,
      kind: Kind.coding,
      channel: "github",
      repo: "acme/ledger",
    });
    linkPr(store, t.id, `https://github.com/acme/ledger/pull/${n}`);
    return t;
  }

  function engineWith(run: (args: string[]) => Promise<GhRaw>, c = clock()) {
    const github = githubPlugin({ run, clock: c });
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [github],
    });
    return { engine, github: github.connector, client: github.client, c };
  }

  test("a REST primary limit: the status line says until when, and the next poll asks REST nothing", async () => {
    const gh = fakeGh((args) =>
      args[1] === "graphql"
        ? http(200, graphql(4000), { data: { search: { nodes: [] } } })
        : args[2] === "user"
          ? http(200, core(4000), { login: "me" })
          : http(403, core(0), { message: "API rate limit exceeded" }),
    );
    const rest = () => gh.calls.filter((a) => a[1] !== "graphql").length;
    const { engine, github } = engineWith(gh.run);
    await github.poll();
    expect(engine.status.github.state).toBe("error");
    expect(engine.status.github.detail).toMatch(
      /^rate limited until \d+:\d\d$/,
    );
    expect(gh.calls.some((a) => a.includes("rate_limit"))).toBe(false);
    const asked = rest();
    await github.poll(true);
    expect(rest()).toBe(asked);
  });

  test("a GraphQL secondary limit pauses PR status alone, and says so", async () => {
    prTask(1);
    const gh = fakeGh((args) => {
      if (args[1] === "graphql") {
        return http(
          403,
          { ...graphql(3000), "Retry-After": 120 },
          { message: "You have exceeded a secondary rate limit." },
        );
      }
      if (args[2] === "user") {
        return http(200, core(4000), { login: "me" });
      }
      return http(200, core(4000), []);
    });
    const { engine, github, client, c } = engineWith(gh.run);
    await github.poll();
    expect(engine.status.github.state).toBe("error");
    expect(engine.status.github.detail).toMatch(
      /^up to date · PR status secondary rate limit, waiting until \d+:\d\d$/,
    );
    expect(client.gate().pause(GhBudget.graphql)).toEqual({
      until: c.t + 120_000,
      why: PauseWhy.secondary,
    });
    gh.calls.length = 0;
    await github.poll(true);
    expect(gh.calls.some((a) => a[1] === "graphql")).toBe(false);
    expect(gh.calls.some((a) => a[2]?.startsWith("notifications"))).toBe(true);
  });

  test("REST running low: notifications wait for the reset, and the line says why", async () => {
    const gh = fakeGh(() => http(200, core(REST_RESERVE - 5), []));
    const { engine, github } = engineWith(async (args) =>
      args[2] === "user"
        ? http(200, core(REST_RESERVE - 5), { login: "me" })
        : gh.run(args),
    );
    await github.poll();
    await github.poll();
    expect(engine.status.github.detail).toMatch(
      /^paused until \d+:\d\d \(REST budget low\)$/,
    );
  });
});

describe("an agent's read (gh-get)", () => {
  test("as a served tool: the same GET, and a bad path or a failure is an answer", async () => {
    const gh = fakeGh(
      () => http(200, core(4000), [{ body: "nit" }]),
      () => http(404, core(3999), {}, "gh: Not Found (HTTP 404)"),
    );
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [githubPlugin({ run: gh.run, clock: clock() })],
    });
    const task = store.createTask({
      title: "t",
      kind: Kind.general,
      channel: "manual",
    });
    const get = serveTools(engine.tools, task).find(
      (t) => t.name === GH_GET_TOOL,
    )!;
    expect(await get.call({ path: "repos/a/b/pulls/3/comments" })).toEqual({
      ok: true,
      text: JSON.stringify([{ body: "nit" }]),
    });
    expect(gh.calls[0]).toEqual([
      "api",
      "-i",
      "--method",
      "GET",
      "--",
      "repos/a/b/pulls/3/comments",
    ]);
    expect(await get.call({ path: "graphql" })).toMatchObject({ ok: false });
    expect(gh.calls).toHaveLength(1);
    expect(await get.call({ path: "repos/a/b/pulls/9" })).toEqual({
      ok: false,
      text: "gh: Not Found (HTTP 404)",
    });
  });

  test("is always a GET, with the path after -- so it is never a flag", async () => {
    const gh = fakeGh(() => http(200, core(4000), [{ body: "nit" }]));
    const client = new GithubClient({ run: gh.run, clock: clock() });
    expect(await client.get("repos/a/b/pulls/3/comments")).toBe(
      JSON.stringify([{ body: "nit" }]),
    );
    await client.get("repos/a/b/pulls/3/comments", ".[].body");
    expect(gh.calls).toEqual([
      ["api", "-i", "--method", "GET", "--", "repos/a/b/pulls/3/comments"],
      [
        "api",
        "-i",
        "--method",
        "GET",
        "--jq",
        ".[].body",
        "--",
        "repos/a/b/pulls/3/comments",
      ],
    ]);
  });

  test("waits out the reserve like any background call", async () => {
    const gh = fakeGh(() => http(200, core(REST_RESERVE - 1), {}));
    const client = new GithubClient({ run: gh.run, clock: clock() });
    await client.get("user");
    await throttled(client.get("user"));
    expect(gh.calls).toHaveLength(1);
  });

  test("takes a REST path only: no flag, no space, no GraphQL", () => {
    expect(whyNotGettable("repos/a/b/contents/README.md")).toBeNull();
    expect(whyNotGettable("/repos/a/b/pulls?state=open&per_page=5")).toBeNull();
    expect(whyNotGettable("")).toMatch(/REST path/);
    expect(whyNotGettable("-XPOST")).toMatch(/not a flag/);
    expect(whyNotGettable("--method=POST")).toMatch(/not a flag/);
    expect(whyNotGettable("repos/a/b -f x=1")).toMatch(/no spaces/);
    expect(whyNotGettable("graphql")).toMatch(/GraphQL/);
    expect(whyNotGettable("/graphql")).toMatch(/GraphQL/);
    expect(whyNotGettable("repos/a/graphql-tools")).toBeNull();
  });
});

describe("how a gh call fails", () => {
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("did not fail");
      },
      (err: unknown) => err,
    );

  test("GitHub saying no is GhFailed, in gh's words, with the status", async () => {
    const fake = fakeGh(() =>
      http(
        404,
        core(4000),
        { message: "Not Found" },
        "gh: Not Found (HTTP 404)",
      ),
    );
    const client = new GithubClient({ run: fake.run, clock: clock() });
    const err = await failure(client.api("repos/a/b/pulls/9"));
    expect(err).toBeInstanceOf(GhFailed);
    expect((err as GhFailed).status).toBe(404);
    expect((err as GhFailed).command).toBe("api -i");
    expect((err as GhFailed).message).toBe("gh: Not Found (HTTP 404)");
  });

  test("gh that cannot start is GhFailed with no code", async () => {
    const client = new GithubClient({
      run: () => Promise.reject(new Error("spawn gh ENOENT")),
      clock: clock(),
    });
    const err = await failure(client.api("user"));
    expect(err).toBeInstanceOf(GhFailed);
    expect((err as GhFailed).code).toBeNull();
    expect((err as GhFailed).message).toContain("ENOENT");
  });

  test("an empty GraphQL answer is GhEmpty", async () => {
    const fake = fakeGh(() => http(200, graphql(4000), ""));
    const client = new GithubClient({ run: fake.run, clock: clock() });
    const err = await failure(client.graphql("{ viewer { login } }"));
    expect(err).toBeInstanceOf(GhEmpty);
    expect((err as GhEmpty).message).toContain("likely a timeout");
  });

  test("a rate limit is GhThrottled by its tag, whatever its words", async () => {
    const fake = fakeGh(() => http(403, core(0), { message: "x" }));
    const client = new GithubClient({ run: fake.run, clock: clock() });
    const err = await failure(client.api("user"));
    expect(err).toBeInstanceOf(GhThrottled);
    expect((err as GhThrottled)._tag).toBe("GhThrottled");
    expect(troubleOf(err)).toBe(GhTrouble.rateLimit);
    expect(
      troubleOf(
        new GhFailed({
          command: "api",
          code: 1,
          status: 502,
          stderr: "HTTP 502",
        }),
      ),
    ).toBe(GhTrouble.transient);
    expect(troubleOf(new Error("API rate limit exceeded"))).toBe(
      GhTrouble.rateLimit,
    );
  });

  test("its Effect form puts the failure in the type, for catchTag", async () => {
    const fake = fakeGh(() => http(403, core(0), {}));
    const client = new GithubClient({ run: fake.run, clock: clock() });
    const said = await Effect.runPromise(
      gh(() => client.api("user")).pipe(
        Effect.as("answered"),
        Effect.catchTags({
          GhThrottled: (e) => Effect.succeed(`throttled ${e.budget}`),
          GhFailed: () => Effect.succeed("failed"),
          GhEmpty: () => Effect.succeed("empty"),
        }),
      ),
    );
    expect(said).toBe("throttled core");
  });
});
