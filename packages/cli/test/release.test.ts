import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEMO_AGENT_SUBCOMMAND,
  lastingBun,
  scriptArgv,
} from "@riker/core/self";
import { VERSION } from "@riker/core/version";
import root from "../../../package.json" with { type: "json" };
import { installNotes } from "../script/install-notes";
import { bumpVersion, latestVersion, nextVersion } from "../script/version";

describe("the release's version", () => {
  test("a bump moves one part and zeroes the ones after it", () => {
    expect(bumpVersion("0.3.7", "patch")).toBe("0.3.8");
    expect(bumpVersion("0.3.7", "minor")).toBe("0.4.0");
    expect(bumpVersion("v0.3.7", "major")).toBe("1.0.0");
    expect(bumpVersion("1.2.3-beta.1", "patch")).toBe("1.2.4");
  });

  test("an override wins over the bump, without its v", () => {
    expect(nextVersion("0.0.1", "major", "v0.1.0")).toBe("0.1.0");
    expect(nextVersion("0.0.1", undefined, "  ")).toBe("0.0.2");
    expect(nextVersion("0.0.1", "", undefined)).toBe("0.0.2");
  });

  test("a bad bump or override is refused before anything is tagged", () => {
    expect(() => nextVersion("0.0.1", "huge", undefined)).toThrow(
      "expected major | minor | patch",
    );
    expect(() => nextVersion("0.0.1", "patch", "next")).toThrow(
      "not a version",
    );
    expect(() => bumpVersion("one.two.three", "patch")).toThrow(
      "cannot read a semver",
    );
  });

  test("the current version is the highest plain vX.Y.Z tag", () => {
    expect(latestVersion(["v0.0.2", "v0.10.0", "v0.9.3", "latest", ""])).toBe(
      "0.10.0",
    );
    expect(latestVersion(["v1.0.0", "v1.1.0-beta.1", "v0.9.9"])).toBe("1.0.0");
    expect(latestVersion(["latest", "rex-pre-rebase"])).toBe("0.0.0");
  });

  test("from source riker --version says the root package.json's, which no release bumps", () => {
    expect(VERSION).toBe(root.version);
    expect(root.version).toBe("0.0.0-dev");
  });

  test("a build given a version says that one", async () => {
    const out = mkdtempSync(join(tmpdir(), "riker-version-"));
    try {
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../../core/src/version.ts")],
        outdir: out,
        define: { RIKER_BUILD_VERSION: JSON.stringify("1.2.3") },
      });
      expect(built.success).toBe(true);
      const mod = (await import(join(out, "version.js"))) as {
        VERSION: string;
      };
      expect(mod.VERSION).toBe("1.2.3");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

test("the release notes say how to install with mise", () => {
  const notes = installNotes("andycmaj/riker");
  expect(notes).toContain("mise use -g github:andycmaj/riker\n");
  expect(notes).toContain("riker --demo");
});

test("from source the demo's agent is bun on its script", () => {
  expect(scriptArgv("/src/fake-claude.ts", DEMO_AGENT_SUBCOMMAND)).toEqual([
    lastingBun(),
    "/src/fake-claude.ts",
  ]);
});
