import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type RikerConfig } from "../src/config";
import {
  branchTickets,
  findTickets,
  MAX_TICKETS,
  ticketOf,
  ticketReads,
  TicketFrom,
  TicketKind,
} from "../src/tickets";

const NOTION =
  "https://www.notion.so/acme/Export-0123456789abcdef0123456789abcdef";

function granted(general: string[]): RikerConfig {
  return {
    ...DEFAULT_CONFIG,
    capabilities: {
      ...DEFAULT_CONFIG.capabilities,
      grants: { general },
    },
  };
}

describe("a link as a ticket", () => {
  test("a GitHub issue, a Notion page and a Linear issue are tickets", () => {
    expect(
      ticketOf("https://github.com/Acme/api/issues/9", TicketFrom.description),
    ).toEqual({
      kind: TicketKind.issue,
      key: "github:acme/api#9",
      ref: "https://github.com/Acme/api/issues/9",
      from: TicketFrom.description,
    });
    expect(ticketOf(NOTION, TicketFrom.task)?.kind).toBe(TicketKind.notion);
    expect(
      ticketOf(
        "https://linear.app/acme/issue/eng-42/speed-up-export",
        TicketFrom.description,
      ),
    ).toMatchObject({ kind: TicketKind.linear, key: "linear:ENG-42" });
  });

  test("a PR, a doc or any other page is not", () => {
    expect(
      ticketOf("https://github.com/acme/api/pull/9", TicketFrom.task),
    ).toBeNull();
    expect(
      ticketOf("https://docs.google.com/document/d/abc", TicketFrom.task),
    ).toBeNull();
    expect(
      ticketOf("https://linear.app/acme/project/export", TicketFrom.task),
    ).toBeNull();
  });
});

describe("a branch named for its ticket", () => {
  test("GitHub's 123-title and issue-123, on the PR's repo", () => {
    expect(branchTickets("123-fix-login", "acme/api")).toMatchObject([
      { kind: TicketKind.issue, key: "github:acme/api#123" },
    ]);
    expect(branchTickets("erin/issue-77", "acme/api")).toMatchObject([
      { key: "github:acme/api#77", from: TicketFrom.branch },
    ]);
    expect(branchTickets("123-fix-login", null)).toEqual([]);
  });

  test("Linear's eng-42-title, after any who/ in front", () => {
    expect(branchTickets("erin/eng-42-speed-up-export", "acme/api")).toEqual([
      {
        kind: TicketKind.linear,
        key: "linear:ENG-42",
        ref: "ENG-42",
        from: TicketFrom.branch,
      },
    ]);
  });

  test("a review's pr:N, Riker's own refs and a plain name name nothing", () => {
    expect(branchTickets("pr:40", "acme/api")).toEqual([]);
    expect(branchTickets("riker-0435-tickets", "acme/api")).toEqual([]);
    expect(branchTickets("aug-12-old", "acme/api")).toEqual([]);
    expect(branchTickets("speed-up-export", "acme/api")).toEqual([]);
    expect(branchTickets(null, "acme/api")).toEqual([]);
  });
});

describe("every ticket a change names", () => {
  test("once each, without what the PR's read already holds", () => {
    const found = findTickets({
      links: [
        NOTION,
        "https://github.com/acme/api/issues/12",
        "https://docs.google.com/document/d/abc",
      ],
      branch: "12-export",
      repo: "acme/api",
      task: [ticketOf(NOTION, TicketFrom.task)!],
      known: ["github:acme/api#12"],
    });
    expect(found.tickets.map((t) => [t.key, t.from])).toEqual([
      ["notion:0123456789abcdef0123456789abcdef", TicketFrom.description],
    ]);
    expect(found.others).toEqual(["https://docs.google.com/document/d/abc"]);
  });

  test(`at most ${MAX_TICKETS}`, () => {
    const found = findTickets({
      links: Array.from(
        { length: 8 },
        (_, i) => `https://github.com/acme/api/issues/${i + 1}`,
      ),
      task: [],
      known: [],
    });
    expect(found.tickets).toHaveLength(MAX_TICKETS);
  });
});

describe("what the general role may read a ticket with", () => {
  test("a connector's reads only when granted, never its writes", () => {
    expect(ticketReads(TicketKind.notion, granted([]))).toEqual([]);
    expect(ticketReads(TicketKind.linear, granted(["linear.read"]))).toContain(
      "mcp__claude_ai_Linear__get_issue",
    );
    const notion = ticketReads(TicketKind.notion, granted(["notion.write"]));
    expect(notion).toContain("mcp__claude_ai_Notion__notion-fetch");
    expect(notion.some((r) => r.includes("create"))).toBe(false);
  });

  test("a GitHub issue needs no connector", () => {
    expect(ticketReads(TicketKind.issue, granted([]))).toEqual([]);
  });
});
