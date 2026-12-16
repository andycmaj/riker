// A task's conversation as plain text, oldest first: what every agent (and
// the Assistant) reads back.

import { head } from "./docs";
import { placeHeard, TurnRole, type TurnRow } from "./types";

// full: nothing trimmed, and an agent turn keeps all three sections (a
// converted task's coding brief, core/agents.ts).
export function transcript(
  turns: TurnRow[],
  opts: { full?: boolean } = {},
): string {
  const cut = (body: string) => (opts.full ? body : head(body, 3000));
  return turns
    .map((turn) => {
      const at = turn.started_at.slice(0, 16).replace("T", " ");
      switch (turn.role) {
        case TurnRole.incoming:
          return `[${at}] ${turn.author} wrote:\n${cut(turn.body)}`;
        case TurnRole.you: {
          const place = placeHeard(turn.author);
          return place
            ? `[${at}] The owner wrote from ${place} (your answer goes back there: a few short lines, no tables):\n${turn.body}`
            : `[${at}] The owner typed:\n${turn.body}`;
        }
        case TurnRole.trigger:
          return `[${at}] (${turn.body})`;
        case TurnRole.action:
          return `[${at}] The owner ran the ${turn.author} action, which said:\n${cut(turn.body)}`;
        default: {
          const sent =
            turn.action_state === "sent"
              ? " (its draft was sent)"
              : turn.action_state === "retired"
                ? " (its draft was not sent)"
                : turn.action_state === "dismissed"
                  ? " (the owner dismissed its draft)"
                  : "";
          const said =
            opts.full && turn.did
              ? [turn.about, turn.did].filter(Boolean).join("\n")
              : (turn.did ?? turn.body);
          return `[${at}] You (the agent) answered${sent}:\n${said}\nNext steps: ${turn.next ?? ""}`;
        }
      }
    })
    .join("\n\n");
}
