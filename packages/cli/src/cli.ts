#!/usr/bin/env node
// xcard: the X Card command line, on @xcard/sdk.
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_API_URL, PRICE_CAPS, XCard, XCardError, XCARD_PAY_TO, type PaymentTerms, type Policy, type Term, type X402Signer } from "@xcard/sdk";
import { defaultConfigPath, readConfig, removeConfig, writeConfig } from "./config.ts";

export const VERSION = "0.1.0";

export interface IO {
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  configPath?: string;
  /** Reads a secret (the API key) without echoing it. */
  readSecret?: (prompt: string) => Promise<string>;
  /** Asks yes/no. Undefined when nobody is there to answer. */
  confirm?: (question: string) => Promise<boolean>;
  /** Builds the payer from XCARD_PAYER_KEY; replaced in tests. */
  signer?: (env: Record<string, string | undefined>) => Promise<X402Signer>;
}

export interface Result {
  code: number;
  out: string;
  err?: string;
}

const HELP = `xcard ${VERSION}: the X Card command line (${DEFAULT_API_URL})

Account
  xcard login                      Sign in with an API key (from the console). Reads it from
                                   XCARD_TOKEN or asks for it; it is saved only on this machine.
  xcard logout                     Forget the saved key
  xcard whoami                     Who the key is, and its scopes

Cards
  xcard cards list
  xcard cards get <name>
  xcard cards issue <label> [policy] [--holder <email>]
  xcard cards policy <name> [policy] [--reason <text>]   tighten now, loosen via the approver
  xcard cards freeze <name> [--reason <text>]
  xcard cards transactions <name>
  xcard cards pay <name> --amount <n> --currency <USD> --mcc <code> --merchant <name>
                         [--url <https://…>] [--payee <ens name>] [--purpose <text>] [--request-id <id>]
  xcard cards funding <name> --amount <n> --currency <USD> [--purpose <text>]
  xcard approvals get <id>
  xcard batches preview <file.csv> | get <id> | start <id>
  xcard policy <name>              A card's public policy (no key needed)

  [policy]  --limit-tx <n> --limit-daily <n> --limit-monthly <n> --mcc <5734,7372>
            --payee <any|verified-or-escalate|verified-only> --payee-allow <names> --approver <email|0x…>

Merchants
  xcard merchants list | claim <domain> | verify <claim id> | get <slug> | origins <slug> <https://…>…

Card programs
  xcard programs list | claim <domain> | verify <claim id> | get <slug> | cards <slug>
  xcard programs wallet-message <slug> <address>
  xcard programs add-wallet <slug> <address> <signature>
  xcard programs remove-wallet <slug> <address>
  xcard programs webhook <slug> <url>
  xcard programs setup-card <name> --term <3|6|12> --limit-tx <n> --limit-monthly <n> --approver <x> [policy] [--ref <id>]   paid
  xcard programs renew <name> --term <3|6|12>                                                                            paid

Paid checks (x402, USDC on Base)
  xcard check payee <ens name> <https://origin> [--network <eip155:…> --pay-to <0x…>]
  xcard check policy <card name> --amount <n> --currency <USD> --mcc <code>
  xcard check tap <request.json>   {"url", "method", "headers": {"signature-input", "signature", …}}

  Paid commands sign with XCARD_PAYER_KEY (a Base wallet's private key) and ask before paying;
  --yes skips the question. Payments go only to X Card's Safe ${XCARD_PAY_TO}.

Options
  --api <url>    Another API (default ${DEFAULT_API_URL}, or XCARD_API_URL)
  --version`;

class Usage extends Error {}

const OPTIONS = {
  api: { type: "string" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  "limit-tx": { type: "string" },
  "limit-daily": { type: "string" },
  "limit-monthly": { type: "string" },
  mcc: { type: "string" },
  payee: { type: "string" },
  "payee-allow": { type: "string" },
  approver: { type: "string" },
  currencies: { type: "string" },
  holder: { type: "string" },
  reason: { type: "string" },
  amount: { type: "string" },
  currency: { type: "string" },
  merchant: { type: "string" },
  url: { type: "string" },
  purpose: { type: "string" },
  "request-id": { type: "string" },
  term: { type: "string" },
  ref: { type: "string" },
  network: { type: "string" },
  "pay-to": { type: "string" },
} as const;

type Flags = { [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]["type"] extends "boolean" ? boolean : string };

function num(v: string | undefined, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Usage(`--${flag} must be a number`);
  return n;
}

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === "") throw new Usage(`missing ${what}`);
  return v;
}

