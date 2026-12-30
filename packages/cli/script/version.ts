#!/usr/bin/env bun
// A release's first step (.github/workflows/riker-release.yml): choose the
// version. It writes nothing: main's rules take changes only through a pull
// request, so a release makes no commit. The highest vX.Y.Z tag is the
// current version; the bump or the override makes the next one. The build
// sets it in the binary (script/compile.ts --version), and the tag appears
// only when the publish job publishes the release.
//
// Inputs (env, from workflow_dispatch):
//   RIKER_BUMP     "major" | "minor" | "patch" (default "patch")
//   RIKER_VERSION  an exact version, which wins over the bump
//
// Tags are plain vX.Y.Z: Riker is the only thing released from this repo,
// and unprefixed tags keep `mise use github:andycmaj/riker@1.2.3` natural.

import { $ } from "bun";
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";

const BUMPS = ["major", "minor", "patch"] as const;
type Bump = (typeof BUMPS)[number];

export function bumpVersion(current: string, bump: Bump): string {
  const [major, minor, patch] = current
    .replace(/^v/, "")
    .split("-")[0]!
    .split(".")
    .map((n) => Number.parseInt(n, 10));
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    [major, minor, patch].some(Number.isNaN)
  ) {
    throw new Error(`cannot read a semver from "${current}"`);
  }
  const next: Record<Bump, string> = {
    major: `${major + 1}.0.0`,
    minor: `${major}.${minor + 1}.0`,
    patch: `${major}.${minor}.${patch + 1}`,
  };
  return next[bump];
}

// The newest release among the tags: the highest plain vX.Y.Z, or 0.0.0 when
// there is none. A prerelease tag or any other tag (latest) is no base for a
// bump.
export function latestVersion(tags: readonly string[]): string {
  let best: readonly [number, number, number] = [0, 0, 0];
  for (const tag of tags) {
    const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
    if (!m) {
      continue;
    }
    const parts = [Number(m[1]), Number(m[2]), Number(m[3])] as const;
    const i = parts.findIndex((n, k) => n !== best[k]);
    if (i !== -1 && parts[i]! > best[i]!) {
      best = parts;
    }
  }
  return best.join(".");
}

// The version a release makes: the override as given (without a leading v),
// else the bump of the current one.
export function nextVersion(
  current: string,
  bump: string | undefined,
  override: string | undefined,
): string {
  const exact = override?.trim().replace(/^v/, "");
  if (exact) {
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(exact)) {
      throw new Error(`"${exact}" is not a version like 1.2.3`);
    }
    return exact;
  }
  const raw = bump?.trim() || "patch";
  const chosen = BUMPS.find((b) => b === raw);
  if (!chosen) {
    throw new Error(`RIKER_BUMP "${raw}": expected ${BUMPS.join(" | ")}`);
  }
  return bumpVersion(current, chosen);
}

if (import.meta.main) {
  process.chdir(resolve(import.meta.dir, "../../.."));
  const tags = (await $`git tag --list ${"v*"}`.text()).split("\n");
  const current = latestVersion(tags);
  const version = nextVersion(
    current,
    process.env.RIKER_BUMP,
    process.env.RIKER_VERSION,
  );
  const tag = `v${version}`;
  console.log(`${current} -> ${version} (tag ${tag})`);

  // Refused before the build, so a taken version costs no build minutes.
  if (tags.some((t) => t.trim() === tag)) {
    throw new Error(`tag ${tag} already exists: choose another version`);
  }

  const output = [`version=${version}`, `tag=${tag}`];
  console.log(output.join("\n"));
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `${output.join("\n")}\n`);
  }
}
