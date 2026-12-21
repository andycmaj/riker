// The owner's open PRs, as GitHub's search lists them, for the rail's PR
// lens (core/my-prs.ts): one GraphQL query a poll. Each PR's read goes to
// pr_status like a task's, so one no task has still shows its CI and
// review state; the list replaces the last one whole. Only what the lens
// shows is asked: no reviews or threads (a task's PR read has those), so
// the query stays a few points for 100 PRs.
//
// A PR from an open task's worktree branch that no open task has is linked
// to that task here (`linkByBranch`): an agent that opened it and never
// ran `riker-tools pr` still has it within a poll, since GitHub sends the
// author no notification for it.

import { upsertSubject } from "@riker/core/edges";
import { linkPr } from "@riker/core/feedback";
import { setMyOpenPrs, type MyPr } from "@riker/core/my-prs";
import { prKey, prUrl } from "@riker/core/pr";
import type { Store } from "@riker/core/store";
import { parseSubject } from "@riker/core/subjects";
import type { GithubClient } from "./client";
import type { GhRemaining } from "./gate";
import {
  flattenPr,
  readPrView,
  type GhPrView,
  type GqlAnswer,
  type GqlPr,
} from "./pr-status";

// GitHub's search answers at most 100 a page; nobody keeps more open.
export const MY_PRS_MAX = 100;

export const MY_PRS_QUERY = `query {
  rateLimit { remaining resetAt }
  search(query: "is:pr is:open author:@me archived:false", type: ISSUE, first: ${MY_PRS_MAX}) {
    nodes { ... on PullRequest {
      number title url createdAt headRefName
      repository { nameWithOwner }
      state isDraft reviewDecision mergeable mergeStateStatus baseRefName
      isInMergeQueue mergeQueueEntry { position state }
      timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes {
        __typename
        ... on AddedToMergeQueueEvent { createdAt }
        ... on RemovedFromMergeQueueEvent { createdAt reason }
      } }
      commits(last: 1) { nodes { commit { committedDate statusCheckRollup { contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { status conclusion }
        ... on StatusContext { state }
      } } } } } }
    } }
  }
}`;

// One search hit, as the query above returns it. Exported so the offline
// simulator builds its answer against it.
export interface GqlMyPr extends GqlPr {
  number?: number;
  title?: string;
  url?: string;
  createdAt?: string;
  headRefName?: string | null;
  repository?: { nameWithOwner?: string } | null;
}

export interface MyPrsAnswer {
  prs: { pr: MyPr; view: GhPrView }[];
  budget: GhRemaining | null;
}

export type MyPrsFetch = () => Promise<MyPrsAnswer>;

export function readMyPrs(answer: GqlAnswer): MyPrsAnswer {
  const data = answer.data;
  if (!data) {
    const said = (answer.errors ?? [])
      .map((e) => e.message)
      .filter(Boolean)
      .join("; ");
    throw new Error(said || "GitHub answered with no data");
  }
  const search = data.search as { nodes?: (GqlMyPr | null)[] } | null;
  const prs: MyPrsAnswer["prs"] = [];
  for (const node of search?.nodes ?? []) {
    const repo = node?.repository?.nameWithOwner;
    if (!node || !repo || typeof node.number !== "number") {
      continue;
    }
    const {
      number,
      title,
      url,
      createdAt,
      headRefName,
      repository: _repository,
      ...rest
    } = node;
    const ref = { repo, number, url: url ?? prUrl(repo, number) };
    prs.push({
      pr: {
        key: prKey(ref),
        ...ref,
        title: title ?? `${repo}#${number}`,
        createdAt: createdAt ?? new Date().toISOString(),
        branch: headRefName ?? null,
      },
      view: flattenPr(rest),
    });
  }
  const budget = data.rateLimit as GhRemaining | null | undefined;
  return { prs, budget: budget ?? null };
}

export function myPrsVia(client: GithubClient): MyPrsFetch {
  return async () => {
    const answer = (await client.graphql(MY_PRS_QUERY)) as GqlAnswer | null;
    if (!answer) {
      throw new Error("GitHub answered with nothing");
    }
    return readMyPrs(answer);
  };
}

// Lists the owner's open PRs and writes each one's read. A search that
// fails leaves the last list as it was; the caller says why.
export async function refreshMyPrs(
  store: Store,
  fetch: MyPrsFetch,
): Promise<MyPrsAnswer> {
  const got = await fetch();
  const at = new Date().toISOString();
  store.batch(() => {
    for (const { pr, view } of got.prs) {
      const ref = parseSubject(pr.url);
      if (ref) {
        upsertSubject(store.db, ref, at, pr.title);
      }
      store.setPrStatus({
        subject_key: pr.key,
        repo: pr.repo,
        number: pr.number,
        url: pr.url,
        ...readPrView(view),
        fetched_at: at,
        error: null,
      });
    }
    for (const { pr } of got.prs) {
      linkByBranch(store, pr);
    }
    setMyOpenPrs(
      store,
      got.prs.map((p) => p.pr),
      at,
    );
  });
  return got;
}

function linkByBranch(store: Store, pr: MyPr): void {
  if (!pr.branch || store.openTaskWith(pr.key)) {
    return;
  }
  const task = store.openTaskForBranch(pr.repo, pr.branch);
  if (task) {
    linkPr(store, task.id, pr.url, "github");
  }
}
