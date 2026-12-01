import { describe, expect, test } from "bun:test";
import {
  githubItem,
  parseSubject,
  subjectKey,
  SubjectType,
} from "../src/subjects";

// Every spelling a source has of one thing, beside the one key it folds to.
const SPELLINGS: [input: string, key: string | null][] = [
  // GitHub PRs, issues and repos.
  ["github:andycmaj/riker#84", "github:andycmaj/riker#84"],
  ["github:AndyCMaj/Riker#84", "github:andycmaj/riker#84"],
  ["https://github.com/andycmaj/riker/pull/84", "github:andycmaj/riker#84"],
  ["https://github.com/andycmaj/riker/pull/84/", "github:andycmaj/riker#84"],
  [
    "https://github.com/andycmaj/riker/pull/84/files",
    "github:andycmaj/riker#84",
  ],
  [
    "https://github.com/andycmaj/riker/pull/84/files#diff-abc",
    "github:andycmaj/riker#84",
  ],
  [
    "https://github.com/andycmaj/riker/pull/84#issuecomment-1",
    "github:andycmaj/riker#84",
  ],
  [
    "https://github.com/andycmaj/riker/pull/84/commits/abc123",
    "github:andycmaj/riker#84",
  ],
  ["https://www.github.com/AndyCMaj/riker/pull/84", "github:andycmaj/riker#84"],
  ["HTTPS://GITHUB.COM/andycmaj/riker/pull/84", "github:andycmaj/riker#84"],
  ["https://github.com/andycmaj/riker/issues/87", "github:andycmaj/riker#87"],
  ["github:andycmaj/riker:1234567", "github:andycmaj/riker:1234567"],
  ["https://github.com/andycmaj/riker", "github:andycmaj/riker"],
  ["https://github.com/andycmaj/riker/", "github:andycmaj/riker"],
  ["https://github.com/andycmaj/riker.git", "github:andycmaj/riker"],
  ["github:andycmaj/riker", "github:andycmaj/riker"],
  // A file or tree in a repo is a doc, not the repo.
  [
    "https://github.com/andycmaj/riker/blob/main/README.md",
    "url:https://github.com/andycmaj/riker/blob/main/README.md",
  ],
  ["https://github.com/notifications", "url:https://github.com/notifications"],
  // Slack: the thread is the node, its replies fold into it.
  ["slack:C024BE91L:1700000000.000100", "slack:C024BE91L:1700000000.000100"],
  ["slack:D024BE91L:dm", "slack:D024BE91L:dm"],
  [
    "https://acme.slack.com/archives/C024BE91L/p1700000000000100",
    "slack:C024BE91L:1700000000.000100",
  ],
  [
    "https://acme.slack.com/archives/C024BE91L/p1700000099000200?thread_ts=1700000000.000100&cid=C024BE91L",
    "slack:C024BE91L:1700000000.000100",
  ],
  [
    "https://app.slack.com/archives/C024BE91L/p1700000000000100",
    "slack:C024BE91L:1700000000.000100",
  ],
  [
    "https://acme.slack.com/archives/D024BE91L/p1700000000000100",
    "slack:D024BE91L:dm",
  ],
  [
    "https://acme.slack.com/archives/D024BE91L/p1700000099000200?thread_ts=1700000000.000100",
    "slack:D024BE91L:1700000000.000100",
  ],
  [
    "https://acme.slack.com/archives/C024BE91L",
    "url:https://acme.slack.com/archives/C024BE91L",
  ],
  // Notion: any slug, workspace, dashes or opened-over form is one page.
  [
    "https://www.notion.so/acme/Subjects-design-0123456789abcdef0123456789abcdef",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  [
    "https://notion.so/Subjects-design-0123456789ABCDEF0123456789ABCDEF?pvs=4",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  [
    "https://www.notion.so/0123456789abcdef0123456789abcdef",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  [
    "https://acme.notion.site/01234567-89ab-cdef-0123-456789abcdef",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  [
    "https://www.notion.so/acme/Board-ffffffffffffffffffffffffffffffff?p=0123456789abcdef0123456789abcdef",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  [
    "notion:0123456789abcdef0123456789abcdef",
    "notion:0123456789abcdef0123456789abcdef",
  ],
  // Files.
  ["/Users/me/notes/plan.md", "file:/Users/me/notes/plan.md"],
  ["file:///Users/me/notes/plan.md", "file:/Users/me/notes/plan.md"],
  ["file:/Users/me/notes/plan.md", "file:/Users/me/notes/plan.md"],
  ["FILE:///Users/me/notes/plan.md", "file:/Users/me/notes/plan.md"],
  ["file://elsewhere/x.md", null],
  // Anything else on the web.
  [
    "https://docs.google.com/document/d/abc/edit",
    "url:https://docs.google.com/document/d/abc/edit",
  ],
  [
    "HTTPS://Docs.Google.com/document/d/abc/edit/",
    "url:https://docs.google.com/document/d/abc/edit",
  ],
  ["url:https://example.com/a/", "url:https://example.com/a"],
  // Another channel's thread key, and the words old rows carry for a ts.
  ["timer:12", "timer:12"],
  ["slack:C1:two", "slack:C1:two"],
  // Not a Subject.
  ["", null],
  ["  ", null],
  ["riker", null],
  ["ftp://example.com/x", null],
  ["slack:C024BE91L", null],
  // Identities and teams.
  ["github:@Octo", "github:@octo"],
  ["github:@Acme/Reviewers", "github:@acme/reviewers"],
  ["slack:@U02ABC", "slack:@U02ABC"],
  ["slack:@B02ABC", null],
  ["github:@", null],
];

describe("subjectKey", () => {
  for (const [input, key] of SPELLINGS) {
    test(`${input || "(empty)"} is ${key ?? "nothing"}`, () => {
      expect(subjectKey(input)).toBe(key);
    });
  }

  test("a key is its own key", () => {
    for (const [, key] of SPELLINGS) {
      if (key) {
        expect(subjectKey(key)).toBe(key);
      }
    }
  });
});

describe("parseSubject", () => {
  test("a PR URL is a PR that opens on GitHub, its repo as written", () => {
    const ref = parseSubject(
      "https://github.com/AndyCMaj/Riker/pull/84/files",
    )!;
    expect(ref.type).toBe(SubjectType.pr);
    expect(ref.url).toBe("https://github.com/AndyCMaj/Riker/pull/84");
    expect(githubItem(ref)).toEqual({ repo: "AndyCMaj/Riker", number: 84 });
  });

  test("a thread key's number may be a PR or an issue", () => {
    const ref = parseSubject("github:andycmaj/riker#84")!;
    expect(ref.type).toBe(SubjectType.issueOrPr);
    expect(githubItem(ref)).toEqual({ repo: "andycmaj/riker", number: 84 });
  });

  test("an issue is an issue", () => {
    expect(
      parseSubject("https://github.com/andycmaj/riker/issues/87")!.type,
    ).toBe(SubjectType.issue);
  });

  test("a reply's permalink opens its thread's root", () => {
    const ref = parseSubject(
      "https://acme.slack.com/archives/C1/p1700000099000200?thread_ts=1700000000.000100",
    )!;
    expect(ref.type).toBe(SubjectType.thread);
    expect(ref.url).toBe(
      "https://acme.slack.com/archives/C1/p1700000000000100",
    );
  });

  test("a Slack thread key carries no workspace to open", () => {
    expect(parseSubject("slack:C1:1700000000.000100")!.url).toBeNull();
  });
});
