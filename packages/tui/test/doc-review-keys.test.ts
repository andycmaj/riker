// The header revdiff shows over a proposal names accept and reject by the
// keys the keymap binds to them.

import { expect, test } from "bun:test";
import { formatKey } from "@andycmaj/opentui-app";
import { Commands } from "../src/commands";
import { keymap } from "../src/keymap";
import { reviewDescription } from "../src/components/use-doc-review";

const bound = (cmd: string) => {
  for (const specs of Object.values(keymap)) {
    const spec = specs.find((b) => b.cmd === cmd);
    if (spec) {
      return formatKey(spec.key);
    }
  }
  throw new Error(`${cmd} is not bound`);
};

test("the review header names the bound accept and reject keys", () => {
  const accept = bound(Commands.DOC_ACCEPT);
  const reject = bound(Commands.DOC_REJECT);
  expect(reviewDescription("STYLE.md", [], bound)).toContain(
    `${accept} accepts, ${reject} rejects`,
  );
  expect(reviewDescription("STYLE.md", ["STYLE.md"], bound)).toContain(
    `${accept} keeps it waiting, ${reject} rejects`,
  );
});
