// Presses a key as the keymap spells it: a sequence ("g,v") one stroke
// after another, well inside its window; anything else as one key.

interface MockKeys {
  pressKey(key: string, modifiers?: Record<string, boolean>): void;
}

export function pressKeys(
  input: MockKeys,
  key: string,
  modifiers?: Record<string, boolean>,
): void {
  const strokes = key.length > 1 && key.includes(",") ? key.split(",") : [key];
  for (const stroke of strokes) {
    input.pressKey(stroke, modifiers);
  }
}
