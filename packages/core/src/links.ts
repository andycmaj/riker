// What a link attached to a task or project may be, and how it opens. A web
// address goes to the system opener; a file on disk goes to $EDITOR, but an
// image, a recording or a PDF (`opensInViewer`), which the opener shows. A
// file a browser shows (`opensInBrowser`: pages, most images, PDFs, web
// video) can go to terminal-browser instead.
// Nothing else reaches the opener, since `open` on a path runs whatever
// handles it.
// A file is an absolute path, ~/path or a file: URL; a relative path is
// refused, since the engine that checks it runs in another directory.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type LinkTarget =
  | { type: "web"; url: string }
  | { type: "file"; path: string };

// The target a stored link names, or null when it is neither: a stored
// link may predate the check, so readers ask this rather than trust it.
export function linkTarget(link: string): LinkTarget | null {
  const clean = storedLink(link);
  if (!clean) {
    return null;
  }
  if (isAbsolute(clean)) {
    return { type: "file", path: clean };
  }
  if (!URL.canParse(clean)) {
    return null;
  }
  const parsed = new URL(clean);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return { type: "web", url: clean };
  }
  if (
    parsed.protocol !== "file:" ||
    (parsed.host && parsed.host !== "localhost")
  ) {
    return null;
  }
  try {
    return { type: "file", path: fileURLToPath(parsed) };
  } catch {
    return null;
  }
}

// The link as it is stored and matched: trimmed, ~/ spelled out (a quoted
// ~ reaches here unexpanded) from $HOME as a shell would, otherwise as
// given, so unlink matches it with the same words.
export function storedLink(link: string): string {
  const clean = link.trim();
  return clean === "~" || clean.startsWith("~/")
    ? join(process.env.HOME || homedir(), clean.slice(1))
    : clean;
}

// A file must be a regular file now (not a folder, not an app bundle); one
// that goes later shows as gone.
export function checkLink(link: string): string | Error {
  const clean = storedLink(link);
  const target = linkTarget(clean);
  if (!target) {
    return new Error(
      `${clean || "url"} is not an http(s) URL or a file's absolute or ~/ path`,
    );
  }
  if (target.type === "file" && !isFile(target.path)) {
    return new Error(`${target.path} is not a file on disk`);
  }
  return clean;
}

// A fixed list: an extension here is one the desktop shows, never runs.
const VIEWABLE = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?|pdf|mp4|mov|m4v|webm)$/i;

export function opensInViewer(path: string): boolean {
  return VIEWABLE.test(path);
}

// What Chromium shows, so terminal-browser as well as the opener: not HEIC,
// TIFF or QuickTime, which only the desktop opens.
const BROWSABLE = /\.(html?|svg|png|jpe?g|gif|webp|bmp|pdf|mp4|m4v|webm)$/i;

export function opensInBrowser(path: string): boolean {
  return BROWSABLE.test(path);
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// http(s) and file: links, wherever they sit in text. Slack writes
// <url|label>, Markdown (label)[url]: stop at either.
const URL_IN_TEXT = /\b(?:https?|file):\/\/[^\s<>()[\]"'`|]+/gi;

export function urlsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const url = m[0].replace(/[.,;:!?*_~]+$/, "");
    if (linkTarget(url)) {
      out.add(url);
    }
  }
  return [...out];
}

// A file an agent names from its own directory, as the link to store: the
// engine checks links from elsewhere, so a relative path is made absolute
// here, where it means something.
export function fileLink(given: string, cwd: string): string | Error {
  const target = linkTarget(given);
  if (target?.type === "web") {
    return new Error(`${target.url} is a web address, not a file`);
  }
  const path = target?.path ?? resolve(cwd, given.trim());
  return isFile(path) ? path : new Error(`${path} is not a file on disk`);
}
