// A move asked the way riker-tools asks it: --file read by the caller, the
// text sent to the engine, drafts removed once the move is made.

import type { Engine } from "../../src/engine";
import { dropDrafts, readMoveFiles } from "../../src/move-files";
import { MoveError, MOVES, type MoveOutcome } from "../../src/moves";

export async function askMove(
  engine: Engine,
  verb: string,
  args: Record<string, string>,
  by?: string,
): Promise<MoveOutcome> {
  let files;
  try {
    files = await readMoveFiles(MOVES[verb]!, args, {
      cwd: process.env.RIKER_HOME!,
      stdin: () => Promise.resolve(""),
    });
  } catch (err) {
    if (err instanceof MoveError) {
      return { ok: false, result: err.message };
    }
    throw err;
  }
  const out = await engine.runMove(verb, files.values, by);
  if (out.ok) {
    dropDrafts(files);
  }
  return out;
}
