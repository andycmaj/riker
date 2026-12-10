// docs/keyboard.html carries the keymap as data: it must match the table, so
// a key added or moved without `bun run docs:keys` fails here.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Commands } from "../src/commands";
import { keysDoc, withKeysData } from "../src/keys-doc";

const page = join(import.meta.dir, "../../../docs/keyboard.html");

test("docs/keyboard.html is up to date with the keymap (bun run docs:keys)", () => {
  const html = readFileSync(page, "utf8");
  expect(withKeysData(html)).toBe(html);
});

// Each place lists what the footer would there, so spot-check the ones the
// page's notes lean on.
test("the places list the keys that work there", () => {
  const doc = keysDoc();
  const place = (id: string) => {
    const p = doc.places.find((x) => x.id === id);
    if (!p) {
      throw new Error(`no place ${id}`);
    }
    return new Map(p.rows.map((r) => [r.cmd, r.keys]));
  };
  const attached = place("attached");
  expect(attached.get(Commands.TERMINAL_DETACH)).toBe("^\\");
  expect(attached.get(Commands.ESCAPE_RAIL)).toBe("k j");
  expect(attached.has(Commands.WALK_NEXT)).toBe(false);
  const typing = place("typing");
  expect(typing.get(Commands.INPUT_LEAVE)).toBe("esc");
  expect(typing.has(Commands.DONE)).toBe(false);
  expect(place("home").has(Commands.GO_HOME)).toBe(false);
  expect(place("dialog").get(Commands.HISTORY_BACK)).toBe("[");
  expect(place("rail-task").get(Commands.SEND)).toBe("d y");
});

test("the footer at rest folds each group, and every group lists its keys", () => {
  const doc = keysDoc();
  const rail = doc.places.find((p) => p.id === "rail-task");
  expect(rail?.footer.find((i) => i.keys === "g")?.text).toBe("go to");
  const go = doc.groups.find((g) => g.prefix === "g");
  expect(go?.rows.find((r) => r.cmd === Commands.GOTO_RAIL)?.keys).toBe("g r");
  expect(doc.groups.every((g) => g.rows.length > 0)).toBe(true);
});

test("each old key names its command's key now", () => {
  const doc = keysDoc();
  const was = (old: string) => doc.changes.find((c) => c.was === old)?.now;
  expect(was("S")).toBe("a q");
  expect(was("^]")).toBe("^\\");
  expect(was("jk / kj")).toBe("k j");
  expect(doc.changes.every((c) => c.now !== "(none)")).toBe(true);
});
