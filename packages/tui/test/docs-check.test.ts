// docs:check reads a rendered page's DOM: a section with an id'd element
// left empty fails it, and so does each error the console shim wrote in.
// These feed it DOM strings, so no browser is needed.

import { expect, test } from "bun:test";
import {
  browserCandidates,
  checkDom,
  ERROR_TAG,
  findBrowser,
  NO_BROWSER,
  withConsoleShim,
} from "../src/docs-check";
import { buildSite, SITE_PAGES } from "../src/site";

const page = (body: string, after = "") =>
  `<html><head></head><body>${body}</body>${after}</html>`;

test("a filled page passes", async () => {
  const dom = page(`
    <section id="map"><h2>Map</h2>
      <div id="panel"><b>picked</b></div>
      <svg id="mapSvg"><g><rect></rect></g></svg>
      <ul id="trs"><li>start</li></ul>
      <input id="q" type="search">
    </section>`);
  expect(await checkDom(dom)).toEqual({ empty: [], errors: [] });
});

test("an id'd element left empty in a section is named with its section", async () => {
  const dom = page(`
    <section id="map"><h2>Map</h2><div id="panel">  </div>
      <svg id="mapSvg"></svg></section>
    <section id="store"><table><tbody id="tables"></tbody></table></section>`);
  expect((await checkDom(dom)).empty).toEqual([
    "section #map: #panel is empty",
    "section #map: #mapSvg is empty",
    "section #store: #tables is empty",
  ]);
});

test("an empty section is named, an empty element outside one is not", async () => {
  const dom = page(`<div id="outside"></div><section id="bare"> </section>`);
  expect((await checkDom(dom)).empty).toEqual(["section #bare is empty"]);
});

test("data-may-be-empty and elements with no id pass empty", async () => {
  const dom = page(`
    <section id="ref"><h2>Ref</h2>
      <span id="filter-count" data-may-be-empty></span>
      <div class="spacer"></div>
    </section>`);
  expect((await checkDom(dom)).empty).toEqual([]);
});

test("each error the shim wrote is reported with its kind", async () => {
  const dom = page(
    `<section id="a"><p id="x">ok</p></section>`,
    `<${ERROR_TAG} kind="console.error">planted {"a":1} &lt;b&gt;</${ERROR_TAG}>` +
      `<${ERROR_TAG} kind="uncaught">ReferenceError: f is not defined
    at page.html:12:3</${ERROR_TAG}>`,
  );
  expect((await checkDom(dom)).errors).toEqual([
    'console.error: planted {"a":1} <b>',
    "uncaught: ReferenceError: f is not defined\n    at page.html:12:3",
  ]);
});

test("the shim goes first in <head>, before the page's own scripts", () => {
  for (const { file } of SITE_PAGES) {
    const html = withConsoleShim(buildSite()[file] ?? "");
    const head = html.indexOf("<head>") + "<head>".length;
    expect(html.indexOf("<script>")).toBe(head);
    expect(html).toContain(`createElement("${ERROR_TAG}")`);
  }
  expect(() => withConsoleShim("<html><body></body></html>")).toThrow(
    "no <head>",
  );
});

test("CHROME_PATH comes first, and a browser that will not start is skipped", async () => {
  const candidates = browserCandidates({ CHROME_PATH: "/nowhere/chrome" });
  expect(candidates[0]).toBe("/nowhere/chrome");
  expect(await findBrowser(["/nowhere/chrome", "/nowhere/chromium"])).toEqual({
    browser: null,
    failed: ["/nowhere/chrome", "/nowhere/chromium"],
  });
  expect(NO_BROWSER).toContain("CHROME_PATH");
});
