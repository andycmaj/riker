// What a sync target implements: one tracker outside Riker that bound
// projects and their tasks are mirrored to (core/sync.ts). A plugin brings
// it in PluginContributions.syncTargets. It imports nothing, so a target's package
// and core's sync both take it without pulling in the engine.

// An item a target keeps for a project or a task: its own id there, and
// where the owner opens it.
export interface RemoteItem {
  id: string;
  url: string;
}

// What a target writes for a task. `ref` is always there, to name it; any
// other field is there only when it changed since the last good write.
// `state` is the target's own state, already mapped; `parent` is null when
// the task left every bound project.
export interface TaskFields {
  ref: string;
  title?: string;
  brief?: string;
  state?: string;
  prs?: string[];
  parent?: RemoteItem | null;
}

// The same for a project. `plan` is Markdown whose task links are already
// this target's item URLs.
export interface ProjectFields {
  name: string;
  title?: string;
  state?: string;
  description?: string;
  progress?: string;
  plan?: string;
}

// One project's binding as the owner approved it: the state maps core
// reads, and the target's own part, which core keeps as written.
export interface SyncSettings {
  target: string;
  taskStates: Record<string, string | string[]>;
  projectStates: Record<string, string | string[]>;
  targetSettings: Record<string, unknown>;
}

// A tracker outside Riker that a bound project's items are written to.
// Riker never reads an item back. A target keeps its token where its own
// plugin says (never config or the database).
export interface SyncTarget {
  name: string;
  // At most this many writes per sync tick; the rest wait for the next.
  writesPerTick?: number;
  // What the setup interview reads before it drafts a binding: the places,
  // fields and states it may name. `where` is the targetSettings so far.
  describe(where: Record<string, unknown>): Promise<string>;
  // What is wrong with a draft (a place, field or state that is not there).
  check(settings: SyncSettings): Promise<string[]>;
  // The one line the owner reads before approving: where items go and who
  // can see them.
  summary(settings: SyncSettings): string;
  // Where these settings write (a repo), for a target with more than one
  // place. An item written in one place is never updated under settings that
  // name another: it is created there, with every field.
  place?(settings: SyncSettings): string;
  // Creates the project's item, or updates `remote`. For an item the owner
  // adopted, `remote.id` is its URL, because core cannot know the
  // tracker's own id: resolve it (a Project's node id, say) and return
  // that id. Core stores what is returned and hands it back next time.
  putProject(
    fields: ProjectFields,
    remote: RemoteItem | null,
    settings: SyncSettings,
  ): Promise<RemoteItem>;
  putTask(
    fields: TaskFields,
    parent: RemoteItem | null,
    remote: RemoteItem | null,
    settings: SyncSettings,
  ): Promise<RemoteItem>;
}

// Thrown by a target that must not be called again until `until` (a rate
// limit): the whole target waits, not only the item.
export class SyncPaused extends Error {
  constructor(
    message: string,
    readonly until: Date,
  ) {
    super(message);
  }
}
