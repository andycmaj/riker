// bun run docs:check: renders each public page (the site build, so the
// keyboard data is the keymap's) in a headless Chrome and fails when a
// section is left empty or the page logs an error.
//
// --dump-dom prints the DOM but not the console, so the page gets a small
// script first in <head> that writes each console.error, uncaught error and
// unhandled rejection into the DOM as a <docs-check-error> element, and the
// dump carries them. A section is empty when an element in it with an id
// (the scripts' containers) ends with no text and no child element; one that
// is meant to start empty says so with data-may-be-empty.
//
// The browser is found, never installed: $CHROME_PATH, Chrome or Chromium on
// PATH or in Applications, then Playwright's cached builds, newest first. A
// build can be on disk and still crash at launch, so each candidate is tried
// on a one-line page and the first that renders it is used.

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildSite, SITE_PAGES } from "./site";

export const ERROR_TAG = "docs-check-error";

// Runs before any of the page's own scripts.
const CONSOLE_SHIM = `<script>(() => {
  const say = (kind, text) => {
    const el = document.createElement("${ERROR_TAG}");
    el.setAttribute("kind", kind);
    el.textContent = String(text);
    document.documentElement.appendChild(el);
  };
  const show = (x) => {
    if (x instanceof Error) { return x.stack || x.message; }
    if (typeof x === "object") { try { return JSON.stringify(x); } catch { return String(x); } }
    return String(x);
  };
  const error = console.error.bind(console);
  console.error = (...args) => { say("console.error", args.map(show).join(" ")); error(...args); };
  addEventListener("error", (e) => say("uncaught", (e.error && e.error.stack) || e.message + " (line " + e.lineno + ")"));
  addEventListener("unhandledrejection", (e) => say("unhandled rejection", show(e.reason)));
})();</script>`;

export function withConsoleShim(html: string): string {
  const head = html.match(/<head(\s[^>]*)?>/i);
  if (!head || head.index === undefined) {
    throw new Error("page has no <head>");
  }
  const at = head.index + head[0].length;
  return html.slice(0, at) + CONSOLE_SHIM + html.slice(at);
}

export interface DomReport {
  // "section #map: #panel is empty"
  empty: string[];
  // "console.error: ..." or "uncaught: ..."
  errors: string[];
}

interface Open {
  tag: string;
  id: string | null;
  section: string | null;
  mayBeEmpty: boolean;
  filled: boolean;
  // The kind attribute of a <docs-check-error>, read while the tag is open.
  kind: string | null;
  text: string;
}

export async function checkDom(dom: string): Promise<DomReport> {
  const report: DomReport = { empty: [], errors: [] };
  const stack: Open[] = [];
  const fill = () => {
    for (const open of stack) {
      open.filled = true;
    }
  };
  const rewriter = new HTMLRewriter()
    .on("*", {
      element(el) {
        fill();
        if (!el.canHaveContent) {
          return;
        }
        const parent = stack.at(-1);
        const tag = el.tagName.toLowerCase();
        const id = el.getAttribute("id");
        const open: Open = {
          tag,
          id,
          section:
            tag === "section"
              ? `section #${id ?? "(no id)"}`
              : (parent?.section ?? null),
          mayBeEmpty: el.hasAttribute("data-may-be-empty"),
          filled: false,
          kind: tag === ERROR_TAG ? (el.getAttribute("kind") ?? "error") : null,
          text: "",
        };
        stack.push(open);
        el.onEndTag(() => {
          stack.pop();
          if (open.kind) {
            report.errors.push(`${open.kind}: ${decode(open.text.trim())}`);
            return;
          }
          if (open.section && !open.filled && !open.mayBeEmpty) {
            if (open.tag === "section") {
              report.empty.push(`${open.section} is empty`);
            } else if (open.id) {
              report.empty.push(`${open.section}: #${open.id} is empty`);
            }
          }
        });
      },
    })
    .onDocument({
      text(chunk) {
        const open = stack.at(-1);
        if (open?.kind) {
          open.text += chunk.text;
        }
        if (chunk.text.trim() !== "") {
          fill();
        }
      },
    });
  await rewriter.transform(new Response(dom)).text();
  return report;
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

const PATH_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "chrome",
];

const APP_BINARIES = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
];

// What each Playwright build calls its binary, across its layouts.
const PLAYWRIGHT_BINARIES = new Set([
  "Chromium",
  "chrome",
  "headless_shell",
  "chrome-headless-shell",
]);

