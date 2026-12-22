// The one door to codex: every codex process Riker starts is started here.
// The owner's sign-in (`codex login`, in their terminal) and its state
// (`codex login status`) run under Riker's own Codex home (home.ts).

import { CODEX_BIN, codexEnv } from "./home";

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
