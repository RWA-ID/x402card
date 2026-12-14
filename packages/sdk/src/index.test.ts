import { test } from "node:test";
import assert from "node:assert/strict";
import { XCard, DEFAULT_API_URL } from "./index.ts";

test("defaults to the public API and strips a trailing slash", () => {
  assert.equal(new XCard().apiUrl, DEFAULT_API_URL);
  assert.equal(new XCard({ apiUrl: "http://localhost:8787/" }).apiUrl, "http://localhost:8787");
});

test("never exposes the token", () => {
  const x = new XCard({ token: "x4c_secret" });
  assert.equal(x.authenticated, true);
  assert.ok(!JSON.stringify(x).includes("x4c_secret"));
});