function playwrightCaches(env: Record<string, string | undefined>): string[] {
  const home = homedir();
  return [
    env.PLAYWRIGHT_BROWSERS_PATH,
    join(home, "Library/Caches/ms-playwright"),
    join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => !!p && existsSync(p));
}

function findBinary(dir: string, depth: number): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (PLAYWRIGHT_BINARIES.has(name) && statSync(path).isFile()) {
      return path;
    }
  }
  if (depth === 0) {
    return null;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      const found = findBinary(path, depth - 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

// Every place a Chrome might be, best first; none of them is tried yet.
export function browserCandidates(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const out: string[] = [];
  if (env.CHROME_PATH) {
    out.push(env.CHROME_PATH);
  }
  for (const name of PATH_NAMES) {
    const found = Bun.which(name);
    if (found) {
      out.push(found);
    }
  }
  for (const apps of ["/Applications", join(homedir(), "Applications")]) {
    for (const bin of APP_BINARIES) {
      const path = join(apps, bin);
      if (existsSync(path)) {
        out.push(path);
      }
    }
  }
  for (const cache of playwrightCaches(env)) {
    const builds = readdirSync(cache)
      .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
      .sort((a, b) => buildNumber(b) - buildNumber(a));
    for (const build of builds) {
      const bin = findBinary(join(cache, build), 5);
      if (bin) {
        out.push(bin);
      }
    }
  }
  return [...new Set(out)];
}

function buildNumber(dir: string): number {
  return Number(dir.slice(dir.lastIndexOf("-") + 1));
}

const RENDER_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 20_000;

// The page renders offline: its web fonts fall back, and a check makes no
// request. The virtual time budget lets the page's timers run before the
// dump without waiting for them in real time.
function chromeArgs(profile: string, url: string): string[] {
  const args = [
    "--headless",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    `--user-data-dir=${profile}`,
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--virtual-time-budget=5000",
  ];
  // Chrome's sandbox refuses to start as root (a container's CI).
  if (process.getuid?.() === 0) {
    args.push("--no-sandbox");
  }
  return [...args, "--dump-dom", url];
}

export interface Rendered {
  ok: boolean;
  dom: string;
  stderr: string;
}

export async function dumpDom(
  browser: string,
  url: string,
  timeoutMs = RENDER_TIMEOUT_MS,
): Promise<Rendered> {
  const profile = mkdtempSync(join(tmpdir(), "docs-check-profile-"));
  try {
    const proc = Bun.spawn([browser, ...chromeArgs(profile, url)], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    const [dom, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: code === 0 && dom.includes("<html"), dom, stderr };
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

const PROBE_URL = "data:text/html,<p>docs-check</p>";

export interface Found {
  browser: string | null;
  // Candidates that were on disk but did not render the probe.
  failed: string[];
}

export async function findBrowser(
  candidates: string[] = browserCandidates(),
): Promise<Found> {
  const failed: string[] = [];
  for (const browser of candidates) {
    const probe = await dumpDom(browser, PROBE_URL, PROBE_TIMEOUT_MS).catch(
      () => null,
    );
    if (probe?.ok && probe.dom.includes("docs-check")) {
      return { browser, failed };
    }
    failed.push(browser);
  }
  return { browser: null, failed };
}

export const NO_BROWSER = `No headless Chrome found that starts. Any of these works:
  - install Google Chrome (or Chromium) in /Applications or on PATH
  - point CHROME_PATH at a Chrome or Chromium binary
  - bunx playwright install chromium-headless-shell`;

export interface PageResult {
  file: string;
  report: DomReport;
  // Set when the browser gave back no page at all.
  failure?: string;
}

export async function checkPages(browser: string): Promise<PageResult[]> {
  const site = buildSite();
  const dir = mkdtempSync(join(tmpdir(), "docs-check-"));
  try {
    const results: PageResult[] = [];
    for (const { file } of SITE_PAGES) {
      const path = join(dir, file);
      await Bun.write(path, withConsoleShim(site[file] ?? ""));
      const rendered = await dumpDom(browser, `file://${path}`);
      if (!rendered.ok) {
        const tail = rendered.stderr.trim().split("\n").slice(-3).join("\n");
        results.push({
          file,
          report: { empty: [], errors: [] },
          failure: `the browser returned no page\n${tail}`,
        });
        continue;
      }
      const report = await checkDom(rendered.dom);
      // Stack traces name the temp copy; the page's own name reads better.
      report.errors = report.errors.map((e) =>
        e.replaceAll(`file://${path}`, file),
      );
      results.push({ file, report });
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
