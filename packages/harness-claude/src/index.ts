// Claude as a harness: its runtime (runtime.ts, headless `claude -p`).
// Claude's coding agent (interactive claude in tmux, its hooks) is still in
// core until the coding-agent interface is defined
// (docs/codex-app-server-plan.md, Harnesses).

export { claudeRuntime } from "./runtime";
