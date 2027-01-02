// An issue's body as the sync writes it (sync-target.ts): Riker's text in
// marked sections, so a write replaces only the section that changed and
// leaves what a person wrote around them. Pure text, no GitHub.

// GitHub refuses a longer issue body, and a longer title.
export const BODY_LIMIT = 65_536;
const TITLE_LIMIT = 256;

const CUT =
  "\n\n(Cut here: GitHub limits an issue to 65,536 characters. The rest is in Riker.)";

export const Section = {
  parent: "parent",
  brief: "brief",
  prs: "prs",
  progress: "progress",
  plan: "plan",
} as const;
export type Section = (typeof Section)[keyof typeof Section];

const MARK = "riker-sync:";
const open = (s: Section) => `<!-- ${MARK}${s} -->`;
const close = (s: Section) => `<!-- /${MARK}${s} -->`;

// Names the item inside its own body, so an issue whose create was never
// answered is found again and not made twice.
export const itemMark = (item: string) =>
  `<!-- ${MARK}item ${encodeURIComponent(item)} -->`;

// Code and URLs as they are; outside them, an @name or a #number.
const LIVE =
  /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))|(`+)(?!`)(?:(?!\n[ \t]*\n)[^`])+\2(?!`)|https?:\/\/[^\s)>\]]+|(?<![\w`])@(?=[A-Za-z0-9])|(?<!&)#(?=\d)/gm;

// Riker's text with its mentions and issue numbers made plain words: on
// GitHub an @name notifies a stranger, and #12 links to whatever the
// issue's repo numbers 12. A zero-width space stops both and reads the
// same.
export function inert(text: string): string {
  return text
    .replaceAll(MARK, "riker-sync ")
    .replace(LIVE, (m) => (m === "@" || m === "#" ? `${m}\u200b` : m));
}

export function issueTitle(title: string): string {
  const line = title.replace(/\s+/g, " ").trim();
  return line.length > TITLE_LIMIT
    ? `${line.slice(0, TITLE_LIMIT - 1)}…`
    : line;
}

// `body` with one section's text replaced, or the section added at the end
// (none for no text).
// Text that would take the body past GitHub's limit is cut, and says so.
export function withSection(
  body: string,
  section: Section,
  text: string,
): string {
  const from = body.indexOf(open(section));
  const end = from < 0 ? -1 : body.indexOf(close(section), from);
  const whole = end >= 0;
  if (!whole && !text) {
    return body;
  }
  const before = whole ? body.slice(0, from) : body && `${body.trimEnd()}\n\n`;
  const after = whole ? body.slice(end + close(section).length) : "";
  const fenced = (t: string) =>
    `${before}${open(section)}\n${t}${t ? "\n" : ""}${close(section)}${after}`;
  const over = fenced(text).length - BODY_LIMIT;
  return over > 0
    ? fenced(text.slice(0, Math.max(0, text.length - over - CUT.length)) + CUT)
    : fenced(text);
}
