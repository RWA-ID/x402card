// Self-serve merchant names: domain proof, names from the domain, takeover by
// whoever proves it, origins on the domain only, signed payout wallets, daily recheck.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Merchants, registrableDomain, slugCandidates, type Probe } from "./merchants.ts";
import { Store } from "./store.ts";
import { MemoryKV } from "./testing.ts";

function setup(taken: string[] = []) {
  const kv = new MemoryKV();
  const store = new Store(kv.asKV());
  const dns = new Map<string, string[]>();
  const files = new Map<string, unknown>();
  const probe: Probe = { txt: async (n) => dns.get(n) ?? [], wellKnown: async (d) => files.get(d) ?? null };
  let now = 1_800_000_000_000;
  const m = new Merchants({
    store,
    probe,
    slugFree: async (s) => !taken.includes(s),
    verifySignature: (_n, address, message, signature) => verifyMessage({ address, message, signature }),
    now: () => now,
  });
  return { m, store, dns, files, advance: (ms: number) => (now += ms) };
}

test("domains: registrable ICANN names only; names come from the domain", () => {
  assert.equal(registrableDomain("https://www.Acme.com/shop"), "acme.com");
  assert.equal(registrableDomain("acme.co.uk"), "acme.co.uk");
  for (const bad of ["shop.acme.com", "10.0.0.1", "localhost", "acme.local", "xn--80ak6aa92e.com", ""]) {
    assert.throws(() => registrableDomain(bad), bad);
  }
  assert.deepEqual(slugCandidates("acme.com"), ["acme", "acme-com"]);
  assert.deepEqual(slugCandidates("acme.co.uk"), ["acme", "acme-co-uk"]);
});

test("claim -> DNS TXT -> listed, with gateway records", async () => {
  const { m, store, dns } = setup();
  const c = await m.claim("ops@acme.com", "acme.com");
  assert.deepEqual(c.names, ["acme.xcard.eth", "acme-com.xcard.eth"]);
  assert.equal(c.dns.name, "_xcard.acme.com");
  await assert.rejects(m.verify("ops@acme.com", c.claim_id), /found neither/);
  await assert.rejects(m.verify("someone@else.com", c.claim_id), /no such claim/, "a claim is its claimant's");

  dns.set("_xcard.acme.com", ["v=spf1 -all", c.dns.value]);
  const v = await m.verify("ops@acme.com", c.claim_id);
  assert.equal(v.name, "acme.xcard.eth");
  assert.equal(v.level, "domain");
  assert.equal(v.verified_by, "dns");
  assert.deepEqual(await store.getRecords("acme.xcard.eth"), {
    "org.x402.origins": "https://acme.com",
    "org.xcard.verified": "domain",
    "org.xcard.domain": "acme.com",
  });
  assert.ok(!JSON.stringify(v).includes("ops@acme.com"), "the view never shows the owner's email");
  await assert.rejects(m.verify("ops@acme.com", c.claim_id), /no such claim/, "a claim is used once");
});

test("the well-known file proves it too; a taken name falls back to name-suffix", async () => {
  const { m, files } = setup(["acme"]);
  const c = await m.claim("a@acme.io", "acme.io");
  files.set("acme.io", { "xcard-verify": c.well_known.body["xcard-verify"] });
  const v = await m.verify("a@acme.io", c.claim_id);
  assert.equal(v.name, "acme-io.xcard.eth");
  assert.equal(v.verified_by, "well-known");
});

