// Writing styles: a Claude Code output style, from an installed plugin or a
// file, laid into a headless role's system prompt by config
// (capabilities.styles). Headless calls skip the user's settings, so their
// outputStyle never reaches them, and a plugin loaded there runs no hooks,
// so a style that a plugin's SessionStart hook injects is lost too. This
// reads the style's own file instead: the same text, with nothing run.
//
// A style is named the way Claude Code names one: "plugin:style"
// ("simple-english:simple-english"), a bare plugin name when it brings one
// style, or an absolute path to a .md file. One not found is logged and
// leaves the prompt as it was.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { type Role, pluginDir } from "./capabilities";
import type { RikerConfig } from "./config";
import { logger } from "./log";

const log = logger("styles");

// Past this, a style is a document, not a style: it is left out rather than
// crowding every turn's prompt.
export const STYLE_MAX_CHARS = 16_000;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

interface PluginManifest {
  outputStyles?: string | string[];
}

// The style's name: its frontmatter's, else its file's.
function styleName(file: string, text: string): string {
  const front = FRONTMATTER.exec(text)?.[1] ?? "";
  const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(front)?.[1];
  return name ?? basename(file, ".md");
}

function markdownIn(path: string): string[] {
  try {
    if (statSync(path).isFile()) {
      return path.endsWith(".md") ? [path] : [];
    }
    return readdirSync(path)
      .map((f) => join(path, f))
      .filter((f) => f.endsWith(".md") && statSync(f).isFile());
  } catch {
    return [];
  }
}

// The output style files a plugin brings: output-styles/ plus any its
// manifest names.
export function pluginStyleFiles(dir: string): string[] {
  let manifest: PluginManifest = {};
  try {
    const file = join(dir, ".claude-plugin", "plugin.json");
    manifest = JSON.parse(readFileSync(file, "utf8")) as PluginManifest;
  } catch {}
  const paths = ["output-styles", ...[manifest.outputStyles ?? []].flat()];
  return [...new Set(paths.flatMap((p) => markdownIn(join(dir, p))))];
}

// The file a style ref names, or why there is none.
export function styleFile(ref: string): { file: string } | { error: string } {
  if (isAbsolute(ref)) {
    return existsSync(ref) && ref.endsWith(".md")
      ? { file: ref }
      : { error: "no such .md file" };
  }
  const [plugin = "", wanted] = ref.split(":");
  const dir = pluginDir(plugin);
  if (!dir) {
    return { error: `plugin ${plugin} is not installed` };
  }
  const files = pluginStyleFiles(dir);
  if (wanted === undefined) {
    return files.length === 1
      ? { file: files[0]! }
      : {
          error: `plugin ${plugin} brings ${files.length} styles: name one as ${plugin}:<style>`,
        };
  }
  const file = files.find(
    (f) => styleName(f, readFileSync(f, "utf8")) === wanted,
  );
  return file ? { file } : { error: `plugin ${plugin} has no style ${wanted}` };
}

// A style's instructions: its file without the frontmatter.
export function styleText(ref: string): string {
  const found = styleFile(ref);
  if ("error" in found) {
    log.warn("style not found, none applied", { style: ref, why: found.error });
    return "";
  }
  const text = readFileSync(found.file, "utf8").replace(FRONTMATTER, "").trim();
  if (text.length > STYLE_MAX_CHARS) {
    log.warn("style too long, none applied", {
      style: ref,
      chars: text.length,
    });
    return "";
  }
  return text;
}

// The prompt section for a role's style, or "" when it has none.
export function styleNote(role: Role, config: RikerConfig): string {
  const ref = config.capabilities.styles?.[role];
  if (!ref) {
    return "";
  }
  const text = styleText(ref);
  return text
    ? [
        "## Writing style",
        "Write your answers, briefs, notes and documents in this style. It never changes code, commands, refs, paths, quoted text or JSON shapes Riker asks for.",
        "",
        text,
      ].join("\n")
    : "";
}

// The lines a system prompt ends with: none without a style, so a role with
// none keeps its prompt, and its prompt cache, exactly as before.
export function styleLines(role: Role, config: RikerConfig): string[] {
  const note = styleNote(role, config);
  return note ? ["", note] : [];
}
