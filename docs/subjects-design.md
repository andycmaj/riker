# Subjects: external entities as a graph

Status: accepted (decisions below). Stages 0 to 4 are built.

A **Subject** is a thing outside Riker that work is about: a PR, an issue, a
repo, a Slack thread, a Notion page, a doc or artifact, a CI run. Subjects
are nodes. Tasks and projects are nodes too, but they stay in their own
tables. **Edges** are the directed edges between any two of them. Every
Subject has one key, so "a PR is in at most one open task" becomes a rule
of the model and no longer one triage rule among many.

## Today: what already acts like a node or an edge

Riker already keeps a graph. It is spread over seven places, and each one
reads its part in its own way.

| Today | Acts as | Notes |
| --- | --- | --- |
| `messages.thread_key` (`github:o/r#N`, `github:o/r:<notif>`, `slack:<chan>:<ts>`, `slack:<chan>:dm`) | node key | The nearest thing to an identity. It is a string, and it has no row of its own. |
| `messages.external_id` | node key (one message) | It is for dedupe at ingest, not for identity. |
| `documents.ts` `docKey()` | node key (any URL) | Canonical URL: the PR `/files` tab, trailing slashes and case all fold into one key. |
| `tasks.thread_key` | edge task → origin | It also routes replies. |
| `task_threads` | edge task → thread (routes) | It only ever holds PRs today. `ON_THREAD` reads it for routing and dedupe. |
| `task_links` | edge task → URL (does not route) | The meaning hides in the title (`REVIEW_LINK_TITLE` marks a review). |
| `project_links` | edge project → URL | |
| `tasks.url`, `tasks.repo` + `branch` | edge task → PR / repo | `taskPr()` guesses the one PR from five sources, in a set order. |
| `pr_status` (PK `task_id`) | node state (a PR) | **One PR per task** is built into the key. |
| `tasks.merged_at` | node state, kept on the task | This is why a task can be "merged". |
| `task_blockers`, `tasks.from_task_id`, `ideas.made_task_id`, `tasks.goal_id` | task → task / goal edges | These are internal. They stay as they are. |
| `hub` (Knowledge) | none | It has no tie to any Subject. |
| `messages.author` / `author_name`, `search.ts` `Person {channel, handle, name}` | identity (one account on one source) | Per channel only. Nothing knows that a GitHub login and a Slack user are the same human. |
| `tasks.waiting_on` | edge task → person | Free text. |
| `config.triage.reviewTeams`, the gh login compare in `reviewIsYours` | identity (teams, the owner's own) | Stage 4a: the owner's accounts are `person:me`'s identities and their teams `member_of` edges; `reviewTeams` adds teams to watch. |
| LEARNED.md "Your people" | person notes | Prose that nothing can join on. |

Three things follow from this:

- `documents.ts` is already a read-time projection of the graph: one row
  per address (a node) with every owner (an edge). It is the best evidence
  that the model fits.
- Dedupe works through `openTaskForThread` plus `createReview`'s
  one-task-per-PR check. It covers only a PR that triage found as a thread.
  A PR attached as a plain `task_link` is invisible to it.
- `pr_status` has `task_id` as its primary key, so a task can hold only
  one PR's status. That is why a task cannot have several PRs today.

## Proposal

### 1. Identity: one canonical key per Subject

The key is `<source>:<source-specific id>`, lowercase where the source
ignores case. It is a readable string used as the primary key, with no
surrogate id, so logs, briefs and agents can say it. **Where a thread key
exists today, the Subject key is that same string**, so a backfill rewrites
nothing.

| Type | Key | Notes |
| --- | --- | --- |
| PR / issue | `github:owner/repo#N` | PRs and issues share GitHub's number space, so `#N` is unique. The type is a field. This is the same as today's thread key. |
| Repo | `github:owner/repo` | |
| CI run | `github:owner/repo/run/<id>` | Later. |
| Slack thread | `slack:<channel>:<root ts>` | A thread is its root message. A permalink to a reply (`?thread_ts=`) maps to the thread. |
| Slack DM | `slack:<channel>:dm` | Same as today. |
| Notion page | `notion:<32-hex page id>` | Taken from any slug-id URL form. |
| Other URL | `url:<docKey>` | Uses today's `docKey()`. Google Docs, claude.ai artifacts and the rest live here until they earn a source. |
| File | `file:<abs path>` | |
| GitHub identity | `github:@login` | `@` keeps it apart from `github:owner/repo`. Lowercased. |
| GitHub team | `github:@org/team` | |
| Slack identity | `slack:@<user id>` | Keyed by the `U…` id, never the display name, which changes. |
| Notion identity | `notion:@<user id>` | Later. |

There is one door, `core/subjects.ts` `subjectKey(urlOrThreadKey)`. Each
source plugin adds its own parser (below). `docKey()` and `taskPr()` call
it. A table test holds the URL spellings each source has.

### 2. Node types and fields

```
subjects
  key          TEXT PRIMARY KEY      -- github:owner/repo#12
  source       TEXT NOT NULL         -- github | slack | notion | url | file
  type         TEXT NOT NULL         -- pr | issue | repo | thread | dm | page | doc | file | run
  title        TEXT                  -- as last seen or given; never fetched for url:/file:
  url          TEXT                  -- what "open" opens
  state        TEXT                  -- the one word a row shows: open/draft/merged/closed, resolved...
  meta         TEXT NOT NULL DEFAULT '{}'
               CHECK (json_valid(meta))    -- per-type extras (author, base, channel name)
  first_seen   TEXT NOT NULL
  fetched_at   TEXT                  -- null: never read from its source
  error        TEXT                  -- last read failed (stale mark, like pr_status.error)
```

Status that has a shape of its own stays in typed side tables keyed by
Subject. `pr_status` is re-keyed to `subject_key` (checks, review,
mergeable, queue, base). That re-key is the change that allows several PRs
per task.

### 2a. People: one human, many identities

People are modeled at two levels:

- An **identity** is a Subject (`type: identity | team`). It is one account
  on one source: `github:@octo`, `slack:@U02ABC`. Sources create identities
  for free at ingest from what they already read (message authors, PR
  authors, requested reviewers, reviewers). Each identity keeps its source's
  display name in `title`.
- A **person** is a human. Like tasks and projects, a person is Riker's
  own node, not a source's, so it has its own small table and the endpoint
  `person:<id>`:

```
people
  id      INTEGER PRIMARY KEY
  name    TEXT NOT NULL          -- what Riker calls them
  me      INTEGER NOT NULL DEFAULT 0   -- exactly one row: the owner
  note    TEXT NOT NULL DEFAULT ''     -- who they are to the owner
  created_at TEXT NOT NULL
```

An identity joins a person through an `identity_of` edge
(`github:@octo → person:7`). A person can have any number of identities,
and an identity belongs to at most one person. So a path such as
`task → works_on → PR → authored_by → github:@octo → identity_of → person:7`
is an ordinary walk of the graph, and from `person:7` you reach
`slack:@U02ABC` and that person's Slack threads.

**Linking is deterministic. No model ever decides it.** Fixed rules in
code (`core/people.ts`) run at ingest and on a clock, and each rule is
either exact or fuzzy:

- **Exact** rules confirm by themselves (`by: rule:<name>`, the evidence
  kept on the edge). Examples: a source states the tie outright, as in a
  Slack profile field that holds the GitHub login, or the same verified
  email on both accounts. The owner's own identities come from the gh login
  and the Slack self id.
- **Fuzzy** rules only suggest (`state: suggested`). Examples: the same
  display name on two sources, or a Slack DM that links a PR the GitHub
  identity authored. Each suggestion becomes one proposal on a `kind:
  system` task, following the doc proposals in `core/proposals.ts`. The
  owner accepts or rejects it there. Accepting confirms the edge
  (`by: owner`). Rejecting keeps a `not_identity_of` edge, so the same rule
  never suggests that pair again.

Readers ignore suggested edges. An agent or the Assistant can neither
suggest nor confirm, and no move verb writes `identity_of`. Merging two
humans by mistake puts one person's PRs on the other's name, which costs
more than a missed merge. So everything fuzzy waits for the owner.

The owner is a person with `me = 1`. Their gh login and Slack self id
become `identity_of → person:me`, so checks like "is this review asked of
me" read the graph and stop comparing config strings.

### 3. Edges: types and direction

```
edges
  from_key  TEXT NOT NULL    -- task:841 | project:3 | <subject key>
  kind      TEXT NOT NULL
  to_key    TEXT NOT NULL    -- <subject key>
  by        TEXT NOT NULL    -- triage | owner | agent RIKER-0841 | ingest | github
  note      TEXT             -- "where the review was asked"
  state     TEXT NOT NULL DEFAULT 'confirmed'  -- confirmed | suggested (identity_of)
  evidence  TEXT CHECK (evidence IS NULL OR json_valid(evidence))
                             -- why a rule made it: {"rule":"slack-profile","value":"octo"}
  at        TEXT NOT NULL
  PRIMARY KEY (from_key, kind, to_key)
```

Tasks and projects are endpoints written as `task:<id>` and `project:<id>`.
They do not become Subject rows: the existing tables remain their home.

| kind | from → to | Routes replies? | Exclusive? | Replaces |
| --- | --- | --- | --- | --- |
| `works_on` | task → PR (also repo, branch) | yes | **yes** | `task_threads` PRs, `riker-tools pr`, `tasks.url` for PRs, `pr_status.task_id` |
| `reviews` | task → PR | yes | **yes** | `REVIEW_LINK_TITLE` link + `branch: pr:N` |
| `came_from` | task → subject | yes | no | `tasks.thread_key` (kept as a column for now) |
| `follows` | task → subject | yes | no | `task_threads` non-PR rows, e.g. the Slack thread a review was asked in |
| `refs` | task/project → subject | no | no | `task_links`, `project_links` |
| `mentions` | subject → subject | no | no | new: a Slack thread or PR body that links a PR, ticket or doc |
| `closes` / `tracks` / `stacked_on` | PR → issue / page / PR | no | no | new, read from the PR, later |
| `identity_of` | identity → person | no | **yes** (one person per identity) | new; `state: suggested \| confirmed` |
| `authored_by` | PR / issue / thread / message → identity | no | no | `messages.author`, PR author |
| `review_requested` / `reviewed_by` | PR → identity or team | no | no | what `reviewIsYours` reads at ingest |
| `member_of` | identity → team | no | no | replaces the `reviewTeams` strings when known |
| `waiting_on` / `asked_by` | task → person | no | no | `tasks.waiting_on` text; who a task came from |

Two properties replace ad hoc rules:

- **Routing**: an incoming message goes to the open task that has a routing
  edge to its Subject. `ON_THREAD` becomes one query over `edges`.
- **Exclusivity**: a PR has at most one open task holding it through an
  exclusive edge. One function, `addEdge()`, enforces this for triage, the
  owner and agents alike. When the PR is already held, `addEdge()` returns
  the holding task, and the caller joins that task (triage, a manual review) or tells the agent "held by RIKER-0xxx". SQLite cannot put
  a partial unique index across two tables, so this is checked in code
  inside the write transaction.

### 4. Storage

Both tables go in the same `riker.db`. Each gets `table_versions` triggers,
so the read model invalidates on them. Riker does not need a graph
database: the graph holds thousands of rows, and "what is connected to X"
is a recursive CTE capped at depth 2. Undo: `onTask` snapshots cover the
task's own edges, so an `addEdge` counts as a task change.

### 5. How sources feed it and keep it fresh

There is a new optional `RikerPlugin.subjects: SubjectSource`:

```ts
interface SubjectSource {
  source: string;                       // "github"
  icon: string;                         // glyph for the rail/popups
  parse(urlOrKey: string): SubjectRef | null;   // recognise + canonicalise
  refresh?(keys: string[]): Promise<SubjectUpdate[]>; // on the plugin's clock
  actions: SubjectAction[];             // first slice: [{ name: "open" }]
}
```

- **Ingest**: when a poller inserts a message, the engine upserts the
  message's own Subject (its thread). Later it also adds `mentions` edges
  from `urlsIn(body)`. Both are pure parsing, with no fetch.
- **Refresh**: only the **live set** is refreshed: Subjects with a routing
  or exclusive edge from an open task. GitHub keeps its 25-to-a-query
  GraphQL read, now over PR Subjects instead of tasks. Every other Subject
  shows what was last seen, and that staleness is by design. Notion has no
  poller, and reading it would cost model calls, so Notion Subjects start as
  identity and title only.
- Core never imports a source. A key whose source has no plugin loaded
  still shows and opens, through its `url`.

### 6. How tasks and agents attach and query

- **Moves**: `move link <ref> <url> [--as refs|follows|works_on|reviews]`
  parses the URL into a Subject and relates it. `riker-tools pr <url>` is
  `works_on` and adds a PR without replacing the earlier one. Refusals give
  the reason in words ("held by RIKER-0812").
- **Queries**: `riker-tools subjects [<ref>]` lists a task's Subjects with
  their state. `riker-tools related <url|key>` lists the tasks and Subjects
  connected to a URL or key, up to 2 hops. Triage reads the same
  functions: the `slack review ask` rule asks "does this message's Subject
  mention exactly one PR" in place of re-parsing text.
- **Briefs** get one "Subjects" section (role, key, title, state), which
  replaces the scattered `Link:` lines.
- **Rail**: the PRs a task `works_on` are child rows under the task, each
  with its own PR chip (checks, review, merge queue). Merged moves to the PR
  row. A task is never "merged". Its phase reads the PRs (rollup later).
  Other Subjects open in a popup from the task, with source icon, title,
  state and role, and Enter on a row runs open. Child rows are copies in
  the `@wins` sense: `t<id>/<key>`. They are left out of counts, and
  `rowFor`/`baseKey` handle them.

```
 ▾ RIKER-0841 Subjects as a graph          working
     github:andycmaj/riker#84              ● checks ✓ review …
     github:andycmaj/riker#85              ● merged
 ▸ RIKER-0835 Manual review tasks          idle
```

### 7. The existing link and knowledge features

- **Task and project links** become `refs` edges, and the Docs tab
  (`documents.ts`) becomes a query over `subjects` + `edges`. A
  `DocOwner` *is* an edge, and the "source" column is `kind` + `by`. Docs
  found in messages and notes also become `mentions`. The Docs tab is the
  most natural first consumer.
- **People in LEARNED.md** ("Your people") stays prose the owner writes.
  The doc pass can propose a `people.note` from it, and a brief can quote
  the note of each person on the task's Subjects ("PR by Octo, who owns
  the deploy chart"). Search's `@someone` matches a person across all
  their identities, not one channel's handle.
- **Knowledge** gets an optional `about` edge (`hub:<id>` → Subject) in a
  later stage, so "what do we know about this repo or PR" is a `related`
  query. Knowledge stays free text. Nothing is pulled out of it
  automatically.

## Staged migration

Each stage ships alone and leaves Riker working.

0. **Keys only** (built). Add `core/subjects.ts` with `subjectKey()` and a parser
   per source, plus a table test. `docKey()` and `taskPr()` call it. No
   storage changes.
1. **Tables, backfill, dual write** (built). Create `subjects` and `edges`, and
   backfill them from `tasks.thread_key`, `task_threads`, `task_links`,
   `project_links`, `tasks.url` and `pr_status`. `linkThread`,
   `addTaskLink` and `addProjectLink` also write edges. Readers stay as they
   are. A test checks that the edges match the legacy tables.
2. **Readers switch** (built). Routing, dedupe (`addEdge()` exclusivity), `taskPr`
   and the Docs tab now read edges. Triage's reviews go through `reviewTaskFor(pr)` over
   `addEdge(task, pr, reviews)`, which a manual review builds on.
3. **Several PRs per task** (built). `pr_status` is keyed by Subject. PR child rows
   go on the rail. Merged moves to the PR, and `tasks.merged_at` becomes
   derived. `riker-tools pr` adds a PR.
4. **Mentions and queries** (built). Ingest writes `mentions` edges. Add
   `riker-tools related`/`subjects` and the brief's Subjects section.
4a. **People.** Ingest writes identities and `authored_by`/
   `review_requested` edges, backfilled from `messages`. Add the `people`
   table, `person:me` from the gh login and Slack self id, the exact
   linking rules, fuzzy suggestions as System task proposals, and
   `@person` in search and briefs.
   Identities are cheap and can start writing as early as stage 1. People
   and merging wait for this stage.
5. **Drop the legacy tables** (`task_threads`, `task_links`,
   `project_links`) one release after stage 2 has shown no mismatches.

## First slice

Stages 0 to 3, built for GitHub PRs and as plain URL identity for
everything else. That delivers what the owner asked for (several PRs, across
repos, as tree nodes with their own merge state) and moves dedupe into the
model.

**Cut from the first slice:** mentions extraction, Notion, CI and Slack
refresh, any action besides "open", status rollup, Knowledge edges,
PR → issue/page edges, the `related` query (`subjects` is enough at
first), and people beyond identity rows (no `people` table, no merging).

## As built: stages 0 to 3, and the readers before stage 5

- **Keys** (`core/subjects.ts`): `parseSubject()` and `subjectKey()`. The
  parsers live in core, not in each plugin: a stored key has to resolve
  with its plugin off, and `docKey()`, `taskPr()` and routing are core's.
  `RikerPlugin.subjects` (refresh, icon, actions) waits for stage 4. A
  thread key of any other channel (`timer:<id>`) is a Subject of that
  source, keyed as it is, so every thread routes. The table test is
  `packages/core/test/subjects.test.ts`.
- **One mapping** (`core/edges.ts`): `legacyEdges()` says which edges the
  legacy rows mean. A task's `thread_key` is `came_from`; its `url` is
  `works_on` when it is a PR (`reviews` when a review link names it), else
  `came_from`; a `task_threads` row is `works_on`/`reviews` for a PR, else
  `follows`; a link is `refs` with its title as the edge's note. The
  backfill runs it over every row once at open (`kv` `edges.backfilled`);
  the store runs it over one task or project after each write to those
  rows (`syncEdges`), so the edges always say what the rows say.
  `edgeDrift()` names any disagreement, and a test fails on a write to a
  legacy table outside `store.ts` (`migrate-home.ts` rewrites them, then
  resyncs).
- **Holding** (`store.addEdge()`): the one way a task takes on a Subject.
  It refuses `works_on`/`reviews` to a PR another open task holds and
  returns the holder. Reviewing a PR replaces working on it and takes the
  task's thread rows on it off; working on it takes the review mark off;
  following a PR the task reviews changes nothing. `reviewTaskFor(pr)`
  (`core/pr.ts`) is the join-or-reopen policy triage's reviews use.
  `riker-tools pr` adds a PR and names the holder when refused.
- **Writes are edges first**: `addEdge()`, `removeEdge()` and
  `unlinkSubject()` for a task and `addProjectEdge()`/
  `removeProjectEdge()` for a project write the edges, then the legacy
  rows that say them, one row per Subject (a link said again by another
  spelling takes the new title). Then `settle` runs `edgeDrift()` over
  that one task or project: a disagreement throws under `bun test` and is
  repaired from the rows (and logged) otherwise. Stage 5 deletes the
  mirror and the check. Nothing outside `store.ts` calls a legacy writer;
  a task's own `thread_key` and `url` still reach the edges through
  `syncEdges` (columns, not dropped tables).
- **Readers**: `openTaskForThread`/`lastTaskForThread` (routing),
  `taskPr`/`taskPrs`/`reviewedPr`, the rail's review set and the Docs tab
  read edges. Unlinking takes off every spelling of one Subject.
- **Several PRs**: `pr_status` is keyed by `subject_key` (the migration
  keeps the latest read of a PR two tasks shared), and a read writes the
  Subject's `state`. The GitHub poll reads every PR an open task works on
  or reviews, once each. `tasks.merged_at` stays the mark merge.ts writes:
  with several work PRs, from them alone (decision 2). Two or more work
  PRs are child rows (`t<id>/<PR key>`, copies, never counted); the
  Canvas header and the story reader list them all.
- **The last readers moved**: links are `refs` edges
  (`store.linksForTask`/`linksForProject`, a `LinkRow` with the Subject's
  key and address, the edge's note as its title), read by the project
  docs in briefs, the project doc, undo's snapshot, the session digest,
  info and the TUI; readers compare links by Subject key, never by the
  URL's spelling. The threads a task was given (`store.linkedThreads`,
  for undo and `unlink`) are its `follows`/`works_on` edges but what it
  came from and its own URL. Feedback reads a task's routing edges and
  each Subject's messages by `messages.subject_key` (filled at insert,
  backfilled at open, the thread key itself when no source parses it), so
  GitHub's casing in a thread key no longer hides a message.
  `packages/core/test/edge-readers.test.ts` empties the legacy tables
  under each reader. Only `store.ts`'s own mirror reads them now.

