import { beforeEach, expect, test } from "bun:test";
import { firstTime, markNoticesSeen, Notice } from "../src/notices";
import { offerOnboarding } from "../src/doc-sync";
import { freshHome } from "./support/helpers";

beforeEach(() => {
  freshHome();
});

test("a notice is said once per home", () => {
  expect(firstTime(Notice.keysSequences)).toBe(true);
  expect(firstTime(Notice.keysSequences)).toBe(false);
});

test("a new home has seen every notice", () => {
  markNoticesSeen();
  expect(firstTime(Notice.keysSequences)).toBe(false);
});

test("the onboarding offer, a new install's first start, marks them seen", () => {
  expect(offerOnboarding()).toBe(true);
  expect(firstTime(Notice.keysSequences)).toBe(false);
});
