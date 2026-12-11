import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { draftFile, draftSaved, readComposed, writeDraft } from "../src/drafts";
import { paths } from "../src/paths";
import { freshHome } from "./support/helpers";

// The editor runs the way the chat box's ctrl+g runs it: sh -c, the file
// as $1, and its exit code handed back.
function edit(editor: string, file: string): number | null {
  return Bun.spawnSync(["sh", "-c", `${editor} "$1"`, "editor", file], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode;
}

let file = "";

beforeEach(() => {
  freshHome();
  mkdirSync(paths.drafts(), { recursive: true });
  file = draftFile("RIKER-0001", "message");
  writeDraft(file, "typed in the box");
});

describe("a chat message composed in $EDITOR", () => {
  test("a fresh draft reads as not saved", () => {
    expect(draftSaved(file)).toBe(false);
  });

  test("save and quit sends what was saved", () => {
    const code = edit("printf 'edited\\n' >", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      send: "edited",
    });
    expect(existsSync(file)).toBe(false);
  });

  test("saving the text unchanged still sends it", () => {
    const code = edit("touch", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      send: "typed in the box",
    });
  });

  test("quitting without saving sends nothing and keeps the box", () => {
    const code = edit("true", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "typed in the box",
    });
    expect(existsSync(file)).toBe(false);
  });

  test("an error exit sends nothing, even after a save", () => {
    const code = edit('sh -c \'printf "saved\\n" > "$1"; exit 1\' x', file);
    expect(code).toBe(1);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "saved",
    });
  });

  test("an error exit without a save keeps the box", () => {
    const code = edit("false", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "typed in the box",
    });
  });

  test("saving it empty sends nothing", () => {
    const code = edit(": >", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "",
    });
  });

  test("an editor that removed the file keeps the box", () => {
    const code = edit("rm", file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "typed in the box",
    });
  });
});

// Real vim, in Ex mode so it needs no terminal.
const vim = (cmds: string[]) =>
  `vim -u NONE -N -n -es ${cmds.map((c) => `-c '${c}'`).join(" ")}`;

describe.skipIf(!Bun.which("vim"))("vim", () => {
  test(":wq sends the edit", () => {
    const code = edit(vim(['call setline(1, "from vim")', "wq"]), file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      send: "from vim",
    });
  });

  test(":wq on unchanged text sends it", () => {
    const code = edit(vim(["wq"]), file);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      send: "typed in the box",
    });
  });

  test(":q! after an edit sends nothing and keeps the box", () => {
    const code = edit(vim(['call setline(1, "dropped")', "q!"]), file);
    expect(code).toBe(0);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "typed in the box",
    });
  });

  test(":cq sends nothing and keeps the box", () => {
    const code = edit(vim(['call setline(1, "dropped")', "cq"]), file);
    expect(code).toBe(1);
    expect(readComposed(file, "typed in the box", code)).toEqual({
      keep: "typed in the box",
    });
  });
});
