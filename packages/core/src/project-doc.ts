// A project's name, repos and docs as one Markdown file the owner edits in
// $EDITOR. What the project is for is its plan's opening (core/plan.ts), not
// this file: a bucket's brief from before plans shows under the title until
// the owner deletes it, and text there on a project without one is not kept.

import {
  checkMapped,
  checkRepo,
  describeProblem,
  expandHome,
  mapRepo,
  repoPath,
  tildePath,
} from "./repos";
import type { RikerConfig, ConfigSource } from "./config";
import { type Store, projectRepos } from "./store";
import { subjectKey } from "./subjects";
import type { ProjectRow } from "./types";
import type { Seams } from "./seams";

const REPOS = "## Repos";
const DOCS = "## Docs";
const AUTO_START = "Auto-start:";
const AUTO_LINE = /^auto-start:\s*(on|off)\s*$/i;

export function renderProjectDoc(
  store: Store,
  seams: Pick<Seams, "mux">,
  p: ProjectRow,
  config: RikerConfig,
): string {
  const links = store.linksForProject(p.id);
  const repoLine = (repo: string) => {
    const path = repoPath(config, repo);
    const problem = checkMapped(store, seams, config, repo);
    const why =
      problem && problem.kind !== "unmapped"
        ? `  <!-- ${describeProblem(repo, problem)} -->`
        : "";
    return `- ${repo}${path ? `  ${tildePath(path)}` : ""}${why}`;
  };
  return [
    `# ${p.name}`,
    "<!-- A new title renames the project. What it is for is its plan's opening",
    "     (p,E on its row).",
    ...(p.brief
      ? [
          "     The brief under this comment is from before plans: tasks in a",
          "     project without a plan still read it. Delete it to drop it.",
        ]
      : []),
    "     Repos: owner/repo, then where it is checked out (every project shares",
    "     it); coding tasks default to the first.",
    "     Docs: one URL a line, with what it is in front.",
    "     Auto-start: on starts the plan's next ready step by itself when the",
    "     one before it is done; a step marked riker:hold waits for you. -->",
    "",
    ...(p.brief ? [p.brief, ""] : []),
    `${AUTO_START} ${p.auto_start ? "on" : "off"}`,
    "",
    REPOS,
    ...projectRepos(p).map(repoLine),
    "",
    DOCS,
    ...links.map((l) => `- ${l.title ? `${l.title} ` : ""}${l.url}`),
    "",
  ].join("\n");
}

export interface ParsedDoc {
  url: string;
  title: string | null;
}

export interface ParsedRepo {
  repo: string;
  path: string | null;
}

export interface ParsedProject {
  // The # heading the file opens with: a new one renames the project.
  name: string | null;
  // The text under the title, before the first section.
  brief: string;
  // Null when the file has no Repos heading: the repos are left alone.
  repos: ParsedRepo[] | null;
  docs: ParsedDoc[];
  // Null when the file has no Auto-start line: the switch is left alone.
  autoStart: boolean | null;
}

const REPO_LINE = /^[-*]\s*([\w.-]+\/[\w.-]+)(?:\s+(\S.*))?$/;
const DOC_LINE = /^[-*]\s*(?:(.*?)\s+)?<?(https?:\/\/[^\s>]+)>?$/;

