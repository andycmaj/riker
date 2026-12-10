// A key that runs a command and also starts a sequence waits
// `keys.sequenceMs` to see which was meant. The keymap engine counts a
// sequence whose bindings are all inactive (a key that types, while a text
// box has focus) as a sequence that could follow, so the key would wait
// for nothing. Ahead of the timed wait, this runs the command at once when
// no sequence that could follow is active.

import type { useKeymap } from "@andycmaj/opentui-app";

type Keymap = ReturnType<typeof useKeymap>;

export function holdOnlyForLiveSequences(keymap: Keymap): () => void {
  return keymap.prependDisambiguationResolver((ctx) =>
    ctx.continuations.length === 0 ? ctx.runExact() : undefined,
  );
}
