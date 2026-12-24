import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("an entrance fills backwards: a kept last frame overrules the element's own opacity and transform", () => {
  const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, "");
  assert.deepEqual(css.match(/animation(-fill-mode)?:[^;}]*\b(both|forwards)\b[^;}]*/g) ?? [], []);
});
