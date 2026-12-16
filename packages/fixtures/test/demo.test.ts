import type { Store } from "@riker/core/store";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expireInbox, inboxRows } from "@riker/core/inbox";
import { envName, LEGACY } from "@riker/core/brand";
import { defaultHome } from "@riker/core/paths";
import { config, freshHome } from "@riker/core/test/support/helpers";
import { demoHome, seedDemo } from "../src/demo";

let store: Store;

describe("demo home", () => {
  test("a home you named is the demo's", () => {
    expect(demoHome({ RIKER_HOME: "/tmp/my-demo" })).toBe("/tmp/my-demo");
  });

  test("never Riker's own home: not the real one, not from an agent's window", () => {
    expect(demoHome({})).toContain("riker-demo-");
    expect(demoHome({ RIKER_HOME: defaultHome() })).toContain("riker-demo-");
    expect(demoHome({ RIKER_HOME: `${defaultHome()}/` })).toContain(
      "riker-demo-",
    );
    expect(
      demoHome({ RIKER_HOME: "/tmp/scratch-riker", RIKER: "1" }),
    ).toContain("riker-demo-");
  });
});

describe("a demo run's home", () => {
  const root = join(import.meta.dir, "../../..");
  const HOME_VARS = [envName("HOME"), `${LEGACY.envPrefix}HOME`];

  // A demo run of its own, ending at once; what it printed and its folder.
  function demoRun(env: Record<string, string>) {
    const tmp = mkdtempSync(join(tmpdir(), "riker-demo-run-"));
    const run = Bun.spawnSync(
      [
        "bun",
        "-e",
        `import { installFixture } from "@riker/fixtures/demo";
         installFixture("demo");
         console.log(process.env.RIKER_HOME);
         process.exit(0);`,
      ],
      {
        cwd: root,
        env: { ...withoutHome(process.env), ...env, TMPDIR: tmp },
        stderr: "pipe",
      },
    );
    expect(run.exitCode).toBe(0);
    return { home: run.stdout.toString().trim(), tmp };
  }

  function withoutHome(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && !HOME_VARS.includes(key)) {
        out[key] = value;
      }
    }
    return out;
  }

  test("one Riker made is removed when the run ends", () => {
    const { home, tmp } = demoRun({});
    expect(home.startsWith(join(tmp, "riker-demo-"))).toBe(true);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  }, 20_000);

  test("one you named is kept", () => {
    const named = mkdtempSync(join(tmpdir(), "riker-named-"));
    const { home } = demoRun({ [envName("HOME")]: named });
    expect(home).toBe(named);
    expect(readdirSync(named).length).toBeGreaterThan(0);
  }, 20_000);
});

describe("the demo day's Inbox", () => {
  test("outlives the start's expiry sweep", () => {
    store = freshHome();
    seedDemo(store);
    const before = inboxRows(store).length;
    expect(before).toBeGreaterThan(0);
    expect(expireInbox(store, config())).toEqual({ messages: 0, ideas: 0 });
    expect(inboxRows(store).filter((r) => !r.archived)).toHaveLength(before);
  });
});
