// Whether the terminal Riker runs in draws kitty graphics, which
// terminal-browser needs. opentui's own answer is no inside tmux even with
// allow-passthrough on, so this asks the terminal the way terminal-browser
// does: a graphics query, then DA1. Every terminal answers DA1, so one that
// ignores the query still answers, and the probe ends there.
//
// In tmux both go wrapped (forTmux) to the outer terminal. With
// allow-passthrough off tmux drops them, nothing answers, and the probe
// times out as no: terminal-browser could not draw there either.

import { forTmux } from "./handoff";

export const PROBE_ID = 4207;

export const PROBE_TIMEOUT_MS = 1000;

const DA1_REPLY = /\x1b\[\?[\d;]*c/;

export function graphicsProbe(tmux: boolean): string {
  const query = `\x1b_Gi=${PROBE_ID},a=q,t=d,f=24,s=1,v=1;AAAA\x1b\\\x1b[c`;
  return tmux ? forTmux(query) : query;
}

// The probe's answer in what came back so far: null until DA1's reply.
export function graphicsAnswer(input: string): boolean | null {
  if (!DA1_REPLY.test(input)) {
    return null;
  }
  return input.includes(`\x1b_Gi=${PROBE_ID};OK`);
}

// What a probe needs of the app: a way to write to the real terminal and
// to see its replies first (a listener returns true for what it takes).
export interface ProbeHost {
  write(data: string): void;
  listen(fn: (sequence: string) => boolean): () => void;
  tmux: boolean;
}

export function probeGraphics(
  host: ProbeHost,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let heard = "";
    let done = false;
    const finish = (answer: boolean) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      stop();
      resolve(answer);
    };
    const stop = host.listen((sequence) => {
      const ours =
        sequence.includes(`_Gi=${PROBE_ID};`) || DA1_REPLY.test(sequence);
      if (!ours) {
        return false;
      }
      heard += sequence;
      const answer = graphicsAnswer(heard);
      if (answer !== null) {
        finish(answer);
      }
      return true;
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      host.write(graphicsProbe(host.tmux));
    } catch {
      finish(false);
    }
  });
}