function policyFrom(f: Flags): Policy & { currencies?: string } {
  const p: Policy & { currencies?: string } = {
    limit_tx: num(f["limit-tx"], "limit-tx"),
    limit_daily: num(f["limit-daily"], "limit-daily"),
    limit_monthly: num(f["limit-monthly"], "limit-monthly"),
    mcc_allow: f.mcc,
    payee: f.payee as Policy["payee"],
    payee_allow: f["payee-allow"],
    approver: f.approver,
    currencies: f.currencies,
  };
  if (p.payee && !["any", "verified-or-escalate", "verified-only"].includes(p.payee)) throw new Usage("--payee is any, verified-or-escalate or verified-only");
  for (const k of Object.keys(p) as (keyof typeof p)[]) if (p[k] === undefined) delete p[k];
  return p;
}

function term(v: string | undefined): Term {
  const t = Number(need(v, "--term"));
  if (t !== 3 && t !== 6 && t !== 12) throw new Usage("--term is 3, 6 or 12");
  return t;
}

const usdc = (atomic: string | bigint) => (Number(atomic) / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
const print = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2));

async function defaultSigner(env: Record<string, string | undefined>): Promise<X402Signer> {
  const key = env.XCARD_PAYER_KEY?.trim();
  if (!key) throw new Usage("paid commands need XCARD_PAYER_KEY: the private key of a Base wallet holding USDC");
  const { privateKeyToAccount } = await import("viem/accounts");
  return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
}

