// GitHub's part of config.json, under "github". Where a repo is checked out
// is core's (repos), and whose review asks count is triage's
// (triage.reviewTeams).

import { configSection } from "@riker/core/config";
import { REVIEW_BOTS_IGNORED } from "@riker/core/reviews";

export interface GithubConfig {
  enabled: boolean;
  pollSeconds: number;
  // Merge method for "Approve and close" on a pull request.
  mergeMethod: "merge" | "squash" | "rebase";
  // Bots (login without [bot]) whose reviews on your PRs are CI or chores,
  // not feedback: they make no review node.
  reviewBotsIgnore: string[];
  // Repos (owner/repo) whose new issues and issue comments come in even
  // when you take no part in them: GitHub notifies you only of those you
  // do. They reach triage as reason "watched", which waits in the Inbox
  // unless triage.escalate.github lists it.
  watch: string[];
}

export const githubConfig = configSection<GithubConfig>("github", {
  enabled: true,
  pollSeconds: 120,
  mergeMethod: "squash",
  reviewBotsIgnore: REVIEW_BOTS_IGNORED,
  watch: [],
});
