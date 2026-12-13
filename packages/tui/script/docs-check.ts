// bun run docs:check: renders the public pages in a headless Chrome and
// exits 1 when a section is empty or a page logs an error, saying which.

import { checkPages, findBrowser, NO_BROWSER } from "../src/docs-check";

const found = await findBrowser();
for (const bad of found.failed) {
  console.log(`skipped ${bad}: it did not start`);
}
if (!found.browser) {
  console.error(NO_BROWSER);
  process.exit(2);
}
console.log(`rendering with ${found.browser}`);

let failed = false;
for (const { file, report, failure } of await checkPages(found.browser)) {
  const problems = [
    ...(failure ? [failure] : []),
    ...report.empty,
    ...report.errors,
  ];
  if (problems.length === 0) {
    console.log(`ok   ${file}`);
    continue;
  }
  failed = true;
  console.log(`FAIL ${file}`);
  for (const p of problems) {
    console.log(`  ${p}`);
  }
}
process.exit(failed ? 1 : 0);
