// A sync target in memory for tests (core/sync.ts): every put is kept,
// and a test can make the next ones fail or pause, or a draft fail check.
import type {
  ProjectFields,
  RemoteItem,
  SyncTarget,
  TaskFields,
} from "../../src/sync-target";

export class FakeTarget implements SyncTarget {
  name = "fake";
  writesPerTick?: number;
  projects: { fields: ProjectFields; remote: RemoteItem | null }[] = [];
  tasks: {
    fields: TaskFields;
    parent: RemoteItem | null;
    remote: RemoteItem | null;
  }[] = [];
  fail: Error | null = null;
  private n = 0;

  describe(): Promise<string> {
    return Promise.resolve("states: Todo, Doing, Done");
  }
  checkErrors: string[] = [];
  check(): Promise<string[]> {
    return Promise.resolve(this.checkErrors);
  }
  summary(): string {
    return "items in the fake tracker";
  }
  private made(remote: RemoteItem | null): RemoteItem {
    if (remote) {
      return remote;
    }
    this.n += 1;
    return { id: `i${this.n}`, url: `https://tracker.example/i/${this.n}` };
  }
  putProject(fields: ProjectFields, remote: RemoteItem | null) {
    if (this.fail) {
      return Promise.reject(this.fail);
    }
    this.projects.push({ fields, remote });
    return Promise.resolve(this.made(remote));
  }
  putTask(
    fields: TaskFields,
    parent: RemoteItem | null,
    remote: RemoteItem | null,
  ) {
    if (this.fail) {
      return Promise.reject(this.fail);
    }
    this.tasks.push({ fields, parent, remote });
    return Promise.resolve(this.made(remote));
  }
}
