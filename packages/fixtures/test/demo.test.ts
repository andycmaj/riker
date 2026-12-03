import { describe, expect, test } from "bun:test";
import { expireInbox, inboxRows } from "@riker/core/inbox";
import { defaultHome } from "@riker/core/paths";
import { config, freshHome } from "@riker/core/test/support/helpers";
import { demoHome, seedDemo } from "../src/demo";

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

describe("the demo day's Inbox", () => {
  test("outlives the start's expiry sweep", () => {
    freshHome();
    seedDemo();
    const before = inboxRows().length;
    expect(before).toBeGreaterThan(0);
    expect(expireInbox(config())).toEqual({ messages: 0, ideas: 0 });
    expect(inboxRows().filter((r) => !r.archived)).toHaveLength(before);
  });
});
