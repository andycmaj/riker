import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A child left running, and a helper in a session of its own (reparented to
// init once its shell exits) whose arguments name a test's folder.
test("leaves a child and an orphan running", () => {
  const child = Bun.spawn(["sleep", "300"]);
  child.unref();
  const sh = Bun.spawnSync([
    "sh",
    "-c",
    `perl -MPOSIX -e 'POSIX::setsid(); sleep 300' "$1" >/dev/null 2>&1 & echo $!`,
    "sh",
    join(tmpdir(), "riker-editor-x", "brief.md"),
  ]);
  const orphan = Number(sh.stdout.toString().trim());
  writeFileSync(
    process.env.LEAK_PIDS ?? "",
    JSON.stringify([child.pid, orphan]),
  );
});
