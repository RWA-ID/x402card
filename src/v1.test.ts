// /v1: API keys made from a session, scopes, reach, and what no token can do.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "./index.ts";
import { MemoryKV } from "./testing.ts";

const kv = new MemoryKV();
const env = {
  KV: kv.asKV(),
  ISSUER: "fake",
  MCP_ADMIN_TOKEN: "admin-token",
  APPROVAL_SECRET: "s",
  GATEWAY_SIGNER_KEY: "0x" + "11".repeat(32),
  RESEND_API_KEY: "re_test",
  APPROVAL_URL: "https://x-card.dev/approve#{id}",
  CONNECTIONS_KEY: "ab".repeat(32),
} as unknown as Env;

const sent: { to: string[]; text: string }[] = [];
const txt = new Map<string, string>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
    const name = new URL(url).searchParams.get("name")!;
    const v = txt.get(name);
    return Response.json(v ? { Answer: [{ type: 16, data: `"${v}"` }] } : {});
  }
  if (url.includes("/.well-known/xcard.json")) return new Response("", { status: 404 });
  if (url === "https://api.resend.com/emails") {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "e1" }), { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await worker.fetch(new Request("https://w" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

async function signIn(email: string): Promise<string> {
  await call("POST", "/auth/email/start", { email });
  const m = [...sent].reverse().find((s) => s.to[0] === email && /sign-in code/.test(s.text))!;
  const code = m.text.match(/(\d{3}) (\d{3})/)!.slice(1).join("");
  return (await call("POST", "/auth/email/verify", { email, code })).body.token;
}

test("v1: keys come from a session, are shown once, and act as that person", async () => {
  const session = await signIn("dev@v1test.com");

  // The spec and public policies need no token.
  const spec = await call("GET", "/v1/openapi.json");
  assert.equal(spec.status, 200);
  assert.ok(spec.body.paths["/v1/cards"].post);
  assert.equal((await call("GET", "/v1/cards")).status, 401);

  const made = await call("POST", "/v1/keys", { name: "ci" }, session);
  assert.equal(made.status, 201);
  const key: string = made.body.key;
  assert.match(key, /^xk_[0-9a-f]{48}$/);
  assert.deepEqual(made.body.scopes, ["cards:read", "cards:write"]);
  const listed = await call("GET", "/v1/keys", undefined, session);
  assert.equal(listed.body.keys.length, 1);
  assert.ok(!JSON.stringify(listed.body).includes(key.slice(11)), "the key is never listed");
  // Only a stored hash: the key's secret part isn't anywhere in KV.
  assert.ok(![...kv.dump()].some(([k, v]) => k.includes(key) || v.includes(key)));

  // A key can't make or revoke keys.
  assert.equal((await call("POST", "/v1/keys", {}, key)).status, 401);

  const me = await call("GET", "/v1/me", undefined, key);
  assert.equal(me.body.via, "key");
  assert.equal(me.body.email, "dev@v1test.com");

  const issued = await call("POST", "/v1/cards", { name: "builder", policy: { limit_tx: 40 } }, key);
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const name: string = issued.body.card.name;
  assert.equal(name, "builder.demo.xcard.eth");
  assert.match(issued.body.agent_token, /^x4c_/, "REST returns the new card's agent token to its issuer");
  assert.equal(issued.body.note, undefined);

  const cards = await call("GET", "/v1/cards", undefined, key);
  assert.deepEqual(cards.body.cards.map((c: any) => c.name), [name]);
  const pub = await call("GET", `/v1/policy/${name}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.records["card.limit.tx"], "40");

  // Tightening applies; loosening waits for the approver; no token approves or unfreezes.
  const tighter = await call("PATCH", `/v1/cards/${name}/policy`, { limit_tx: 30 }, key);
  assert.equal(tighter.status, 200, JSON.stringify(tighter.body));
  assert.equal((await call("GET", `/v1/policy/${name}`)).body.records["card.limit.tx"], "30");
  const looser = await call("PATCH", `/v1/cards/${name}/policy`, { limit_tx: 60 }, key);
  assert.equal(looser.status, 200, JSON.stringify(looser.body));
  assert.equal((await call("GET", `/v1/policy/${name}`)).body.records["card.limit.tx"], "30", "loosening didn't apply");
  const approvalId = JSON.stringify(looser.body).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  assert.ok(approvalId, "loosening opened an approval");
  assert.equal((await call("GET", `/v1/approvals/${approvalId}`, undefined, key)).status, 200);
  assert.equal((await call("POST", `/v1/approvals/${approvalId}`, { approve: true }, key)).status, 403);

  assert.equal((await call("POST", `/v1/cards/${name}/freeze`, { reason: "test" }, key)).status, 200);
  assert.equal((await call("POST", `/v1/cards/${name}/unfreeze`, {}, key)).status, 403);

  // Revoked = dead at once.
  assert.equal((await call("DELETE", `/v1/keys/${made.body.id}`, undefined, session)).status, 200);
  assert.equal((await call("GET", "/v1/cards", undefined, key)).status, 401);
});

test("v1: scopes and reach", async () => {
  const a = await signIn("a@v1scope.com");
  const b = await signIn("b@v1scope.com");
  const readOnly = (await call("POST", "/v1/keys", { scopes: ["cards:read"] }, a)).body.key;
  assert.equal((await call("POST", "/v1/cards", { name: "nope" }, readOnly)).status, 403);
  assert.equal((await call("POST", "/v1/keys", { scopes: ["root"] }, a)).status, 400);

  const aKey = (await call("POST", "/v1/keys", {}, a)).body.key;
  const card = (await call("POST", "/v1/cards", { name: "alpha" }, aKey)).body.card.name;
  const bKey = (await call("POST", "/v1/keys", {}, b)).body.key;
  assert.equal((await call("GET", `/v1/cards/${card}`, undefined, bKey)).status, 403, "another account's card");
  assert.equal((await call("GET", `/v1/cards/${card}`, undefined, readOnly)).status, 200, "the same person's read-only key");
  // Paying needs payments:write, which default keys don't have.
  assert.equal((await call("POST", `/v1/cards/${card}/pay`, { amount: 1, currency: "USD", mcc: "5734", merchant: "x" }, aKey)).status, 403);
  // A personal account can't run company CSV batches, whatever the key.
  const batchKey = (await call("POST", "/v1/keys", { scopes: ["batches:write"] }, a)).body.key;
  assert.equal((await call("POST", "/v1/batches", { csv: "name,holder_email\n" }, batchKey)).status, 403);
});

test("v1: an agent token reads and pays for its own card only", async () => {
  const s = await signIn("owner@v1agent.com");
  const key = (await call("POST", "/v1/keys", {}, s)).body.key;
  const one = await call("POST", "/v1/cards", { name: "one" }, key);
  const two = (await call("POST", "/v1/cards", { name: "two" }, key)).body.card.name;
  const agent: string = one.body.agent_token;
  const me = await call("GET", "/v1/me", undefined, agent);
  assert.equal(me.body.via, "agent");
  assert.equal(me.body.card, one.body.card.name);
  assert.equal((await call("GET", `/v1/cards/${one.body.card.name}`, undefined, agent)).status, 200);
  assert.equal((await call("GET", `/v1/cards/${two}`, undefined, agent)).status, 403);
  assert.equal((await call("POST", "/v1/cards", { name: "three" }, agent)).status, 403);
  assert.equal((await call("PATCH", `/v1/cards/${one.body.card.name}/policy`, { limit_tx: 1 }, agent)).status, 403);
});

test("v1: merchant names over the API", async () => {
  const s = await signIn("shop@v1merchant.com");
  const claim = await call("POST", "/v1/merchants/claims", { domain: "v1merchant.com" }, s);
  assert.equal(claim.status, 201, JSON.stringify(claim.body));
  assert.equal((await call("POST", `/v1/merchants/claims/${claim.body.claim_id}/verify`, undefined, s)).status, 422);
  txt.set(claim.body.dns.name, claim.body.dns.value);
  const v = await call("POST", `/v1/merchants/claims/${claim.body.claim_id}/verify`, undefined, s);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.name, "v1merchant.xcard.eth");

  // Public: the listing, and the records the gateway serves.
  const pub = await call("GET", "/v1/merchants/v1merchant");
  assert.equal(pub.body.domain, "v1merchant.com");
  assert.equal(pub.body.email, undefined);
  const recs = await call("GET", "/public/cards/v1merchant.xcard.eth");
  assert.equal(recs.body.records["org.x402.origins"], "https://v1merchant.com");

  // A default key can't touch merchant names; one with merchants:write can; agents never.
  const plain = (await call("POST", "/v1/keys", {}, s)).body.key;
  assert.equal((await call("GET", "/v1/merchants", undefined, plain)).status, 403);
  const mk = (await call("POST", "/v1/keys", { scopes: ["merchants:write", "cards:write"] }, s)).body.key;
  assert.equal((await call("GET", "/v1/merchants", undefined, mk)).body.merchants.length, 1);
  const agent = (await call("POST", "/v1/cards", { name: "shopbot" }, mk)).body.agent_token;
  assert.equal((await call("GET", "/v1/merchants", undefined, agent)).status, 403);

  // A merchant name can't then be taken as a card or a company name.
  assert.equal((await call("GET", "/api/names/v1merchant", undefined, "admin-token")).body.available, false);
  assert.equal((await call("DELETE", "/v1/merchants/v1merchant", undefined, mk)).status, 200);
  assert.equal((await call("GET", "/v1/merchants/v1merchant")).status, 404);
});

test("v1: a company's issuer connection is its operators', set from a session only", async () => {
  assert.equal((await call("POST", "/api/orgs", { slug: "v1co", name: "V1 Co", operators: ["ops@v1co.com"] }, "admin-token")).status, 201);
  const ops = await signIn("ops@v1co.com");
  const outsider = await signIn("someone@v1else.com");
  const key = (await call("POST", "/v1/keys", {}, ops)).body.key;

  const list = await call("GET", "/v1/issuers", undefined, key);
  assert.equal(list.body.issuers[0].id, "airwallex");
  assert.deepEqual(list.body.issuers[0].fields.map((f: any) => f.key), ["client_id", "api_key"]);

  const none = await call("GET", "/v1/org/issuer", undefined, ops);
  assert.equal(none.status, 200);
  assert.equal(none.body.connection, null);
  assert.equal((await call("GET", "/v1/org/issuer", undefined, outsider)).status, 403, "not an operator");
  const body = { issuer: "airwallex", environment: "sandbox", credentials: { client_id: "x", api_key: "y" } };
  assert.equal((await call("PUT", "/v1/org/issuer", body, key)).status, 403, "never with an API key");
  assert.equal((await call("PUT", "/v1/org/issuer", { ...body, issuer: "nope" }, ops)).status, 400);
  assert.equal((await call("PUT", "/v1/org/issuer", { ...body, credentials: { client_id: "x" } }, ops)).status, 400);
});
