// The one door to codex: every codex process Riker starts is started here.
// The app-server: a Transport carries its lines (a spawned process in use,
// test/support/fake-server.ts in tests); the client frames them, pairs
// responses with requests, hands notifications to listeners and answers the
// server's own requests (approvals, tool calls) through one handler. When
// the transport ends, every request still waiting fails with why. And the
// owner's sign-in (`codex login`, in their terminal) and its state, under
// Riker's own Codex home (home.ts).

import { logger } from "@riker/core/log";
import {
  ClientMethod,
  ClientNotice,
  type InitializeParams,
  type RpcMessage,
} from "./protocol";
import { CODEX_BIN, codexEnv } from "./home";

const log = logger("codex");

export interface Transport {
  send(line: string): void;
  lines: AsyncIterable<string>;
  close(): void;
  // How the far end went away, once it has; code null until it is known.
  exit(): TransportExit;
}

export interface TransportExit {
  code: number | null;
  // Its last lines, where a process puts its reason.
  stderr: string;
}

export function describeExit(exit: TransportExit): string {
  return [exit.code === null ? "" : `exited ${exit.code}`, exit.stderr]
    .filter(Boolean)
    .join(": ");
}

export class AppServerError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

export type NoticeListener = (method: string, params: unknown) => void;
export type RequestHandler = (method: string, params: unknown) => unknown;

// JSON-RPC's own code for a method the receiver does not serve.
const NO_METHOD = -32601;
const HANDLER_FAILED = -32603;

export class AppServerClient {
  private next = 1;
  private pending = new Map<
    number,
    {
      method: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }
  >();
  private listeners = new Set<NoticeListener>();
  private handler: RequestHandler | null = null;
  private ended: string | null = null;
  private gone: TransportExit | null = null;
  // Resolves once the server is gone, with how it went.
  readonly closed: Promise<TransportExit>;

  constructor(private transport: Transport) {
    this.closed = this.read();
  }

  async initialize(clientInfo: InitializeParams["clientInfo"]): Promise<void> {
    await this.request(ClientMethod.initialize, {
      clientInfo,
      // Dynamic tools are experimental; the rest Riker uses is not.
      capabilities: { experimentalApi: true, requestAttestation: false },
    } satisfies InitializeParams);
    this.notify(ClientNotice.initialized);
  }

  request<R>(method: string, params: unknown): Promise<R> {
    if (this.ended !== null) {
      return Promise.reject(new AppServerError(this.ended));
    }
    const id = this.next++;
    return new Promise<R>((resolve, reject) => {
      this.pending.set(id, {
        method,
        resolve: (v) => resolve(v as R),
        reject,
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  onNotification(listener: NoticeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Server requests without a handler are refused as unknown methods, so
  // a turn waiting on one ends rather than hangs.
  setRequestHandler(handler: RequestHandler | null): void {
    this.handler = handler;
  }

  close(): void {
    this.transport.close();
  }

  private write(message: RpcMessage): void {
    try {
      this.transport.send(JSON.stringify(message));
    } catch (err) {
      log.warn("write failed", { method: message.method, err });
    }
  }

  // How the server went, once it has; null while it is up.
  exited(): TransportExit | null {
    return this.gone;
  }

  private async read(): Promise<TransportExit> {
    try {
      for await (const line of this.transport.lines) {
        if (line.trim()) {
          this.receive(line);
        }
      }
    } catch (err) {
      log.warn("read failed", { err });
    }
    const exit = this.transport.exit();
    this.gone = exit;
    const why = describeExit(exit);
    this.ended = why
      ? `codex app-server ended: ${why}`
      : "codex app-server ended";
    for (const [, waiting] of this.pending) {
      waiting.reject(new AppServerError(this.ended));
    }
    this.pending.clear();
    return exit;
  }

  private receive(line: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      log.warn("unreadable line", { line: line.slice(0, 200) });
      return;
    }
    if (message.method !== undefined && message.id !== undefined) {
      void this.answer(message.id, message.method, message.params);
      return;
    }
    if (message.id !== undefined) {
      const waiting = this.pending.get(Number(message.id));
      if (!waiting) {
        return;
      }
      this.pending.delete(Number(message.id));
      if (message.error) {
        waiting.reject(
          new AppServerError(
            `${waiting.method}: ${message.error.message}`,
            message.error.code,
          ),
        );
      } else {
        waiting.resolve(message.result);
      }
      return;
    }
    if (message.method !== undefined) {
      for (const listener of this.listeners) {
        try {
          listener(message.method, message.params);
        } catch (err) {
          log.warn("listener failed", { method: message.method, err });
        }
      }
    }
  }

  private async answer(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.handler) {
      this.write({
        id,
        error: { code: NO_METHOD, message: `${method}: not served` },
      });
      return;
    }
    try {
      const result = await this.handler(method, params);
      this.write({ id, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.write({ id, error: { code: HANDLER_FAILED, message } });
    }
  }
}

export interface SpawnOptions {
  bin?: string;
  cwd?: string;
  env?: Record<string, string>;
  // Another Codex home than Riker's own (a check against one signed in).
  codexHome?: string;
}

// Hooks and apps are off in Riker's Codex home already; the flags keep them
// off should that config.toml be edited by hand.
export const APP_SERVER_ARGS = [
  "app-server",
  "--disable",
  "hooks",
  "--disable",
  "apps",
];

const STDERR_KEPT = 2000;

export function spawnTransport(opts: SpawnOptions = {}): Transport {
  const proc = Bun.spawn([opts.bin ?? CODEX_BIN, ...APP_SERVER_ARGS], {
    cwd: opts.cwd,
    env: codexEnv(opts.env, opts.codexHome),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let stderr = "";
  let exitCode: number | null = null;
  void proc.exited.then((code) => {
    exitCode = code;
  });
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(
        -STDERR_KEPT,
      );
    }
  })();
  async function* lines(): AsyncIterable<string> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        yield buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    if (buffer) {
      yield buffer;
    }
    await proc.exited;
  }
  return {
    send: (line) => {
      void proc.stdin.write(`${line}\n`);
      void proc.stdin.flush();
    },
    lines: lines(),
    close: () => {
      try {
        void proc.stdin.end();
      } catch {
        // already closed
      }
      proc.kill();
    },
    exit: () => ({
      code: exitCode,
      stderr: stderr.trim().split("\n").slice(-3).join(" "),
    }),
  };
}

export interface SignIn {
  signedIn: boolean;
  // codex's own words: "Logged in using ChatGPT", "Not logged in".
  says: string;
}

// `codex login status` exits 0 when signed in.
export async function signInState(bin = CODEX_BIN): Promise<SignIn> {
  try {
    const proc = Bun.spawn([bin, "login", "status"], {
      env: codexEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const says = (out.trim() || err.trim()).split("\n").at(-1) ?? "";
    return { signedIn: code === 0, says };
  } catch (err) {
    return {
      signedIn: false,
      says: `${bin} not found: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// The owner's one sign-in, in their terminal: codex opens the browser.
export async function signIn(bin = CODEX_BIN): Promise<number> {
  const proc = Bun.spawn([bin, "login"], {
    env: codexEnv(),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exited;
}
