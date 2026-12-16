// A Code Review task made by hand from a PR row (`t,c`, the `review` move):
// one task per PR, the task it came from left as it was. Someone else's PR
// is held by the review (`reviews`), and a task that worked on it keeps it
// as a link. The owner's own PR stays with the task that works on it (its
// CI, its reviews, its messages); the review only reads it
// (`self_reviews`), and its notes go to that task's agent
// (`selfReviewTarget`).

import { EdgeKind } from "./edges";
import { holdForStart } from "./lifecycle";
import { myOpenPrs } from "./my-prs";
import { myIdentities } from "./people";
import { prUrl, type PrRef } from "./pr";
import { projectRepos } from "./rows";
import { type Store, taskRef } from "./store";
import { githubItem, parseSubject, subjectKey } from "./subjects";
import { Kind, Priority, TaskStatus, type TaskRow } from "./types";

export type ReviewFromPr =
  | { task: TaskRow; made: boolean; own: boolean }
  | { error: string };

// The PR a URL or key names, as GitHub spells it.
export function prRefOf(urlOrKey: string): (PrRef & { key: string }) | null {
  const ref = parseSubject(urlOrKey);
  const item = ref ? githubItem(ref) : null;
  if (!ref || !item) {
    return null;
  }
  return { key: ref.key, ...item, url: prUrl(item.repo, item.number) };
}

// The owner opened it: an account of theirs wrote it, or GitHub's search
// for their open PRs lists it.
export function isMyPr(store: Store, key: string): boolean {
  const mine = new Set(myIdentities(store));
  if (store.prAuthors(key).some((a) => mine.has(a))) {
    return true;
  }
  return myOpenPrs(store).prs.some((p) => p.key === key);
}

const open = (t: TaskRow | null): t is TaskRow =>
  !!t && (t.status === TaskStatus.open || t.status === TaskStatus.later);

// The open Code Review task on this PR already, when one is.
function reviewing(store: Store, key: string, own: boolean): TaskRow | null {
  const kind = own ? EdgeKind.selfReviews : EdgeKind.reviews;
  const tasks = store
    .tasksWithEdge(kind, key)
    .map((id) => store.getTask(id))
    .filter(open);
  return tasks.at(-1) ?? null;
}

// Where a review of the owner's own PR sends its notes: the open task that
// works on the PR, else the task it was made from.
export function selfReviewTarget(
  store: Store,
  review: TaskRow,
): TaskRow | null {
  const edge = store.edgesOfTask(review.id, [EdgeKind.selfReviews]).pop();
  const holder = edge ? store.holderOf(edge.to_key, review.id) : null;
  if (open(holder)) {
    return holder;
  }
  const from = review.from_task_id ? store.getTask(review.from_task_id) : null;
  return from && from.status !== TaskStatus.dropped ? from : null;
}

export function reviewFromPr(
  store: Store,
  urlOrKey: string,
  from: TaskRow | null,
): ReviewFromPr {
  const pr = prRefOf(urlOrKey);
  if (!pr) {
    return { error: `${urlOrKey} is not a pull request` };
  }
  const name = `${pr.repo}#${pr.number}`;
  const own = isMyPr(store, pr.key);
  const had = reviewing(store, pr.key, own);
  if (had) {
    return { task: had, made: false, own };
  }
  const holder = own ? null : store.holderOf(pr.key);
  // Someone else's PR a task works on: the review takes it over, and that
  // task keeps a link to it.
  if (holder?.url && subjectKey(holder.url) === pr.key) {
    return {
      error: `${taskRef(holder.id)} works on ${name} as its own URL: unlink it there first`,
    };
  }
  const title = store.subject(pr.key)?.title ?? myTitle(store, pr.key);
  const task = store.batch(() => {
    if (holder) {
      store.removeEdge(holder.id, EdgeKind.follows, pr.key);
      store.addEdge(holder.id, EdgeKind.refs, pr.url, "owner");
    }
    const made = store.createTask({
      title: `Review ${name}${title ? `: ${title}` : ""}`.slice(0, 120),
      summary: [
        `Review ${own ? "my own PR" : "the PR"} ${name}: ${pr.url}`,
        from ? `Made from ${taskRef(from.id)}: ${from.title}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      kind: Kind.coding,
      priority: from?.priority ?? Priority.important,
      repo: pr.repo,
      branch: `pr:${pr.number}`,
      projectId: from?.project_id ?? repoProject(store, pr.repo),
      fromTaskId: from?.id ?? null,
      channel: "owner",
      triageReason: `you made it a code review from ${from ? taskRef(from.id) : name}`,
    });
    if (own) {
      store.addSelfReview(made.id, pr.url, "owner");
    } else {
      store.addEdge(made.id, EdgeKind.reviews, pr.url, "owner");
    }
    holdForStart(store, made.id);
    return made;
  });
  return { task: store.getTask(task.id) ?? task, made: true, own };
}

function myTitle(store: Store, key: string): string | null {
  return myOpenPrs(store).prs.find((p) => p.key === key)?.title ?? null;
}

// The repo's one project, when it has exactly one.
function repoProject(store: Store, repo: string): number | null {
  const owners = store
    .listProjects()
    .filter((p) => !p.solo && projectRepos(p).includes(repo));
  return owners.length === 1 ? owners[0]!.id : null;
}
