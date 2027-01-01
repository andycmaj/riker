// GitHub's part of config.json, under "github". Where a repo is checked out
// is core's (repos), and whose review asks count is triage's
// (triage.reviewTeams).

import * as Schema from "effect/Schema";
import { configSection } from "@riker/core/config";
import { REVIEW_BOTS_IGNORED } from "@riker/core/reviews";

const GithubSchema = Schema.Struct({
  enabled: Schema.Boolean.annotate({
    setting: { label: "On", help: "Poll GitHub's notifications." },
  }),
  pollSeconds: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
  ).annotate({
    setting: {
      label: "Poll every (s)",
      help: "How often GitHub's notifications are read.",
    },
  }),
  mergeMethod: Schema.Literals(["merge", "squash", "rebase"]).annotate({
    setting: {
      label: "Merge method",
      help: 'Merge method for "Approve and close" on a pull request.',
    },
  }),
  reviewBotsIgnore: Schema.mutable(Schema.Array(Schema.String)).annotate({
    setting: {
      label: "Bots to ignore",
      help: "Bots (login without [bot]) whose reviews on your PRs are CI or chores, not feedback: they make no review node.",
    },
  }),
  watch: Schema.mutable(Schema.Array(Schema.String)).annotate({
    setting: {
      label: "Watched repos",
      help: 'Repos (owner/repo) whose new issues and issue comments come in even when you take no part in them. They reach triage as reason "watched", which waits in the Inbox unless triage lets it make a task.',
    },
  }),
}).annotate({
  setting: {
    label: "GitHub",
    help: "The GitHub connection.",
    readAtStart: true,
  },
});

export type GithubConfig = typeof GithubSchema.Type;

export const githubConfig = configSection("github", GithubSchema, {
  enabled: true,
  pollSeconds: 120,
  mergeMethod: "squash",
  reviewBotsIgnore: REVIEW_BOTS_IGNORED,
  watch: [],
});
