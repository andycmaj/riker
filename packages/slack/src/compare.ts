// What two transports found over the same stretch of Slack, side by side:
// the check before switching slack.transport that triage will be handed the
// same messages. Triage reads a message's id, thread, author side, DM flag
// and mention flag, so those are what must agree; the title and body are
// worded by each transport and are left out.

import type { NewMessage } from "@riker/core/store";

export interface PollDiff {
  both: number;
  // Found by one transport only, as external ids.
  onlyA: string[];
  onlyB: string[];
  // Found by both but read differently, one line each.
  differ: string[];
}

function triageView(m: NewMessage) {
  const meta = m.meta ?? {};
  return {
    thread: m.threadKey,
    fromMe: Boolean(m.fromMe),
    dm: Boolean(meta.dm),
    mention: Boolean(meta.mention),
  };
}

export function diffPolls(a: NewMessage[], b: NewMessage[]): PollDiff {
  const byId = (list: NewMessage[]) =>
    new Map(list.map((m) => [m.externalId, m]));
  const inA = byId(a);
  const inB = byId(b);
  const onlyA = [...inA.keys()].filter((id) => !inB.has(id)).sort();
  const onlyB = [...inB.keys()].filter((id) => !inA.has(id)).sort();
  const differ: string[] = [];
  let both = 0;
  for (const [id, ma] of inA) {
    const mb = inB.get(id);
    if (!mb) {
      continue;
    }
    both++;
    const va = triageView(ma);
    const vb = triageView(mb);
    const keys = (Object.keys(va) as (keyof typeof va)[]).filter(
      (k) => va[k] !== vb[k],
    );
    if (keys.length) {
      differ.push(
        `${id}: ${keys.map((k) => `${k} ${String(va[k])} vs ${String(vb[k])}`).join(", ")}`,
      );
    }
  }
  return { both, onlyA, onlyB, differ };
}

// Messages at or after a ts (unix seconds), so both sides cover one window.
export function since(list: NewMessage[], ts: number): NewMessage[] {
  return list.filter((m) => Number(m.meta?.ts ?? 0) >= ts);
}
