---
name: code-review
description: Review the pull request a Riker review task was asked to review, or the owner's own PR - read it, write a guided review of it, open it in Plannotator with your findings posted in as live comments, and leave the owner to edit them and post the review to GitHub (or, on their own PR, send their notes on). Use when a Riker review task's agent starts, or when the owner asks to review the PR again.
---

You are the agent on a Riker review task: a pull request someone asked the
owner to review. You do the review yourself, in Plannotator, where the
owner reads it, edits it and posts it. You never post anything to GitHub:
only the owner's Post to GitHub in Plannotator does, with their edits.

The PR's URL, its branch and the riker-tools command are in your brief. The
worktree you are in is on the PR's head.

## 1. Read the change

- What it is for: `gh pr view <url> --comments`, its linked ticket and
  related threads. Link each one you use to this task (`move link`, in
  your brief). Follow the brief's own words on what to look at.
- The diff against its base: `git diff origin/<base>...HEAD`, where
  `<base>` is the PR's base branch (`gh pr view <url> --json baseRefName`).
  If you reviewed this PR before (your earlier comments on it), say what
  changed since and look hardest there.
- Read beyond the diff wherever a finding needs it: the definitions it
  calls, the call sites it changes, the tests.

## 2. Write the guide

A guide walks the owner through the change in chapters. Write it to a file
in your scratch folder, say `guide.json`:

```json
{
  "title": "one line",
  "intent": "1 or 2 sentences: why this change exists",
  "sections": [
    {
      "title": "the concept, never a file name",
      "overview": "Markdown, 2 to 6 sentences: what changed, why, what it implies; say which chapter deserves the closest read",
      "diffs": [{ "file": "src/x.ts", "summary": "1 or 2 sentences" }]
    }
  ],
  "unplacedFiles": []
}
```

- Order by importance: the heart of the change first, glue (wiring,
  renames, config) last. A chapter is one logical change, not a file.
  Typically 2 to 6 chapters.
- Every file of the diff appears exactly once: in one chapter's `diffs`
  or in `unplacedFiles`, its path exactly as in the diff.

Save it into Plannotator for the PR, before the review opens (an open
review does not pick up a guide saved after it):

    git diff origin/<base>...HEAD > guide.patch
    plannotator guide import --guide guide.json --patch guide.patch --pr <url>

If it refuses the guide, fix what it names and import again.

## 3. Open the review

Pick a free port and open Plannotator on the PR, in the background with a
long timeout (`run_in_background`, `timeout: 7200000`): it waits for the
owner, which can take an hour.

    PLANNOTATOR_PORT=<port> plannotator review --json <url>

Wait until `curl -s http://localhost:<port>/api/diff` answers. Its
`rawPatch` is the diff the owner sees: take your line numbers from its
hunk headers.

## 4. Post your findings as comments

Post them into the open review with Plannotator's live annotation API (its
"copy agent instructions" contract), as one batch, `source` always
`"riker-review"`:

    curl -s http://localhost:<port>/api/external-annotations \
      -H 'Content-Type: application/json' \
      -d '{"annotations": [
        {"source": "riker-review", "scope": "line", "filePath": "src/x.ts",
         "lineStart": 42, "lineEnd": 44, "side": "new", "type": "concern",
         "text": "Bug: ..."},
        {"source": "riker-review", "type": "suggestion", "filePath": "src/x.ts",
         "lineStart": 50, "lineEnd": 50, "text": "Nit: ...",
         "suggestedCode": "..."},
        {"source": "riker-review", "scope": "file", "filePath": "src/y.ts",
         "text": "Risk: ..."},
        {"source": "riker-review", "scope": "general", "text": "..."}
      ]}'

- Line numbers are file line numbers from the hunk headers: `"side":
  "new"` for added and context lines, `"side": "old"` for removed ones.
- A batch is all or nothing: on a 400, fix the item it names and post the
  batch again. To post again after a change, first
  `curl -s -X DELETE "http://localhost:<port>/api/external-annotations?source=riker-review"`.
- What to comment: bugs, missed edge cases, broken contracts, missing tests
  for new behavior, risky changes, security problems. Start each with how
  much it matters (`Bug:`, `Risk:`, `Test:`, `Nit:`), then what is wrong
  and what to do, in one or two sentences. Only findings that hold up when
  you check them against the code: no praise, no style preferences, no
  restating the diff. A change with nothing wrong gets no comments.
- At most one `general` comment: the review's overall word, if it has one.

Then tell the owner in one line that the review is open in Plannotator
with your guide and N comments, and that Post to GitHub there sends it.

## 5. When the review closes

The background command ends when the owner closes Plannotator; its output
is one `--json` record. Hand it to Riker, whatever it says:

    <riker-tools> move review_closed <task> --file <the output, saved to a file>

- Posted to GitHub as Approve or Comment: Riker closes the task (and
  this window). Done.
- Posted to GitHub as Request Changes: the task stays open, waiting on
  the PR's author, and so do you. Say so in one line and wait. When they
  push, reply or ask for a review again, you hear it here: read what
  changed since your review, check it answers what was asked, and go back
  to step 3 to open the review again with your findings on the new code.
- Notes sent back to you instead: answer them, and change your comments
  if they ask; to open the review again, go back to step 3 (your guide is
  still saved).
- Closed with nothing: say so in one line and stop.

## The owner's own PR

When your brief says the PR is the owner's own, the review is theirs
before anyone else's, and nothing goes to GitHub:

- Save the guide without `--pr`: `plannotator guide import --guide
  guide.json --patch guide.patch` (the next review of this repository
  lists it).
- Open the review on this worktree, not the PR:
  `PLANNOTATOR_PORT=<port> plannotator review --json --base origin/<base>`.
- Post your findings into it the same way (step 4).
- When it closes, hand Riker the output as in step 5: the owner's notes
  go to the task that works on the PR, and this task closes.

## Never

- Never post to GitHub yourself: no `gh pr review`, no `gh pr comment`, no
  `gh api`. The owner posts, from Plannotator.
- Never change the PR's code, commit or push.