export async function run(argv: string[], io: IO = { env: process.env }): Promise<Result> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    return { code: 2, out: "", err: `${(e as Error).message}\nTry xcard --help.` };
  }
  const f = parsed.values as Flags;
  const [cmd, sub, ...rest] = parsed.positionals;
  if (f.version) return { code: 0, out: VERSION };
  if (f.help || !cmd || cmd === "help") return { code: 0, out: HELP };

  const configPath = io.configPath ?? defaultConfigPath(io.env);
  const saved = await readConfig(configPath);
  const apiUrl = f.api ?? io.env.XCARD_API_URL ?? saved.apiUrl ?? DEFAULT_API_URL;
  const token = io.env.XCARD_TOKEN || saved.token;
  const client = (signer?: X402Signer) => new XCard({ apiUrl, token, signer, fetch: io.fetch });

  // A paid call: show the price and ask, unless --yes.
  const paying = async () => {
    const signer = await (io.signer ?? defaultSigner)(io.env);
    const confirm = async (t: PaymentTerms) => {
      if (f.yes) return true;
      if (!io.confirm) throw new Usage("this costs USDC: pass --yes to pay without being asked");
      return io.confirm(`Pay ${usdc(t.amount)} USDC on Base from ${signer.address} to X Card's Safe ${t.payTo}?`);
    };
    return { x: client(signer), confirm };
  };

  try {
    switch (cmd) {
      case "login": {
        const key = io.env.XCARD_TOKEN || (io.readSecret ? await io.readSecret("API key (from x-card.dev/console): ") : "");
        if (!key?.trim()) throw new Usage("no key: set XCARD_TOKEN or run xcard login in a terminal");
        const me = await new XCard({ apiUrl, token: key.trim(), fetch: io.fetch }).me();
        await writeConfig(configPath, { token: key.trim(), ...(apiUrl !== DEFAULT_API_URL ? { apiUrl } : {}) });
        return { code: 0, out: `Signed in as ${me.email ?? me.card ?? "this key"}${me.scopes?.length ? ` (${me.scopes.join(", ")})` : ""}. Saved to ${configPath}.` };
      }
      case "logout":
        await removeConfig(configPath);
        return { code: 0, out: "Signed out: the saved key is gone from this machine. Revoke it in the console if it may have leaked." };
      case "whoami":
        return { code: 0, out: print(await client().me()) };
      case "policy":
        return { code: 0, out: print(await client().policy(need(sub, "<name>"))) };

      case "cards": {
        const x = client();
        const name = rest[0];
        switch (sub) {
          case "list": return { code: 0, out: print(await x.cards.list()) };
          case "get": return { code: 0, out: print(await x.cards.get(need(name, "<name>"))) };
          case "transactions": return { code: 0, out: print(await x.cards.transactions(need(name, "<name>"))) };
          case "issue": {
            const policy = policyFrom(f);
            return { code: 0, out: print(await x.cards.issue({ name: need(name, "<label>"), ...(Object.keys(policy).length ? { policy } : {}), ...(f.holder ? { holder: f.holder } : {}) })) };
          }
          case "policy": {
            const change = { ...policyFrom(f), ...(f.reason ? { reason: f.reason } : {}) };
            if (!Object.keys(change).length) throw new Usage("pass what changes, e.g. --limit-tx 25");
            return { code: 0, out: print(await x.cards.setPolicy(need(name, "<name>"), change)) };
          }
          case "freeze": return { code: 0, out: print(await x.cards.freeze(need(name, "<name>"), f.reason)) };
          case "pay":
            return { code: 0, out: print(await x.cards.pay(need(name, "<name>"), {
              amount: need(num(f.amount, "amount"), "--amount"), currency: need(f.currency, "--currency"), mcc: need(f.mcc, "--mcc"),
              merchant: need(f.merchant, "--merchant"), merchant_url: f.url, payee_name: f.payee, purpose: f.purpose, request_id: f["request-id"],
            })) };
          case "funding":
            return { code: 0, out: print(await x.cards.requestFunding(need(name, "<name>"), { amount: need(num(f.amount, "amount"), "--amount"), currency: need(f.currency, "--currency"), purpose: f.purpose })) };
        }
        break;
      }
      case "approvals":
        if (sub === "get") return { code: 0, out: print(await client().approvals.get(need(rest[0], "<id>"))) };
        break;
      case "batches": {
        const x = client();
        if (sub === "preview") return { code: 0, out: print(await x.batches.preview(await readFile(need(rest[0], "<file.csv>"), "utf8"))) };
        if (sub === "get") return { code: 0, out: print(await x.batches.get(need(rest[0], "<id>"))) };
        if (sub === "start") return { code: 0, out: print(await x.batches.start(need(rest[0], "<id>"))) };
        break;
      }
      case "merchants": {
        const x = client();
        switch (sub) {
          case "list": return { code: 0, out: print(await x.merchants.list()) };
          case "claim": return { code: 0, out: print(await x.merchants.claim(need(rest[0], "<domain>"))) };
          case "verify": return { code: 0, out: print(await x.merchants.verify(need(rest[0], "<claim id>"))) };
          case "get": return { code: 0, out: print(await x.merchants.get(need(rest[0], "<slug>"))) };
          case "origins": return { code: 0, out: print(await x.merchants.setOrigins(need(rest[0], "<slug>"), need(rest.length > 1 ? rest.slice(1) : undefined, "<https://…> origins"))) };
        }
        break;
      }
      case "programs": {
        const [slug, arg2, arg3] = rest;
        switch (sub) {
          case "list": return { code: 0, out: print(await client().programs.list()) };
          case "claim": return { code: 0, out: print(await client().programs.claim(need(slug, "<domain>"))) };
          case "verify": return { code: 0, out: print(await client().programs.verify(need(slug, "<claim id>"))) };
          case "get": return { code: 0, out: print(await client().programs.get(need(slug, "<slug>"))) };
          case "cards": return { code: 0, out: print(await client().programs.cards(need(slug, "<slug>"))) };
          case "webhook": return { code: 0, out: print(await client().programs.setWebhook(need(slug, "<slug>"), need(arg2, "<url>"))) };
          case "wallet-message": return { code: 0, out: (await client().programs.walletMessage(need(slug, "<slug>"), need(arg2, "<address>"))).message };
          case "add-wallet": return { code: 0, out: print(await client().programs.addWallet(need(slug, "<slug>"), need(arg2, "<address>"), need(arg3, "<signature>"))) };
          case "remove-wallet": return { code: 0, out: print(await client().programs.removeWallet(need(slug, "<slug>"), need(arg2, "<address>"))) };
          case "setup-card": {
            const t = term(f.term);
            const p = policyFrom(f);
            const policy = { ...p, limit_tx: need(p.limit_tx, "--limit-tx"), limit_monthly: need(p.limit_monthly, "--limit-monthly"), approver: need(p.approver, "--approver") };
            const { x, confirm } = await paying();
            const r = await x.paid.setupCard({ name: need(slug, "<name>"), term: t, policy, ...(f.ref ? { issuer_ref: f.ref } : {}) }, { confirm });
            return { code: 0, out: print({ ...r.result, paid_usdc: usdc(r.amount), settlement: r.receipt?.transaction }) };
          }
          case "renew": {
            const t = term(f.term);
            const { x, confirm } = await paying();
            const r = await x.paid.renewCard(need(slug, "<name>"), t, { confirm });
            return { code: 0, out: print({ ...r.result, paid_usdc: usdc(r.amount), settlement: r.receipt?.transaction }) };
          }
        }
        break;
      }
      case "check": {
        const { x, confirm } = await paying();
        const ok = async (t: PaymentTerms) => confirm(t);
        let r;
        if (sub === "payee") {
          r = await x.paidRequest("/v1/x402/payee-check", { name: need(rest[0], "<ens name>"), origin: need(rest[1], "<https://origin>"), network: f.network, pay_to: f["pay-to"] }, { maxAmount: PRICE_CAPS.payeeCheck, confirm: ok });
        } else if (sub === "policy") {
          r = await x.paidRequest("/v1/x402/policy-check", { name: need(rest[0], "<card name>"), amount: need(num(f.amount, "amount"), "--amount"), currency: need(f.currency, "--currency"), mcc: need(f.mcc, "--mcc") }, { maxAmount: PRICE_CAPS.policyCheck, confirm: ok });
        } else if (sub === "tap") {
          const req = JSON.parse(await readFile(need(rest[0], "<request.json>"), "utf8"));
          r = await x.paidRequest("/v1/x402/tap-verify", req, { maxAmount: PRICE_CAPS.tapVerify, confirm: ok });
        } else break;
        return { code: 0, out: print({ ...(r.result as object), paid_usdc: usdc(r.amount), settlement: r.receipt?.transaction }) };
      }
    }
    return { code: 2, out: "", err: `Unknown command: ${[cmd, sub].filter(Boolean).join(" ")}. Try xcard --help.` };
  } catch (e) {
    if (e instanceof Usage) return { code: 2, out: "", err: `${e.message}. Try xcard --help.` };
    if (e instanceof XCardError) {
      const hint = e.status === 401 ? " (run xcard login)" : "";
      const paid = e.receipt ? `\nThis payment settled (${JSON.stringify(e.receipt)}): X Card records it and refunds it from its Safe.` : "";
      return { code: 1, out: "", err: `error ${e.code}: ${e.message}${hint}${paid}` };
    }
    return { code: 1, out: "", err: `error: ${(e as Error).message}` };
  }
}

// ---------- terminal ----------

async function readSecret(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    let s = "";
    for await (const chunk of stdin) s += chunk;
    return s.trim();
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let s = "";
    const done = (v: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      v instanceof Error ? reject(v) : resolve(v);
    };
    const onData = (c: string) => {
      for (const ch of c) {
        if (ch === "\r" || ch === "\n") return done(s);
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f") s = s.slice(0, -1);
        else s += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function confirm(question: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === "y" || a === "yes";
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const r = await run(process.argv.slice(2), {
    env: process.env,
    readSecret,
    confirm: process.stdin.isTTY ? confirm : undefined,
  });
  if (r.out) console.log(r.out);
  if (r.err) console.error(r.err);
  process.exitCode = r.code;
}