test("whoever proves the domain takes the name over", async () => {
  const { m, dns } = setup();
  const first = await m.claim("old@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [first.dns.value]);
  await m.verify("old@acme.com", first.claim_id);

  const second = await m.claim("new@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [second.dns.value]);
  const v = await m.verify("new@acme.com", second.claim_id);
  assert.equal(v.name, "acme.xcard.eth", "same name, new manager");
  assert.equal((await m.mine("new@acme.com")).length, 1);
  assert.equal((await m.mine("old@acme.com")).length, 0);
  await assert.rejects(m.setOrigins("old@acme.com", "acme", ["https://acme.com"]), /isn't one of your/);
});

test("origins stay on the verified domain", async () => {
  const { m, store, dns } = setup();
  const c = await m.claim("o@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [c.dns.value]);
  await m.verify("o@acme.com", c.claim_id);
  await m.setOrigins("o@acme.com", "acme", ["https://acme.com", "https://shop.acme.com"]);
  assert.equal((await store.getRecords("acme.xcard.eth") as Record<string, string>)["org.x402.origins"], "https://acme.com https://shop.acme.com");
  for (const bad of ["https://evilacme.com", "http://acme.com", "https://acme.com.evil.io", "https://acme.com/path", "https://acme.com:8443"]) {
    await assert.rejects(m.setOrigins("o@acme.com", "acme", [bad]), /./, bad);
  }
});

test("payout wallets need the wallet's own signature", async () => {
  const { m, store, dns } = setup();
  const c = await m.claim("o@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [c.dns.value]);
  await m.verify("o@acme.com", c.claim_id);
  const wallet = privateKeyToAccount(("0x" + "42".repeat(32)) as `0x${string}`);
  const other = privateKeyToAccount(("0x" + "43".repeat(32)) as `0x${string}`);
  const msg = Merchants.paytoMessage("acme", "eip155:8453", wallet.address);
  assert.match(msg, /acme\.xcard\.eth receives payments at 0x[0-9a-fA-F]{40} on eip155:8453/);

  await assert.rejects(m.addPayto("o@acme.com", "acme", { network: "eip155:8453", address: wallet.address, signature: await other.signMessage({ message: msg }) }), /isn't/);
  // A signature for another merchant's name doesn't carry over.
  const elsewhere = await wallet.signMessage({ message: Merchants.paytoMessage("other", "eip155:8453", wallet.address) });
  await assert.rejects(m.addPayto("o@acme.com", "acme", { network: "eip155:8453", address: wallet.address, signature: elsewhere }), /isn't/);

  const v = await m.addPayto("o@acme.com", "acme", { network: "eip155:8453", address: wallet.address, signature: await wallet.signMessage({ message: msg }) });
  assert.deepEqual(v.payto, [`eip155:8453:${wallet.address}`]);
  assert.equal((await store.getRecords("acme.xcard.eth") as Record<string, string>)["org.x402.payto"], `eip155:8453:${wallet.address}`);
  await m.removePayto("o@acme.com", "acme", `eip155:8453:${wallet.address}`);
  assert.equal((await store.getRecords("acme.xcard.eth") as Record<string, string>)["org.x402.payto"], undefined);
});

test("daily recheck: three misses suspend (records gone), a pass restores", async () => {
  const { m, store, dns, advance } = setup();
  const c = await m.claim("o@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [c.dns.value]);
  await m.verify("o@acme.com", c.claim_id);

  assert.deepEqual(await m.recheckDue(), [], "not due yet");
  dns.delete("_xcard.acme.com");
  for (let i = 1; i <= 3; i++) {
    advance(24 * 3600 * 1000);
    const [r] = await m.recheckDue();
    assert.equal(r.failures, i);
    assert.equal(r.status, i < 3 ? "active" : "suspended");
  }
  assert.equal(await store.getRecords("acme.xcard.eth"), null, "a suspended name serves nothing");

  dns.set("_xcard.acme.com", [c.dns.value]);
  advance(24 * 3600 * 1000);
  const [back] = await m.recheckDue();
  assert.equal(back.status, "active");
  assert.ok(await store.getRecords("acme.xcard.eth"));
});

test("removing a name unpublishes it", async () => {
  const { m, store, dns } = setup();
  const c = await m.claim("o@acme.com", "acme.com");
  dns.set("_xcard.acme.com", [c.dns.value]);
  await m.verify("o@acme.com", c.claim_id);
  await m.remove("o@acme.com", "acme");
  assert.equal(await store.getRecords("acme.xcard.eth"), null);
  assert.equal(await store.getHold("acme"), null);
  assert.equal(await m.get("acme"), null);
});
