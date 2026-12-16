import type { Store } from "@riker/core/store";
import { beforeEach, expect, test } from "bun:test";
import { firstTime, markNoticesSeen, Notice } from "../src/notices";
import { offerOnboarding } from "../src/doc-sync";
import { freshHome } from "./support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

test("a notice is said once per home", () => {
  expect(firstTime(store, Notice.keysSequences)).toBe(true);
  expect(firstTime(store, Notice.keysSequences)).toBe(false);
});

test("a new home has seen every notice", () => {
  markNoticesSeen(store);
  expect(firstTime(store, Notice.keysSequences)).toBe(false);
});

test("the onboarding offer, a new install's first start, marks them seen", () => {
  expect(offerOnboarding(store)).toBe(true);
  expect(firstTime(store, Notice.keysSequences)).toBe(false);
});
