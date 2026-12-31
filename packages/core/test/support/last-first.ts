// Calls that answer in the opposite order they were asked in, for code that
// must keep a list's order whichever answer comes first. Every call out at
// once waits for the same turn of the event loop, so each is asked before
// any is answered.
export function lastFirst(): () => Promise<void> {
  let waiting: (() => void)[] = [];
  return () =>
    new Promise<void>((resolve) => {
      if (waiting.length === 0) {
        setImmediate(() => {
          const asked = waiting;
          waiting = [];
          for (const answer of asked.toReversed()) {
            answer();
          }
        });
      }
      waiting.push(resolve);
    });
}
