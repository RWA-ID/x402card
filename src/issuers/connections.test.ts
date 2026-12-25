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

test("a company links cards it already has on its issuer: by the issuer's id, never a card number", async () => {
  const { conns, svc, platform, issuers, store } = setup();
  // No issuer connected: nothing to link to.
  await assert.rejects(svc.issueCard("old.acme.xcard.eth", records, { org: "acme", existingCardId: "card_existing_1" }), /connect your company's card issuer/);
  await conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "good_acme" } });
  const acme = issuers.get("good_acme")!;
  acme.addExisting("card_existing_1");

  const card = await svc.issueCard("old.acme.xcard.eth", records, { org: "acme", existingCardId: "card_existing_1" });
  assert.equal(card.last4, "7788");
  assert.equal(acme.cards.size, 1, "nothing new was issued");
  assert.equal(platform.cards.size, 0);
  assert.ok(acme.cards.get("card_existing_1")!.controls.transaction_limits, "the policy was pushed to the issuer's controls");
  assert.equal((await store.getCard("old.acme.xcard.eth"))!.cardId, "card_existing_1");

  await assert.rejects(svc.issueCard("again.acme.xcard.eth", records, { org: "acme", existingCardId: "card_existing_1" }), /already old\.acme\.xcard\.eth/, "one name per card");
  await assert.rejects(svc.issueCard("nope.acme.xcard.eth", records, { org: "acme", existingCardId: "card_missing_9" }), /no card card_missing_9/);
  await assert.rejects(svc.issueCard("pan.acme.xcard.eth", records, { org: "acme", existingCardId: "4111111111111111" }), /card number/);
  await svc.freeze(card.name, "test");
  assert.equal(acme.cards.get("card_existing_1")!.status, "INACTIVE", "it runs on acme's issuer like any of its cards");
});

test("CSV: an issuer_card_id column links existing cards; a file with card numbers is refused whole", async () => {
  const { store, svc } = setup();
  const { previewBatch } = await import("../batch.ts");
  const org = { slug: "acme", name: "Acme", operators: ["ops@acme.com"], caps: { tx: 500, daily: 2000, monthly: 5000, cards: 50 }, createdAt: Date.now() };
  const ok = await previewBatch(svc, store, org as never, "ops@acme.com", "name,holder_email,limit_tx,limit_monthly,issuer_card_id\nana,ana@acme.com,50,500,card_abc123\nben,ben@acme.com,50,500,card_abc123\n");
  assert.equal(ok.rows[0].status, "pending");
  assert.equal(ok.rows[0].issuer_card_id, "card_abc123");
  assert.match(ok.rows[1].error ?? "", /already in the file/);
  await assert.rejects(previewBatch(svc, store, org as never, "ops@acme.com", "name,holder_email,limit_tx,limit_monthly,issuer_card_id\nana,ana@acme.com,50,500,4111 1111 1111 1111\n"), /card numbers/);
});

test("the minute check reads company issuers only; sandbox cards aren't polled", async () => {
  const { store, conns, svc, platform, issuers } = setup();
  const c = await conns.connect("acme", "ops@acme.com", { issuer: "fake", environment: "sandbox", credentials: { api_key: "good_1" } });
  const own = issuers.get("good_1")!;
  own.addExisting("own_card");
  platform.addExisting("sandbox_card");
  await store.putCard("bot.acme.xcard.eth", { cardholderId: "h", cardId: "own_card", createdAt: 0, org: "acme", connection: c.id });
  await store.putCard("solo.xcard.eth", { cardholderId: "h", cardId: "sandbox_card", createdAt: 0 });
  for (const l of ["bot.acme.xcard.eth", "solo.xcard.eth"]) await store.putRecords(l, { ...records, "card.status": "active" });

  const read: string[] = [];
  for (const i of [own, platform]) {
    const list = i.listTransactions.bind(i);
    i.listTransactions = async (id: string) => { read.push(id); return list(id); };
  }
  await svc.checkAll();
  assert.deepEqual(read, ["own_card"]);
});
