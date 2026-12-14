import { test } from "node:test";
import assert from "node:assert/strict";
import { NAMESPACES } from "./index.ts";

test("xcard.eth is the default namespace", () => {
  assert.equal(NAMESPACES[0], "xcard.eth");
});
