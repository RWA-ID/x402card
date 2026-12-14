import { test } from "node:test";
import assert from "node:assert/strict";
import { run, VERSION } from "./cli.ts";

test("--version prints the version", () => {
  assert.deepEqual(run(["--version"]), { code: 0, out: VERSION });
});

test("an unknown command fails", () => {
  assert.equal(run(["nope"]).code, 1);
});
