// Triage as a plugin: the engine's inbox worker calls next(), the desk's
// r and m call again() and fromHeld(), and every fresh message is offered
// to arrived() first. Core knows only the Triage interface (core/plugins.ts).

import type { RikerPlugin, Triage } from "@riker/core/plugins";
import { heldVerdict, linkByBranch, taskFromHeld, triage } from "./triage";
import { triageNext } from "./worker";

export function triageJudge(): Triage {
  return {
    arrived: (store, message) => {
      linkByBranch(store, message);
    },
    next: (store, seams, config) => triageNext(store, { seams, config }),
    again: (store, seams, message, config) =>
      triage(store, message, { seams, config }),
    fromHeld: (store, message, config) => {
      const answer = heldVerdict(store, message.id);
      return answer ? taskFromHeld(store, message, answer, config) : null;
    },
  };
}

export function triagePlugin(): RikerPlugin {
  return { name: "triage", triage: triageJudge() };
}
