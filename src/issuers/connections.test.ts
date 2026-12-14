// A company's own issuer: credentials sealed, checked before saving, never
// readable back, and the company's cards live on its issuer, not X Card's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CardService } from "../service.ts";
import { Store } from "../store.ts";
import { FakeIssuer, MemoryKV } from "../testing.ts";
import { Connections, open, seal } from "./connections.ts";
import type { IssuerAdapter } from "./registry.ts";

const KEY = "ab".repeat(32);

function fakeAdapter(byKey: Map<string, FakeIssuer>): IssuerAdapter {
  return {
    id: "fake",
    name: "Fake Issuing",
    fields: [{ key: "api_key", label: "API key" }],
    environments: ["sandbox", "production"],
    capabilities: () => ["issue", "limits", "freeze"],
    connect(creds) {
      let i = byKey.get(creds.api_key);
      if (!i) byKey.set(creds.api_key, (i = new FakeIssuer()));
      return i;
    },
    async check(issuer) {
      if (![...byKey.entries()].some(([k, v]) => v === issuer && k.startsWith("good_"))) throw new Error("401 invalid key");
    },
  };
}

function setup() {
  const kv = new MemoryKV();
  const store = new Store(kv.asKV());
  const issuers = new Map<string, FakeIssuer>();
  const conns = new Connections(store, kv.asKV(), KEY, { fake: fakeAdapter(issuers) });
  const platform = new FakeIssuer();
  const svc = new CardService(store, platform, {
    approvalSecret: "s",
    cardholderEmail: "agents@x-card.dev",
    approvalUrl: "https://x/approve#{id}",
    issuers: {
      forCard: (org, id) => conns.issuer(org, id),
      async forNew(org) {
        const c = await conns.get(org);
        return c ? { issuer: await conns.issuer(org, c.id), connection: c.id } : null;
      },
    },
  });
  return { kv, store, conns, svc, platform, issuers };
}

const records = { "card.limit.tx": "50", "card.limit.monthly": "500", "card.currencies": "USD", "card.approver": "boss@acme.com" };

test("sealed credentials: bound to their connection, unreadable without the key", async () => {
  const s = await seal(KEY, "conn-1", { api_key: "good_secret" });
  assert.ok(!s.includes("good_secret"));
  assert.deepEqual(await open(KEY, "conn-1", s), { api_key: "good_secret" });
  await assert.rejects(open(KEY, "conn-2", s), "copied onto another connection, it won't open");
  await assert.rejects(open("cd".repeat(32), "conn-1", s), "another key can't open it");
});

test("connect checks the credentials first and never stores them in the clear", async () => {
  const { kv, conns } = setup();
  await assert.rejects(conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "bad_key" } }), /didn't accept/);
  assert.equal(await conns.get("acme"), null, "nothing saved after a rejected check");
  await assert.rejects(conns.connect("acme", "ops@acme.com", { issuer: "nope", environment: "sandbox", credentials: {} }), /issuer: one of fake/);
  await assert.rejects(conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "staging", credentials: { api_key: "good_1" } }), /environment/);

  const v = await conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "good_1" } });
  assert.equal(v.issuer, "fake");
  assert.deepEqual(v.capabilities, ["issue", "limits", "freeze"]);
  assert.ok(!JSON.stringify(v).includes("good_1"), "the view has no credentials");
  assert.ok(![...kv.dump()].some(([, val]) => val.includes("good_1")), "KV has no plaintext credentials");
});

test("a company's cards are issued and run on its own issuer", async () => {
  const { conns, svc, platform, issuers, store } = setup();
  await conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "good_acme" } });
  const acmeIssuer = issuers.get("good_acme")!;

  const card = await svc.issueCard("maria.acme.xcard.eth", records, { org: "acme" });
  assert.equal(acmeIssuer.cards.size, 1, "on acme's issuer");
  assert.equal(platform.cards.size, 0, "not on X Card's");
  const ref = (await store.getCard("maria.acme.xcard.eth"))!;
  assert.equal(ref.connection, (await conns.get("acme"))!.id);

  await svc.freeze(card.name, "test");
  assert.equal([...acmeIssuer.cards.values()][0].status, "INACTIVE", "the freeze reached acme's issuer");

  // A company without a connection still issues on X Card's sandbox.
  await svc.issueCard("sam.beta.xcard.eth", records, { org: "beta" });
  assert.equal(platform.cards.size, 1);

  // New keys for the same issuer keep the same connection, so existing cards keep working.
  const before = (await conns.get("acme"))!.id;
  await conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "good_acme" } });
  assert.equal((await conns.get("acme"))!.id, before);

  // Disconnecting with live cards on it is refused.
  await assert.rejects(conns.disconnect("acme"), /cards are on this connection/);
});
