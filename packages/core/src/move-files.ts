// A move's --file, read by whoever asks for the move: riker-tools reads it
// in the caller's own process (any path the caller can read, - for stdin)
// and the move carries the text, so the engine never opens a path a move
// names (runMove refuses one). A relative name not found where the caller
// stands is read from the drafts folder, where the Assistant and the
// interview write Markdown: Claude Code denies a Bash line with a line
// starting with # in a quoted argument. A file from that folder is removed
// once the move is made, so a refused move keeps it to call again with.

import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { MoveError, type MoveSpec } from "./moves";
import { docDraftsDir } from "./paths";

export interface MoveFiles {
  // The move's args with each file arg replaced by the text it names.
  values: Record<string, string>;
  // Drafts-folder files to remove once the move is made.
  drafts: string[];
}

export async function readMoveFiles(
  spec: MoveSpec,
  given: Record<string, string>,
  io: { cwd: string; stdin: () => Promise<string> },
): Promise<MoveFiles> {
  const values = { ...given };
  const drafts: string[] = [];
  for (const [name, arg] of Object.entries(spec.args)) {
    const into = arg.fileInto;
    const path = values[name]?.trim();
    if (!into || !path) {
      continue;
    }
    if (values[into]?.trim()) {
      throw new MoveError(`give --${into} or --${name}, not both`);
    }
    let text: string;
    if (path === "-") {
      text = await io.stdin();
    } else {
      const file = located(path, io.cwd);
      try {
        text = readFileSync(file, "utf8");
      } catch (err) {
        throw new MoveError(
          `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (isDraft(file)) {
        drafts.push(file);
      }
    }
    if (!text.trim()) {
      throw new MoveError(`${path === "-" ? "stdin" : path} is empty`);
    }
    values[into] = text;
    delete values[name];
  }
  return { values, drafts };
}

export function dropDrafts(files: MoveFiles): void {
  for (const file of files.drafts) {
    rmSync(file, { force: true });
  }
}

function located(path: string, cwd: string): string {
  if (isAbsolute(path)) {
    return path;
  }
  const here = resolve(cwd, path);
  if (existsSync(here)) {
    return here;
  }
  const draft = join(docDraftsDir(), path);
  return existsSync(draft) ? draft : here;
}

function isDraft(file: string): boolean {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return false;
  }
  const rel = relative(docDraftsDir(), real);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}
