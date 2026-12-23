import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnInstructions } from "../src/agents";
import { assistantSystem } from "../src/assistant";
import { DEFAULT_CONFIG, mergeConfig, type RikerConfig } from "../src/config";
import { managerSystem } from "../src/manager";
import type { Store } from "../src/store";
import {
  STYLE_MAX_CHARS,
  pluginStyleFiles,
  styleFile,
  styleNote,
  styleText,
} from "../src/styles";
import { freshHome } from "./support/helpers";

let store: Store;

const RULES = "Write plain English. Short sentences, active voice.";

function styleFileText(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: a style\nkeep-coding-instructions: true\n---\n\n${body}\n`;
}

// A fake ~/.claude with two installed plugins: one that brings a single
// style, and one that brings two, one of them through its manifest.
function fakeClaudeDir(): { plain: string; many: string } {
  const dir = mkdtempSync(join(tmpdir(), "riker-claude-"));
  const plain = join(dir, "plugins", "cache", "simple-english", "2.1.2");
  mkdirSync(join(plain, "output-styles"), { recursive: true });
  writeFileSync(
    join(plain, "output-styles", "simple-english.md"),
    styleFileText("simple-english", RULES),
  );
  const many = join(dir, "plugins", "cache", "styles", "1.0.0");
  mkdirSync(join(many, "output-styles"), { recursive: true });
  mkdirSync(join(many, ".claude-plugin"), { recursive: true });
  mkdirSync(join(many, "extra"), { recursive: true });
  writeFileSync(
    join(many, "output-styles", "terse.md"),
    styleFileText("terse", "Be terse."),
  );
  // No frontmatter name: the file's name is the style's.
  writeFileSync(join(many, "extra", "pirate.md"), "Talk like a pirate.\n");
  writeFileSync(
    join(many, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "styles", outputStyles: ["./extra/pirate.md"] }),
  );
  writeFileSync(
    join(dir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "simple-english@simple-english": [
          { scope: "user", installPath: plain },
        ],
        "styles@market": [{ scope: "user", installPath: many }],
      },
    }),
  );
  process.env.CLAUDE_CONFIG_DIR = dir;
  return { plain, many };
}

function withStyles(
  styles: NonNullable<RikerConfig["capabilities"]["styles"]>,
): RikerConfig {
  return {
    ...DEFAULT_CONFIG,
    capabilities: { ...DEFAULT_CONFIG.capabilities, styles },
  };
}

const saved = process.env.CLAUDE_CONFIG_DIR;
let plugins: { plain: string; many: string };

beforeEach(() => {
  store = freshHome();
  plugins = fakeClaudeDir();
});

afterEach(() => {
  if (saved === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

describe("finding a style", () => {
  test("a plugin's styles are output-styles/ and what its manifest names", () => {
    expect(pluginStyleFiles(plugins.many).sort()).toEqual(
      [
        join(plugins.many, "extra", "pirate.md"),
        join(plugins.many, "output-styles", "terse.md"),
      ].sort(),
    );
  });

  test("plugin:style names a style by its frontmatter name or file name", () => {
    expect(styleFile("simple-english:simple-english")).toEqual({
      file: join(plugins.plain, "output-styles", "simple-english.md"),
    });
    expect(styleFile("simple-english@simple-english:simple-english")).toEqual({
      file: join(plugins.plain, "output-styles", "simple-english.md"),
    });
    expect(styleFile("styles:pirate")).toEqual({
      file: join(plugins.many, "extra", "pirate.md"),
    });
  });

  test("a bare plugin name works only when it brings one style", () => {
    expect(styleFile("simple-english")).toEqual({
      file: join(plugins.plain, "output-styles", "simple-english.md"),
    });
    expect(styleFile("styles")).toEqual({
      error: "plugin styles brings 2 styles: name one as styles:<style>",
    });
  });

  test("an absolute .md path is read as it is", () => {
    const file = join(plugins.many, "extra", "pirate.md");
    expect(styleFile(file)).toEqual({ file });
    expect(styleFile(join(plugins.many, "nope.md"))).toEqual({
      error: "no such .md file",
    });
  });

  test("a missing plugin or style says which", () => {
    expect(styleFile("gone:gone")).toEqual({
      error: "plugin gone is not installed",
    });
    expect(styleFile("styles:loud")).toEqual({
      error: "plugin styles has no style loud",
    });
  });

  test("the text is the file without its frontmatter", () => {
    expect(styleText("simple-english:simple-english")).toBe(RULES);
    expect(styleText("gone:gone")).toBe("");
  });

  test("a style past the size cap is left out", () => {
    const file = join(plugins.many, "huge.md");
    writeFileSync(file, "x".repeat(STYLE_MAX_CHARS + 1));
    expect(styleText(file)).toBe("");
  });
});

describe("a role's style in its system prompt", () => {
  test("no style configured: no section", () => {
    expect(styleNote("assistant", DEFAULT_CONFIG)).toBe("");
    expect(assistantSystem(DEFAULT_CONFIG)).not.toContain("## Writing style");
  });

  test("each role gets only its own style", () => {
    const config = withStyles({
      assistant: "simple-english:simple-english",
      manager: "styles:terse",
      general: "styles:pirate",
    });
    const project = store.createProject({
      name: "Billing",
      tmuxSession: "billing",
      repos: ["acme/api"],
    });
    const home = assistantSystem(config);
    const manager = managerSystem(store, config, project);
    const general = turnInstructions(config);
    expect(home).toContain("## Writing style");
    expect(home).toContain(RULES);
    expect(home).not.toContain("Be terse.");
    expect(manager).toContain("Be terse.");
    expect(manager).not.toContain(RULES);
    expect(general).toContain("Talk like a pirate.");
    expect(general).not.toContain(RULES);
  });

  test("a role with a style keeps the rest of its prompt, the style last", () => {
    const config = withStyles({ assistant: "simple-english" });
    const plain = assistantSystem(DEFAULT_CONFIG);
    const styled = assistantSystem(config);
    expect(styled.startsWith(plain)).toBe(true);
    expect(styled.trimEnd().endsWith(RULES)).toBe(true);
  });

  test("a style not found leaves the prompt as it was", () => {
    const config = withStyles({ general: "gone:gone" });
    expect(turnInstructions(config)).toBe(turnInstructions(DEFAULT_CONFIG));
  });

  test("config.json's capabilities.styles is kept by the merge", () => {
    const merged = mergeConfig({
      capabilities: { styles: { assistant: "simple-english:simple-english" } },
    });
    expect(merged.capabilities.styles).toEqual({
      assistant: "simple-english:simple-english",
    });
    expect(mergeConfig({}).capabilities.styles).toEqual({});
  });
});
