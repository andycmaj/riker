// What `riker --version` says. A release binary carries the version its tag
// names: script/compile.ts --version defines RIKER_BUILD_VERSION, and the
// bundler puts the string in its place. Run from source, it is the root
// package.json's, 0.0.0-dev, which no release changes: main's rules take
// changes only through a pull request, so a release makes no commit.

import root from "../../../package.json" with { type: "json" };

declare const RIKER_BUILD_VERSION: string | undefined;

export const VERSION: string =
  typeof RIKER_BUILD_VERSION === "string" ? RIKER_BUILD_VERSION : root.version;
