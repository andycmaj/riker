// Triage as a plugin: the engine's inbox worker calls next(), the desk's
// r and m call again() and fromHeld(), and every fresh message is offered
// to arrived() first. Core knows only the Triage interface (core/plugins.ts).

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Logger } from "@riker/core/log";
import { Plugin, type RikerPlugin, type Triage } from "@riker/core/plugins";
import { Log } from "@riker/core/services";
import { heldVerdict, linkByBranch, taskFromHeld, triage } from "./triage";
import { triageNext } from "./worker";

export function triageJudge(log?: Logger): Triage {
  return {
    arrived: (store, message) => {
      linkByBranch(store, message);
    },
    next: (store, seams, config) => triageNext(store, { seams, config, log }),
    again: (store, seams, message, config) =>
      triage(store, message, { seams, config, log }),
    fromHeld: (store, message, config) => {
      const answer = heldVerdict(store, message.id);
      return answer ? taskFromHeld(store, message, answer, config) : null;
    },
  };
}

export function triagePlugin(): RikerPlugin {
  return {
    name: "triage",
    layer: Layer.effect(
      Plugin,
      Effect.map(Log, (log) =>
        Plugin.of({ triage: triageJudge(log("triage")) }),
      ),
    ),
  };
}
