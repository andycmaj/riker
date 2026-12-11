// The scratch file $EDITOR opens on a draft, a brief or a chat message. One
// per task and purpose, so two never collide; read back trimmed, or null
// when the editor removed it.
//
// A draft is written with an mtime far in the past, so any save in the
// editor (even of unchanged text) moves it and quitting without one (vim's
// :q!) does not: that is how a chat message tells cancel from send.

import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { paths } from "./paths";

const UNSAVED = new Date("2000-01-01T00:00:00Z");

export function draftFile(ref: string, purpose = ""): string {
  return join(paths.drafts(), `${ref}${purpose ? `-${purpose}` : ""}.md`);
}

export function writeDraft(file: string, text: string): void {
  writeFileSync(file, text);
  utimesSync(file, UNSAVED, UNSAVED);
}

export function readDraft(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8").trimEnd() : null;
}

export function draftSaved(file: string): boolean {
  return existsSync(file) && statSync(file).mtimeMs > UNSAVED.getTime();
}

export function removeDraft(file: string): void {
  rmSync(file, { force: true });
}

export type Composed = { send: string } | { keep: string };

// What the chat box's editor came back with, the file removed. Sent only
// on a save and a clean exit with words in it; a quit without saving puts
// back what the box held, and an error exit (vim's :cq) or an empty save
// hands back what was saved without sending it.
export function readComposed(
  file: string,
  initial: string,
  code: number | null,
): Composed {
  const saved = draftSaved(file);
  const text = saved ? (readDraft(file) ?? initial) : initial;
  removeDraft(file);
  if (code === 0 && saved && text.trim()) {
    return { send: text };
  }
  return { keep: text };
}