## As built: stage 4

- **Mentions** (`core/edges.ts` `writeMentions`): `store.insertMessage`
  makes the message's thread a Subject (a GitHub PR's title, when the
  source says it, as `NewMessage.subjectTitle`) and, in the same write,
  one `mentions` edge from it to each Subject its text links (`urlsIn`,
  then `parseSubject`): parsing only. A thread naming itself, pictures and
  uploads are left out. One edge per pair; its `evidence` keeps every
  message that said it (`{"messages": [ids]}`) and its time is the first,
  so a reader can ask what one message linked though its DM has linked
  others before. Mentions neither route nor hold, and are not one of the
  kinds the legacy rows mirror, so `edgeDrift` never sees them. Every
  stored message is backfilled once at open (`kv` `mentions.backfilled`).
- **`move link <ref> <url> [--as refs|follows|works_on|reviews]`**: through
  `store.addEdge()` (`desk.link`). `works_on`/`reviews` take a PR, `follows`
  a PR, issue or Slack thread; a held PR is refused naming the holder,
  and a `refs` to one says who holds it. `addEdge` records the parsed URL,
  so a PR known only by a thread key learns it is a PR. `unlink` takes off
  links and followed threads alike (`store.unlinkSubject`); undo covers
  followed threads and the task's URL.
