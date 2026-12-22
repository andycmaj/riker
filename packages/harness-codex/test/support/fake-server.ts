// An app-server in memory, as a Transport: tests script what each method
// answers and what it sends meanwhile (notifications, its own requests for
// approvals and tool calls), the way the real one did in
// docs/proof/codex-app-server-probe.md.

import type { Transport, TransportExit } from "@riker/harness-codex/client";
import type { RpcMessage } from "@riker/harness-codex/protocol";

export interface FakeContext {
  notify(method: string, params: unknown): void;
  // A request of the server's own; resolves with the client's answer.
  ask(method: string, params: unknown): Promise<RpcMessage>;
}

export type FakeHandler = (params: unknown, ctx: FakeContext) => unknown;

export class FakeAppServer implements Transport {
  readonly received: RpcMessage[] = [];
  private handlers = new Map<string, FakeHandler>();
  private queue: string[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  private nextAsk = 1000;
  private asked = new Map<number | string, (m: RpcMessage) => void>();
  private ending: TransportExit = { code: null, stderr: "" };

  constructor() {
    this.on("initialize", () => ({
      userAgent: "fake/0.172.0",
      platformFamily: "unix",
      platformOs: "macos",
    }));
  }

  on(method: string, handler: FakeHandler): this {
    this.handlers.set(method, handler);
    return this;
  }

  methods(): string[] {
    return this.received.flatMap((m) => (m.method ? [m.method] : []));
  }

  paramsOf(method: string): unknown[] {
    return this.received
      .filter((m) => m.method === method)
      .map((m) => m.params);
  }

  readonly ctx: FakeContext = {
    notify: (method, params) => this.push({ method, params }),
    ask: (method, params) => {
      const id = this.nextAsk++;
      return new Promise((resolve) => {
        this.asked.set(id, resolve);
        this.push({ id, method, params });
      });
    },
  };

  // The process dying: no more lines, and how it went.
  die(code: number | null = 137, stderr = ""): void {
    this.ending = { code, stderr };
    this.done = true;
    this.wake?.();
  }

  send(line: string): void {
    const message = JSON.parse(line) as RpcMessage;
    this.received.push(message);
    if (message.id !== undefined && message.method === undefined) {
      this.asked.get(message.id)?.(message);
      this.asked.delete(message.id);
      return;
    }
    if (message.id === undefined) {
      return;
    }
    const handler = message.method
      ? this.handlers.get(message.method)
      : undefined;
    const id = message.id;
    if (!handler) {
      this.push({
        id,
        error: {
          code: -32601,
          message: `fake: ${message.method} not scripted`,
        },
      });
      return;
    }
    void (async () => {
      try {
        const result = await handler(message.params, this.ctx);
        if (!this.done) {
          this.push({ id, result });
        }
      } catch (err) {
        this.push({
          id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    })();
  }

  close(): void {
    this.die(0);
  }

  exit(): TransportExit {
    return this.ending;
  }

  readonly lines: AsyncIterable<string> = this.read();

  private push(message: RpcMessage): void {
    if (this.done) {
      return;
    }
    this.queue.push(JSON.stringify(message));
    this.wake?.();
  }

  private async *read(): AsyncIterable<string> {
    while (true) {
      const line = this.queue.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (this.done) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }
}
