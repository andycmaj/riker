import { test } from "bun:test";

test("sets an editor and leaves it", () => {
  process.env.EDITOR = "nvim";
});