- **Queries**: `store.subjectsOfTask` (each Subject once, with every kind
  the task has to it) and `store.related(urlOrKey, depth = 2)`, a recursive
  CTE walking edges either way through tasks and Subjects alike;
  `store.mentionedBy(messageIds)` reads mentions by their evidence.
  `riker-tools subjects [<ref>]` and `related <url|key>` print them
  (`lookup.ts`), and the read model has `taskSubjects` and `related`.
- **Briefs**: the coding brief, a chat turn's prompt, a task action's
  context and `riker-tools task` carry one `Subjects:` section (kinds, key,
  title, state, and the address when the key does not say it) where the
  `Link:` lines were. Project docs stay as they are.
- **Triage**: `slack review ask` asks `mentionedBy` for the PRs this
  message and the ones it carries linked (`Inbound.carries`); `prLinks`
  is gone.
- **`RikerPlugin.subjects`** is not added: parsing stays in core (a stored
  key must resolve with its plugin off), PR refresh is `pr_status`, and no
  view yet shows a source's icon or runs an action besides open.

## As built: stage 4a

- **Identities** (`core/identities.ts`, no store import): an account is a
  Subject of type `identity` (`github:@login` lowercased, `slack:@U…`),
  a GitHub team one of type `team` (`github:@org/slug`). App logins
  (`dependabot[bot]`), GitHub's stand-in author and Slack bots are no one.
  `store.insertMessage` writes them beside the mentions: the author's
  identity (a Slack one titled with the name it last went by), `authored_by`
  from the thread when the message says who opened it (GitHub's
  `meta.openedBy`, read when the item fetched is the PR or issue itself or
  the PR was read; a Slack thread's root message) and `review_requested`
  from a PR to each login and team `meta.requested` names (`users` beside
  `me` and `teams`). Every stored message is backfilled once at open
  (`kv` `identities.backfilled`).
- **A PR read** (`@riker/github` `pr-status.ts` `prPeople`): the same
  GraphQL batch asks `author`, `latestReviews` and `reviewRequests`
  (still one point for 25 PRs) and `writePrPeople` writes `authored_by`,
  `reviewed_by`, and replaces the PR's `review_requested` with whom it
  asks now.
- **People** (`core/people.ts`, the `people` table: name, note, `me`): a
  person exists once a rule or the owner links an account to one.
  `identity_of` edges keep `by` (`rule:gh-login`, `rule:slack-self`,
  `rule:email`, `owner`) and their evidence. One person per identity, and
  `link` never moves one another person holds; the owner's own accounts
  are the exception, since the source says so.
- **Exact rules**: the gh login (the GitHub connector, once a process) and
  the Slack self id (`auth.test`, on each token poll) are `person:me`. The
  same email on a Slack and a GitHub account links them. Slack's email
  comes from `users.info` (needs `users:read.email`); GitHub's is the
  public profile's, read three a poll only while some Slack account has an
  email to match, so without the scope nothing is fetched and only
  `person:me` links (decision 7). Two people already apart are never
  joined.
- **Fuzzy rule**: the same name on both sources (letters and digits, five
  or more: Slack's name against GitHub's login or profile name) proposes
  the pair on a System task of its own (`doc_proposals`, `doc: People`,
  `source: rule`). `y` links them (`by: owner`); `x` writes
  `not_identity_of` (GitHub to Slack), which every rule respects. A pair is
  asked once. No suggested edge is written: the proposal is the
  suggestion, so readers never see one.
- **Who may write**: the connectors' rules and the owner's `y`. No move
  verb, agent or the Assistant reaches `identity_of`.
- **Teams** (decision 8): the GitHub connector reads `/user/teams` once a
  process into `member_of` edges from the owner's login. `watchedTeams` in
  triage is those teams but `triage.ignoreTeams`, plus
  `triage.reviewTeams`. `reviewIsYours`, `reviewForOthers` and
  `escalation` ask `askedMe`: a requested login that is one of the owner's
  identities in the graph, or the ingest compare (`requested.me`) for rows
  read before logins were kept.
- **Readers**: `related` walks no people edge (`PEOPLE_KINDS`), or one
  author would reach every PR they opened. Search: a message author's
  identity brings its person's name and every name and handle they go by
  (`namesByIdentity`), so `@jane` finds a row through any of her accounts
  and says her name. Briefs (coding, a chat turn, a task action's context,
  `riker-tools task`): `## People on this task` lists who opened, asks or
  reviewed the task's Subjects and who wrote what was filed on it, by
  person, never the owner. `riker-tools people` and `person <who>` read
  them.
- **Not built**: a Slack profile field naming the GitHub login (decision
  7 settled on email alone), merging two people, renaming a
  person or writing their note, and taking an `identity_of` back from the
  TUI.

## Rolling out to other Riker homes

Every home migrates itself the first time any Riker process opens its
`riker.db` (`openDb`): the TUI, a hook or `riker-tools`. Two steps run, in
one transaction each:

- **Edges**: the `subjects` and `edges` tables are made, and filled from
  the legacy rows once (`kv` `edges.backfilled`). This only adds: an older
  Riker ignores the new tables.
- **`pr_status`**: the table is rebuilt, keyed by `subject_key` instead of
  `task_id`. This is the one step an older Riker cannot live with: its
  writes name `task_id` and fail.

What can go wrong, and what covers it:

1. **An old engine against a migrated database.** A hook or `riker-tools`
   from the new version opens the database while the old TUI still runs,
   and the old engine's `pr_status` writes start failing. The cover is to
   quit Riker before upgrading, said in the release notes. A compiled
   binary runs its hooks through itself, so they upgrade with it; a dev
   checkout runs the main checkout's riker-tools, which upgrades on pull.
2. **Old writers after the migration.** An agent session started before
   the upgrade can still call an old `riker-tools pr`, which writes
   `task_threads` with no edge. The cover is a `syncEdges` run at each
   engine start, which makes the edges what the rows say again, with any
   drift it repaired logged.
3. **Going back a version.** After the `pr_status` rebuild, an older Riker
   cannot write PR status. The cover is a copy of `riker.db` taken before
   any migration that is not additive (`riker.db.before-<step>`), named in
   the log and in `riker migrate --check`.
4. **The next time.** A schema version in `kv`: a Riker that finds the
   database newer than itself says so and stops before writing, rather than
   failing write by write.

Releases:

- **N (this slice)**: the two steps above and all four covers. The backup
  is taken before the `pr_status` rebuild (`db.ts` `backupBefore`). The
  heal runs at each engine start and in `riker migrate`
  (`store.healEdges`, its count kept in `kv` `edges.drift`). The schema
  version is `SCHEMA_VERSION` (1). `riker migrate --check` reads all of it
  without writing (`core/db-report.ts`). Release notes: quit Riker,
  upgrade, start.
- **N+1**: the remaining readers move to edges (built), and every home
  starts N+1 with no drift. Its only schema change is additive:
  `messages.subject_key`.
- **N+2 (stage 5)**: the migration backs up, resyncs and checks that drift
  is empty, then drops `task_threads`, `task_links` and `project_links`.
  The schema version moves, so N and N+1 refuse this database instead of
  breaking on it.

## Risks

- **Identity splits**: one entity reached through several URLs (Slack
  permalink forms, Notion slug URLs, PR sub-tabs). A missed spelling makes
  two nodes and quietly breaks dedupe. The table test per source is the
  guard, and an alias table can come later.
- **Repo rename or transfer** changes the key. This is rare. Accept it now
  and add an alias table if it happens.
- **Moving dedupe out of triage**: `createReview` brings a *done* review
  task back when it is asked again. `addEdge()` needs the same policy, not
  only an "open" check.
- **Rail child rows** touch counting, keymap meaning per row
  (`keymap.test.ts`) and selection. `@wins` copies are the precedent, but
  this is the largest UI piece.
- **Agents relating the wrong PR** used to overwrite quietly. Now it gets
  refused when the PR is held, which is better, but the wording has to name
  the holder and how to move the PR.
- **Wrong person merges** attribute work to the wrong human. Only exact
  rules link without the owner, each edge keeps its evidence, and an
  `identity_of` edge can be taken back. An exact rule is only as good as
  its source: a Slack profile field is whatever the person typed.
- **People data is personal.** It stays in the local `riker.db`, and none
  of it goes to the published docs site (`site.test.ts` already fails on
  Slack ids). Briefs carry names and notes only for people on that task's
  Subjects.
- **Dual write drift** in stages 1 and 2. Every legacy writer has to be
  covered. A boundary-style test can fail on any write to a legacy table
  outside `store.ts`.

## Decisions

1. **Exclusive edges**: only `works_on` and `reviews` hold a PR (one open
   task). A `refs` to a PR another task holds is allowed, routes nothing,
   and shows "held by RIKER-0xxx". A task holds a PR one way: `reviews`
   replaces its own `works_on` and the other way round.
2. **Merged with several PRs**: a task is merged when every `works_on` PR
   is merged, closed-unmerged ones ignored, and at least one merged.
   `tasks.merged_at` stays as the mark merge.ts writes from that.
3. **Rail**: every PR a task works on gets a child row, with its own
   chip, one PR or several; with none, the PR it reviews or links does.
   The task row wears no chip.
4. **Slack**: the thread is the node; a reply's permalink folds into it.
5. **Notion**: key and title only (`notion:<32 hex>` from any URL form), no
   fetch.
6. **Names**: Subject for nodes, edge for edges: the `edges` table, its
   `kind` column (`EdgeKind`) and `addEdge()`.
7. **Exact identity rules** (stage 4a): a matching verified email links
   with no yes, to keep System task proposals few; where the Slack token
   cannot read emails, only the owner's own accounts link. Fuzzy matches
   still propose.
8. **Teams**: a GitHub team is an identity Subject that people's
   identities are `member_of`. A team ask is the owner's when the team is
   one their account is `member_of` (but `triage.ignoreTeams`) or is in
   `triage.reviewTeams`.
9. **Manual review**: stage 2 adds `reviewTaskFor(pr)` over
   `addEdge(task, pr, reviews)`; triage's reviews use it and a manual
   review builds on it.
