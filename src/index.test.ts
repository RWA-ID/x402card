// The admin issue endpoint behind the approvals page's form.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { ethClient, httpsRedirect, type Env } from "./index.ts";
import { MemoryKV } from "./testing.ts";

const ADMIN = "admin-token";
const env = {
  KV: new MemoryKV().asKV(),
  ISSUER: "fake",
  MCP_ADMIN_TOKEN: ADMIN,
  APPROVAL_SECRET: "s",
  GATEWAY_SIGNER_KEY: "0x" + "11".repeat(32),
} as unknown as Env;

const call = (method: string, path: string, body?: unknown, token = ADMIN) =>
  worker.fetch(new Request("https://w" + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);

const policy = { limit_tx: 50, limit_monthly: 500, currencies: ["USD"], mcc_allow: ["5734"], approver: "alice.eth" };

test("POST /api/cards issues in the chosen namespace and returns a scoped token", async () => {
  for (const name of ["test.xcard.eth", "test.x402card.eth"]) {
    const r = await call("POST", "/api/cards", { name, policy });
    assert.equal(r.status, 201);
    const b = (await r.json()) as any;
    assert.equal(b.card.name, name);
    assert.match(b.agent_token, /^x4c_[0-9a-f]{64}$/);
    // The token reaches its own card over MCP, and nothing else.
    const mcp = (args: object) => call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_card", arguments: args } }, b.agent_token);
    assert.equal(((await (await mcp({})).json()) as any).result.structuredContent.card.name, name);
    const other = name.startsWith("test.xcard") ? "test.x402card.eth" : "test.xcard.eth";
    assert.ok(((await (await mcp({ name: other })).json()) as any).result.isError);
  }

  const pub = (await (await call("GET", "/public/cards/test.xcard.eth")).json()) as any;
  assert.equal(pub.records["card.limit.tx"], "50");
  const fleet = (await (await call("GET", "/api/cards")).json()) as any;
  assert.deepEqual(fleet.cards.map((c: any) => c.name).sort(), ["test.x402card.eth", "test.xcard.eth"]);

  const dup = await call("POST", "/api/cards", { name: "test.xcard.eth", policy });
  assert.equal(dup.status, 400);
  assert.equal(((await dup.json()) as any).error.code, "exists");
  assert.equal((await call("POST", "/api/cards", { name: "ai.xcard.eth", policy })).status, 400);
  assert.equal((await call("POST", "/api/cards", { policy })).status, 400);
  assert.equal((await call("POST", "/api/cards", { name: "x.xcard.eth", policy }, "x4c_nope")).status, 401);
});

test("plain http is redirected to https with its path and query; https and loopback are left alone", () => {
  const r = httpsRedirect(new URL("http://api.x-card.dev:8080/v1/x402?a=1"))!;
  assert.equal(r.status, 308);
  assert.equal(r.headers.get("Location"), "https://api.x-card.dev/v1/x402?a=1");
  assert.equal(httpsRedirect(new URL("https://api.x-card.dev/")), null);
  assert.equal(httpsRedirect(new URL("http://localhost:8787/health")), null);
});

test("a failing ETH_RPC_URL falls back to a public RPC", async () => {
  const real = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const host = new URL(typeof input === "string" ? input : input.url ?? String(input)).host;
    hosts.push(host);
    return host === "rpc.example"
      ? new Response('{"error":"account suspended"}', { status: 403 })
      : Response.json({ jsonrpc: "2.0", id: 1, result: "0x10" });
  }) as typeof fetch;
  try {
    assert.equal(await ethClient({ ETH_RPC_URL: "https://rpc.example/v2/k" }).getBlockNumber(), 16n);
    assert.deepEqual(hosts, ["rpc.example", "ethereum-rpc.publicnode.com"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("the public feed is cached at the edge for 15 s, never in the browser", async () => {
  const g = globalThis as any;
  const had = Object.getOwnPropertyDescriptor(g, "caches");
  let stored: Response | undefined;
  let puts = 0;
  const cache = {
    // As Cloudflare serves a hit: the zone's browser TTL has replaced max-age.
    match: async () => {
      if (!stored) return undefined;
      const r = stored.clone();
      const out = new Response(r.body, r);
      out.headers.set("Cache-Control", "public, max-age=14400");
      return out;
    },
    put: async (_k: string, r: Response) => { puts++; stored = r; },
  };
  Object.defineProperty(g, "caches", { value: { default: cache }, configurable: true });
  try {
    const first = await call("GET", "/public/feed");
    const second = await call("GET", "/public/feed");
    assert.equal(puts, 1);
    assert.equal(stored!.headers.get("Cache-Control"), "public, max-age=15");
    for (const r of [first, second]) assert.equal(r.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await second.json(), await first.json());
  } finally {
    if (had) Object.defineProperty(g, "caches", had); else delete g.caches;
  }
});