export function parseProjectDoc(text: string): ParsedProject {
  const brief: string[] = [];
  const docs: ParsedDoc[] = [];
  let repos: ParsedRepo[] | null = null;
  let name: string | null = null;
  let autoStart: boolean | null = null;
  let part: "brief" | "repos" | "docs" | "other" = "brief";
  const body = text.replace(/<!--[\s\S]*?-->/g, "");
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    const heading = line.toLowerCase();
    if (heading === REPOS.toLowerCase()) {
      part = "repos";
      repos ??= [];
    } else if (heading === DOCS.toLowerCase()) {
      part = "docs";
    } else if (line.startsWith("## ")) {
      part = "other";
    } else if (part === "brief" && AUTO_LINE.test(line)) {
      autoStart = line.match(AUTO_LINE)![1].toLowerCase() === "on";
    } else if (part === "brief") {
      if (brief.length === 0 && name === null && line.startsWith("# ")) {
        name = line.slice(2).trim() || null;
      } else if (!(brief.length === 0 && line.startsWith("# "))) {
        brief.push(raw);
      }
    } else if (part === "repos") {
      const m = line.match(REPO_LINE);
      if (m) {
        repos?.push({ repo: m[1], path: m[2]?.trim() || null });
      }
    } else if (part === "docs") {
      const m = line.match(DOC_LINE);
      if (m) {
        docs.push({ url: m[2], title: m[1]?.trim() || null });
      }
    }
  }
  return {
    name,
    brief: brief.join("\n").trim(),
    repos,
    docs,
    autoStart,
  };
}

// Writes what changed and says it in words for a toast.
export function applyProjectDoc(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: ConfigSource,
  projectId: number,
  text: string,
  by: string,
): string {
  const project = store.getProject(projectId);
  if (!project) {
    return "";
  }
  const next = parseProjectDoc(text);
  const said: string[] = [];
  return store.batch(() => {
    // A brief is only kept as it was, edited or dropped: a new one would
    // say what the plan's opening says.
    if (project.brief && next.brief !== project.brief) {
      store.updateProject(projectId, { brief: next.brief });
      said.push(next.brief ? "brief rewritten" : "brief dropped");
    } else if (!project.brief && next.brief) {
      said.push(
        "the text under the title is not kept: say what the project is for in its plan (p,E)",
      );
    }

    // A doc line and a link are the same doc when they name one Subject.
    const links = store.linksForProject(projectId);
    const keyOf = (url: string) => subjectKey(url) ?? url;
    const keys = new Set(next.docs.map((d) => keyOf(d.url)));
    let docs = 0;
    for (const l of links) {
      if (!keys.has(l.subject_key)) {
        store.removeProjectEdge(projectId, l.url);
        docs++;
      }
    }
    for (const d of next.docs) {
      const old = links.find((l) => l.subject_key === keyOf(d.url));
      if (old && old.title === d.title) {
        continue;
      }
      if (old && d.title === null) {
        // COALESCE keeps an old title; a doc line without one clears it.
        store.removeProjectEdge(projectId, d.url);
      }
      store.addProjectEdge(projectId, d.url, by, d.title);
      docs++;
    }
    if (docs) {
      said.push("docs updated");
    }
    if (next.repos) {
      said.push(...applyRepos(store, seams, config, projectId, next.repos));
    }
    if (
      next.autoStart !== null &&
      next.autoStart !== Boolean(project.auto_start)
    ) {
      store.setAutoStart(projectId, next.autoStart);
      said.push(`auto-start ${next.autoStart ? "on" : "off"}`);
    }
    return said.length ? `${project.name}: ${said.join(", ")}` : "";
  });
}

// The project's list is the file's, in its order. A path sets where the
// repo is checked out for every project; one that is not a checkout is not
// saved, and the toast says why. A line without a path leaves the mapping.
function applyRepos(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: ConfigSource,
  projectId: number,
  lines: ParsedRepo[],
): string[] {
  const said: string[] = [];
  const project = store.getProject(projectId);
  if (!project) {
    return said;
  }
  const had = projectRepos(project);
  const repos = [...new Set(lines.map((l) => checkRepo(l.repo)))];
  if (repos.join("\n") !== had.join("\n")) {
    store.updateProject(projectId, { repos: JSON.stringify(repos) });
    said.push("repos updated");
  }
  for (const { repo, path } of lines) {
    if (!path || expandHome(path) === repoPath(config.get(), repo)) {
      continue;
    }
    try {
      mapRepo(store, seams, config, repo, path);
      said.push(`${repo} at ${tildePath(expandHome(path))}`);
    } catch (err) {
      said.push(
        `${repo} path not saved: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return said;
}
