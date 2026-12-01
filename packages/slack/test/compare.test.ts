import { describe, expect, test } from "bun:test";
import { diffPolls, since } from "../src/compare";
import { rawToNewMessage, type RawSlack } from "../src/shared";

const msg = (over: Partial<RawSlack> = {}) =>
  rawToNewMessage({
    channel: "D1",
    where: "DM with Ruth",
    dm: true,
    ts: "1764500000.000100",
    author: "U1",
    authorName: "Ruth",
    text: "hi",
    url: null,
    fromMe: false,
    ...over,
  });

describe("diffPolls", () => {
  test("the same messages, worded differently, agree", () => {
    const diff = diffPolls(
      [msg({ text: "hi <@U9>", where: "DM with Ruth" })],
      [msg({ text: "hi @andy", where: "DM with Ruth Ng" })],
    );
    expect(diff).toEqual({ both: 1, onlyA: [], onlyB: [], differ: [] });
  });

  test("a message one side missed is named by its id", () => {
    const later = msg({ ts: "1764500100.000200" });
    const diff = diffPolls([msg(), later], [msg()]);
    expect(diff.onlyA).toEqual([later.externalId]);
    expect(diff.onlyB).toEqual([]);
  });

  test("a different thread, side or mention flag is a difference", () => {
    const diff = diffPolls(
      [msg({ mentionsMe: true, threadTs: "1764400000.000000" })],
      [msg({ fromMe: true })],
    );
    expect(diff.both).toBe(1);
    expect(diff.differ).toHaveLength(1);
    expect(diff.differ[0]).toContain("fromMe false vs true");
    expect(diff.differ[0]).toContain("mention true vs false");
    expect(diff.differ[0]).toContain("thread ");
  });
});

describe("since", () => {
  test("keeps messages at or after the ts", () => {
    const early = msg({ ts: "1764400000.000000" });
    const late = msg({ ts: "1764500000.000100" });
    expect(since([early, late], 1764500000)).toEqual([late]);
  });
});
