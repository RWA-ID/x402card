import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { encodeHeader, USDC_BASE, XCARD_PAY_TO } from "@xcard/sdk";
import { run, VERSION, type IO } from "./cli.ts";

// Hardhat's well-known account #0: a test key that never holds funds.
const payer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");

type Seen = { url: string; method: string; auth?: string; body?: any; payment?: string };
function api(reply: (s: Seen, n: number) => Response) {
  const seen: Seen[] = [];
  const fetch = (async (u: string | URL | Request, init: RequestInit = {}) => {
    const h = (init.headers ?? {}) as Record<string, string>;
    const s: Seen = { url: String(u), method: init.method ?? "GET", auth: h.Authorization, body: init.body ? JSON.parse(String(init.body)) : undefined, payment: h["PAYMENT-SIGNATURE"] };
    seen.push(s);
    return reply(s, seen.length);
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json", ...headers } });
const challenge = (amount = "5000") => json({}, 402, { "PAYMENT-REQUIRED": encodeHeader({ x402Version: 2, resource: { url: "x" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount, payTo: XCARD_PAY_TO, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" } }] }) });
const settled = (v: unknown) => json(v, 200, { "PAYMENT-RESPONSE": encodeHeader({ success: true, transaction: "0xfeed" }) });

async function io(over: Partial<IO> = {}): Promise<IO> {
  const dir = await mkdtemp(join(tmpdir(), "xcard-cli-"));
  return { env: {}, configPath: join(dir, "config.json"), signer: async () => payer, ...over };
}

test("--version and --help", async () => {
  assert.deepEqual(await run(["--version"], await io()), { code: 0, out: VERSION });
  const h = await run(["--help"], await io());
  assert.equal(h.code, 0);
  assert.match(h.out, /xcard programs setup-card/);
});

test("unknown commands and bad flags are usage errors (exit 2)", async () => {
  assert.equal((await run(["nope"], await io())).code, 2);
  assert.equal((await run(["cards", "list", "--bogus"], await io())).code, 2);
  assert.equal((await run(["cards", "get"], await io())).code, 2, "missing <name>");
});

test("login checks the key, saves it 0600, never prints it; whoami then uses it; logout forgets it", async () => {
  const { fetch, seen } = api(() => json({ email: "ops@acme.com", scopes: ["cards:read"] }));
  const o = await io({ fetch, readSecret: async () => "xk_secret_123" });
  const login = await run(["login"], o);
  assert.equal(login.code, 0);
  assert.match(login.out, /ops@acme\.com \(cards:read\)/);
  assert.ok(!login.out.includes("xk_secret_123"), "the key is never printed");
  assert.equal(seen[0].auth, "Bearer xk_secret_123");
  assert.equal((await stat(o.configPath!)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(o.configPath!, "utf8")).token, "xk_secret_123");

  const who = await run(["whoami"], { ...o, readSecret: undefined });
  assert.equal(who.code, 0);
  assert.equal(seen[1].auth, "Bearer xk_secret_123");

  assert.equal((await run(["logout"], o)).code, 0);
  await assert.rejects(stat(o.configPath!));
});

test("a refused key isn't saved", async () => {
  const { fetch } = api(() => json({ error: { code: "unauthorized", message: "bad token" } }, 401));
  const o = await io({ fetch, readSecret: async () => "xk_wrong" });
  const r = await run(["login"], o);
  assert.equal(r.code, 1);
  assert.match(r.err!, /unauthorized.*xcard login/);
  await assert.rejects(stat(o.configPath!));
});

test("cards issue turns flags into a policy", async () => {
  const { fetch, seen } = api(() => json({ name: "researcher.acme.xcard.eth" }, 201));
  const r = await run(["cards", "issue", "researcher", "--limit-tx", "50", "--limit-monthly", "500", "--mcc", "5734,7372", "--payee", "verified-only", "--approver", "ops@acme.com", "--holder", "ana@acme.com"], await io({ fetch, env: { XCARD_TOKEN: "xk_env" } }));
  assert.equal(r.code, 0);
  assert.equal(seen[0].auth, "Bearer xk_env");
  assert.deepEqual(seen[0].body, { name: "researcher", policy: { limit_tx: 50, limit_monthly: 500, mcc_allow: "5734,7372", payee: "verified-only", approver: "ops@acme.com" }, holder: "ana@acme.com" });
  assert.equal((await run(["cards", "issue", "x", "--payee", "whatever"], await io({ fetch }))).code, 2);
  assert.equal((await run(["cards", "issue", "x", "--limit-tx", "lots"], await io({ fetch }))).code, 2);
});

test("API errors exit 1 with the API's code", async () => {
  const { fetch } = api(() => json({ error: { code: "forbidden", message: "needs cards:write" } }, 403));
  const r = await run(["cards", "freeze", "a.acme.xcard.eth"], await io({ fetch }));
  assert.equal(r.code, 1);
  assert.equal(r.err, "error forbidden: needs cards:write");
});

test("paid check: asks first, pays only on yes, never sends the API key", async () => {
  const asked: string[] = [];
  const { fetch, seen } = api((s) => (s.payment ? settled({ ok: true }) : challenge()));
  const base = { fetch, env: { XCARD_TOKEN: "xk_not_for_paid" } };

  const no = await run(["check", "policy", "r.xcard.eth", "--amount", "12.5", "--currency", "USD", "--mcc", "5734"], await io({ ...base, confirm: async (q) => { asked.push(q); return false; } }));
  assert.equal(no.code, 1);
  assert.match(no.err!, /declined/);
  assert.match(asked[0], /Pay 0\.005 USDC on Base from 0xf39F.* to X Card's Safe 0x5A578eDdD28Bac066464BB2462ff052a65103602\?/);
  assert.equal(seen.length, 1, "nothing sent with a payment");

  const yes = await run(["check", "policy", "r.xcard.eth", "--amount", "12.5", "--currency", "USD", "--mcc", "5734"], await io({ ...base, confirm: async () => true }));
  assert.equal(yes.code, 0);
  assert.deepEqual(JSON.parse(yes.out), { ok: true, paid_usdc: "0.005", settlement: "0xfeed" });
  assert.ok(seen[2].payment, "the second request carries the payment");
  assert.ok(seen.every((s) => s.auth === undefined), "the API key never goes with a paid call");
});

test("paid commands with nobody to ask need --yes", async () => {
  const { fetch, seen } = api((s) => (s.payment ? settled({ name: "a.acme.xcard.eth", term_months: 3, term_ends_at: "2027-09-14T00:00:00.000Z", restored: false }) : challenge("1000000")));
  const refused = await run(["programs", "renew", "a.acme.xcard.eth", "--term", "3"], await io({ fetch }));
  assert.equal(refused.code, 2);
  assert.match(refused.err!, /--yes/);
  assert.equal(seen.length, 1);
  const paid = await run(["programs", "renew", "a.acme.xcard.eth", "--term", "3", "--yes"], await io({ fetch }));
  assert.equal(paid.code, 0);
  assert.equal(JSON.parse(paid.out).paid_usdc, "1");
  assert.equal(seen.length, 3);
  assert.ok(seen[2].payment);
  assert.deepEqual(seen[2].body, { term: 3 });
});

test("setup-card needs its policy minimum and a valid term before anything is sent", async () => {
  const { fetch, seen } = api(() => challenge("1000000"));
  assert.equal((await run(["programs", "setup-card", "a.acme.xcard.eth", "--term", "4", "--limit-tx", "1", "--limit-monthly", "2", "--approver", "x@y.z", "--yes"], await io({ fetch }))).code, 2);
  assert.equal((await run(["programs", "setup-card", "a.acme.xcard.eth", "--term", "3", "--limit-tx", "1", "--yes"], await io({ fetch }))).code, 2);
  assert.equal(seen.length, 0);
});

test("paid commands without XCARD_PAYER_KEY explain what's needed", async () => {
  const r = await run(["check", "payee", "shop.xcard.eth", "https://shop.example", "--yes"], { env: {}, configPath: join(await mkdtemp(join(tmpdir(), "xcard-cli-")), "c.json") });
  assert.equal(r.code, 2);
  assert.match(r.err!, /XCARD_PAYER_KEY/);
});

test("batches preview reads the CSV file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xcard-cli-"));
  await writeFile(join(dir, "team.csv"), "label,holder\nana,ana@acme.com\n");
  const { fetch, seen } = api(() => json({ id: "b1" }));
  const r = await run(["batches", "preview", join(dir, "team.csv")], await io({ fetch }));
  assert.equal(r.code, 0);
  assert.deepEqual(seen[0].body, { csv: "label,holder\nana,ana@acme.com\n" });
});
