import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileLink, opensInBrowser, opensInViewer } from "../src/links";
import { paths } from "../src/paths";
import { freshHome } from "./support/helpers";

describe("fileLink", () => {
  test("names a file from the caller's directory as its absolute path", () => {
    freshHome();
    const dir = join(paths.home(), "work", "245");
    mkdirSync(dir, { recursive: true });
    const proof = join(dir, "proof.txt");
    writeFileSync(proof, "red, then green");
    expect(fileLink("proof.txt", dir)).toBe(proof);
    expect(fileLink("./245/proof.txt", join(paths.home(), "work"))).toBe(proof);
    expect(fileLink(proof, "/")).toBe(proof);
    expect(fileLink(`file://${proof}`, "/")).toBe(proof);
  });

  test("refuses a missing file, a folder and a web address", () => {
    freshHome();
    const dir = paths.home();
    expect(fileLink("nope.txt", dir)).toEqual(
      new Error(`${join(dir, "nope.txt")} is not a file on disk`),
    );
    expect(fileLink(".", dir)).toEqual(
      new Error(`${dir} is not a file on disk`),
    );
    expect(fileLink("https://example.test/proof", dir)).toEqual(
      new Error("https://example.test/proof is a web address, not a file"),
    );
  });
});

describe("opensInViewer", () => {
  test("images, recordings and PDFs go to the desktop; the rest do not", () => {
    for (const p of ["/w/shot@2x.PNG", "/w/demo.webm", "/w/report.pdf"]) {
      expect(opensInViewer(p)).toBe(true);
    }
    for (const p of ["/w/run.log", "/w/notes.md", "/w/x.command", "/w/a.app"]) {
      expect(opensInViewer(p)).toBe(false);
    }
  });
});

describe("opensInBrowser", () => {
  test("pages, most images, PDFs and web video are what Chromium shows", () => {
    for (const p of [
      "/w/architecture.HTML",
      "/w/index.htm",
      "/w/diagram.svg",
      "/w/shot.png",
      "/w/report.pdf",
      "/w/demo.webm",
    ]) {
      expect(opensInBrowser(p)).toBe(true);
    }
  });

  test("HEIC, TIFF, QuickTime and anything else are not", () => {
    for (const p of ["/w/a.heic", "/w/b.tiff", "/w/c.mov", "/w/notes.md"]) {
      expect(opensInBrowser(p)).toBe(false);
    }
  });
});
