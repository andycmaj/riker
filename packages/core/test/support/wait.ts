// Waiting on what another process does (a row riker-tools writes, a file a
// pane leaves). A test never gives it a fixed time: it looks until the thing
// is there or the process that would make it has ended, so a slow start under
// load changes how long the wait takes, never how it ends. The test's own
// timeout is the only budget.

// Looks every `everyMs` until `look` returns something, or `ended` settles
// (then one last look, since the process may have written it on its way out).
export async function seenBefore<T>(
  look: () => T | null | undefined,
  ended: Promise<unknown>,
  everyMs = 20,
): Promise<T | null> {
  let over = false;
  void ended.then(
    () => (over = true),
    () => (over = true),
  );
  for (;;) {
    const seen = look();
    if (seen != null) {
      return seen;
    }
    if (over) {
      return look() ?? null;
    }
    await Promise.race([Bun.sleep(everyMs), ended.catch(() => undefined)]);
  }
}
