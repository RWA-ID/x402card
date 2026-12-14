// Card programs: an issuer sets up X Card names for the cards it issues, paying
// per card term over x402 (USDC on Base). No contract, no account to keep.
//
//   register  free, once: prove the issuer's domain (DNS TXT or the well-known
//             file, as merchants do) -> its namespace <slug>.xcard.eth; then sign
//             with each wallet it pays from on Base.
//   setup     POST /v1/x402/cards, paid. The wallet that pays is the credential:
//             only a registered wallet of that namespace's program can create
//             or renew names in it, so nobody can pay to impersonate an issuer.
//   renew     extends from the current end (or now, if it has passed).
//   terms     reminders 14 and 3 days before the end; at the end the card is
//             frozen for a 14-day grace; then its records stop being served and
//             the name is held 90 days for a renewal, then released.
//
// A program that connected its issuer account (issuers/connections.ts) has its
// cards issued there. Otherwise its cards are "attached": X Card publishes the
// name and policy, runs approvals and freezes, and tells the issuer by signed
// webhook; the issuer enforces on its own platform.
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { parseRecords, type TextRecords } from "@xcard/core";
import type { AuthorizationControls } from "./airwallex/issuing.ts";
import { FAILS_TO_SUSPEND, PARENT, RECHECK_MS, newToken, proofInstructions, proveDomain, registrableDomain, slugCandidates, type Probe } from "./merchants.ts";
import { ServiceError, type CardService, type ChargeResult, type Issuer } from "./service.ts";
import type { Org, Store } from "./store.ts";
import type { Priced } from "./x402.ts";
import type { Mailer } from "./auth/mail.ts";

export const TERMS = {
  3: { months: 3, amount: "1000000" },
  6: { months: 6, amount: "1750000" },
  12: { months: 12, amount: "3000000" },
} as const;
export type Term = keyof typeof TERMS;
export const GRACE_MS = 14 * 86400_000;
export const HOLD_MS = 90 * 86400_000;
export const REMIND_DAYS = [14, 3] as const;
export const MAX_WALLETS = 5;
/** A program's cards carry the issuer's own limits; X Card funds nothing, so its caps don't bind. */
const PROGRAM_CAPS = { tx: 1e9, daily: 1e9, monthly: 1e9, cards: 1e9 };

const policySchema = {
  type: "object",
  description: "The card's public policy (published as its ENS text records). Limits in the card's currency.",
  properties: {
    limit_tx: { type: "number", description: "Most per payment" },
    limit_monthly: { type: "number", description: "Most per calendar month" },
    limit_daily: { type: "number" },
    currencies: { type: "string", description: "Comma-separated ISO 4217; USD if left out" },
    mcc_allow: { type: "string", description: "Comma-separated merchant category codes; empty = any" },
    payee: { type: "string", enum: ["any", "verified-or-escalate", "verified-only"] },
    payee_allow: { type: "string" },
    approver: { type: "string", description: "Email, ENS name or address that approves anything over the limits" },
  },
  required: ["limit_tx", "limit_monthly", "approver"],
};

/** The x402 terms of a card setup or renewal for one term. */
export function cardPrice(kind: "setup" | "renew", term: Term): Priced {
  const months = TERMS[term].months;
  const termProp = { type: "integer", enum: [3, 6, 12], description: "Months: 3 ($1.00), 6 ($1.75) or 12 ($3.00)" };
  return kind === "setup"
    ? {
        amount: TERMS[term].amount,
        description: `Set up an X Card name and public policy for a card your program issues, ${months} months included`,
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "<card>.<program>.xcard.eth; the program must be registered with the paying wallet" },
            term: termProp,
            policy: policySchema,
            issuer_ref: { type: "string", description: "Your own id for the card, echoed in webhooks" },
          },
          required: ["name", "term", "policy"],
        },
        example: { name: "agent-7.acme.xcard.eth", term, policy: { limit_tx: 50, limit_monthly: 500, approver: "ops@acme.com" }, issuer_ref: "card_123" },
        output: { type: "object", properties: { card: { type: "object" }, term_months: { type: "integer" }, term_ends_at: { type: "string" }, agent_token: { type: "string" } }, required: ["card", "term_ends_at", "agent_token"] },
        outputExample: { card: { name: "agent-7.acme.xcard.eth", status: "active" }, term_months: term, term_ends_at: "2027-03-14T18:00:00.000Z", agent_token: "x4c_…" },
      }
    : {
        amount: TERMS[term].amount,
        description: `Renew an X Card program card for ${months} more months, from its current end`,
        input: { type: "object", properties: { term: termProp }, required: ["term"] },
        example: { term },
        output: { type: "object", properties: { name: { type: "string" }, term_months: { type: "integer" }, term_ends_at: { type: "string" }, restored: { type: "boolean" } }, required: ["name", "term_ends_at"] },
        outputExample: { name: "agent-7.acme.xcard.eth", term_months: term, term_ends_at: "2027-06-14T18:00:00.000Z", restored: false },
      };
}

export interface Program {
  slug: string;
  domain: string;
  email: string;
  token: string;
  /** Base wallets (checksummed) whose payments may set up and renew this program's cards. */
  wallets: string[];
  webhook?: { url: string; secret: string; lastStatus?: number; lastAt?: number };
  createdAt: number;
  /** Daily domain recheck: suspended after FAILS_TO_SUSPEND misses in a row; a suspended program can't set up or renew cards. */
  status?: "active" | "suspended";
  lastCheckedAt?: number;
  failures?: number;
}

/** A payment that settled but whose work failed: kv x402owed:<tx> until someone refunds it. */
export interface Owed {
  tx: string;
  receipt: Record<string, unknown>;
  payer?: string;
  name: string;
  why: string;
  at: number;
  alertedAt?: number;
  resolved?: { at: number; note: string };
}

/** What a program card keeps beside its CardRef: kv pterm:<label>. */
export interface ProgramTerm {
  program: string;
  endsAt: number;
  reminded: number[];
  /** Frozen because the term ended (not by a person or the anomaly rules). */
  termFrozen?: boolean;
  /** Records stopped being served at this time; kept here for a renewal. */
  lapsedAt?: number;
  records?: TextRecords;
  issuerRef?: string;
}

export class ProgramError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ProgramDeps {
  store: Store;
  probe: Probe;
  /** Lazy: the card service itself builds AttachedIssuers from this module. */
  svc(): CardService;
  /** Free for a new program: not reserved, no card, no company, no hold but a merchant listing of this same domain. */
  slugFree(slug: string, domain: string): Promise<boolean>;
  verifySignature(network: string, address: Address, message: string, signature: Hex): Promise<boolean>;
  mintAgentToken(label: string): Promise<string>;
  /** Email for suspensions and refund alerts; none in local dev. */
  mail?: Mailer;
  /** Where refund alerts go. */
  alertTo?: string;
  /** Sends one webhook; resolves to the HTTP status (0 = unreachable). */
  post?(url: string, body: string, headers: Record<string, string>): Promise<number>;
  now?: () => number;
}

export const walletMessage = (slug: string, address: string) =>
  `X Card: the ${slug}.${PARENT} card program pays from ${getAddress(address)} on eip155:8453.`;

const addMonths = (t: number, m: number) => {
  const d = new Date(t);
  d.setUTCMonth(d.getUTCMonth() + m);
  return d.getTime();
};

export class Programs {
  private d: ProgramDeps;
  constructor(d: ProgramDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  get(slug: string) { return this.d.store.kvGet<Program>(`program:${slug}`); }

  // ---------- registration (a signed-in person) ----------

  async claim(email: string, domainInput: unknown) {
    const domain = registrableDomain(domainInput);
    const c = { id: crypto.randomUUID(), domain, email, token: newToken(), createdAt: this.now() };
    await this.d.store.kvPut(`pclaim:${c.id}`, c, 7 * 86400);
    return { claim_id: c.id, domain, namespaces: slugCandidates(domain).map((s) => `${s}.${PARENT}`), ...proofInstructions(domain, c.token) };
  }

  async verify(email: string, claimId: string) {
    const c = await this.d.store.kvGet<{ domain: string; email: string; token: string }>(`pclaim:${claimId}`);
    if (!c || c.email !== email) throw new ProgramError("not_found", "no such claim on this account (claims last 7 days)");
    if (!(await proveDomain(this.d.probe, c.domain, c.token))) {
      throw new ProgramError("not_verified", `found neither the TXT record _xcard.${c.domain} nor https://${c.domain}/.well-known/xcard.json with this claim's token`);
    }
    // Whoever proves the domain controls its program.
    const existingSlug = await this.d.store.kvGet<string>(`pdomain:${c.domain}`);
    const existing = existingSlug ? await this.get(existingSlug) : null;
    let slug = existing?.slug;
    if (!slug) {
      for (const s of slugCandidates(c.domain)) {
        if (await this.get(s)) continue;
        if (await this.d.slugFree(s, c.domain)) { slug = s; break; }
      }
    }
    if (!slug) throw new ProgramError("needs_review", `${slugCandidates(c.domain).map((s) => `${s}.${PARENT}`).join(" and ")} are taken; write to hello@x-card.dev`);
    const p: Program = existing
      ? { ...existing, email, token: c.token }
      : { slug, domain: c.domain, email, token: c.token, wallets: [], createdAt: this.now() };
    p.status = "active";
    p.failures = 0;
    p.lastCheckedAt = this.now();
    if (existing && existing.email !== email) await this.unindex(existing.email, slug);
    await this.d.store.kvPut(`program:${slug}`, p);
    await this.d.store.kvPut(`pdomain:${c.domain}`, slug);
    await this.index(email, slug);
    // The namespace works like a company's: only its operator issues under it.
    const org: Org = { slug, name: c.domain, operators: [email], caps: PROGRAM_CAPS, createdAt: p.createdAt };
    await this.d.store.putOrg(org, existing && existing.email !== email ? [existing.email] : []);
    await this.d.store.kvDelete(`pclaim:${claimId}`);
    return this.view(p);
  }

  async addWallet(email: string, slug: string, input: { address?: unknown; signature?: unknown }) {
    const p = await this.owned(email, slug);
    if (typeof input.address !== "string" || !isAddress(input.address, { strict: false })) throw new ProgramError("bad_input", "address: a 0x address on Base");
    if (typeof input.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(input.signature)) throw new ProgramError("bad_input", `signature: personal_sign of GET /v1/programs/${slug}/wallet-message?address=…`);
    const address = getAddress(input.address);
    const ok = await this.d.verifySignature("eip155:8453", address, walletMessage(slug, address), input.signature as Hex).catch(() => false);
    if (!ok) throw new ProgramError("bad_signature", `that isn't ${address}'s signature of the wallet message`);
    if (!p.wallets.includes(address)) {
      if (p.wallets.length >= MAX_WALLETS) throw new ProgramError("limit_reached", `at most ${MAX_WALLETS} wallets`);
      p.wallets = [...p.wallets, address];
      await this.d.store.kvPut(`program:${slug}`, p);
    }
    return this.view(p);
  }

  async removeWallet(email: string, slug: string, address: string) {
    const p = await this.owned(email, slug);
    p.wallets = p.wallets.filter((w) => w.toLowerCase() !== address.toLowerCase());
    await this.d.store.kvPut(`program:${slug}`, p);
    return this.view(p);
  }

  /** The secret is returned once; a new URL gets a new secret. */
  async setWebhook(email: string, slug: string, url: unknown) {
    const p = await this.owned(email, slug);
    let u: URL;
    try { u = new URL(String(url)); } catch { throw new ProgramError("bad_input", "url: an https URL"); }
    const host = u.hostname;
    if (u.protocol !== "https:" || host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) {
      throw new ProgramError("bad_input", "url: a public https URL with a host name");
    }
    const secret = "whsec_" + newToken() + newToken();
    p.webhook = { url: u.href, secret };
    await this.d.store.kvPut(`program:${slug}`, p);
    return { ...this.view(p), webhook_secret: secret };
  }

  async mine(email: string) {
    const out = [];
    for (const slug of (await this.d.store.kvGet<string[]>(`programs:${email}`)) ?? []) {
      const p = await this.get(slug);
      if (p && p.email === email) out.push(this.view(p));
    }
    return out;
  }

  view(p: Program) {
    return {
      namespace: `${p.slug}.${PARENT}`,
      domain: p.domain,
      status: p.status ?? "active",
      wallets: p.wallets,
      webhook: p.webhook ? { url: p.webhook.url, last_status: p.webhook.lastStatus ?? null } : null,
      terms: Object.fromEntries(Object.entries(TERMS).map(([k, t]) => [`${k}_months`, Number(t.amount) / 1e6])),
    };
  }

  // ---------- paid setup and renewal ----------

  /** Everything checked before any payment: the program, the name, the policy. */
  async prepareSetup(input: Record<string, unknown>) {
    const term = Number(input.term) as Term;
    if (!(term in TERMS)) throw new ProgramError("bad_input", "term: 3, 6 or 12 (months)");
    const name = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
    const m = name.match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z0-9-]+)\.xcard\.eth$/);
    if (!m) throw new ProgramError("bad_input", "name: <card>.<program>.xcard.eth");
    const program = await this.get(m[2]);
    if (!program) throw new ProgramError("not_found", `${m[2]}.${PARENT} isn't a card program; register it at POST /v1/programs/claims`);
    if (!program.wallets.length) throw new ProgramError("no_wallet", `${m[2]}.${PARENT} has no registered wallet yet`);
    this.assertActive(program);
    if (await this.d.store.getCard(name)) throw new ProgramError("exists", `${name} already has a card; renew it instead`);
    const pol = (input.policy ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
    const records: Record<string, string> = {
      "card.limit.tx": s(pol.limit_tx) ?? "",
      "card.limit.monthly": s(pol.limit_monthly) ?? "",
      "card.currencies": s(pol.currencies) ?? "USD",
      "card.approver": s(pol.approver) ?? "",
      "card.status": "active",
      ...(pol.limit_daily !== undefined ? { "card.limit.daily": s(pol.limit_daily)! } : {}),
      ...(pol.mcc_allow !== undefined ? { "card.mcc.allow": s(pol.mcc_allow)! } : {}),
      ...(pol.payee !== undefined ? { "card.payee": s(pol.payee)! } : {}),
      ...(pol.payee_allow !== undefined ? { "card.payee.allow": s(pol.payee_allow)! } : {}),
    };
    try {
      parseRecords(records as TextRecords);
    } catch (e) {
      throw new ProgramError("bad_policy", `policy: ${e instanceof Error ? e.message : "invalid"} (limit_tx, limit_monthly and approver are required)`);
    }
    const issuerRef = typeof input.issuer_ref === "string" ? input.issuer_ref.slice(0, 120) : undefined;
    return { name, program, term, records: records as TextRecords, issuerRef };
  }

  /** The payer must be one of the program's wallets. Checked after verify, before settle. */
  assertPayer(program: Program, payer: string | undefined) {
    if (!payer || !program.wallets.some((w) => w.toLowerCase() === payer.toLowerCase())) {
      throw new ProgramError("wrong_payer", `the paying wallet isn't registered to ${program.slug}.${PARENT}; nothing was charged`);
    }
  }

  async setup(p: Awaited<ReturnType<Programs["prepareSetup"]>>) {
    const card = await this.d.svc().issueCard(p.name, p.records, { org: p.program.slug });
    const endsAt = addMonths(this.now(), TERMS[p.term].months);
    await this.d.store.kvPut(`pterm:${p.name}`, { program: p.program.slug, endsAt, reminded: [], ...(p.issuerRef ? { issuerRef: p.issuerRef } : {}) } satisfies ProgramTerm);
    const agentToken = await this.d.mintAgentToken(p.name);
    await this.notify(p.program, "card.created", p.name, { term_ends_at: new Date(endsAt).toISOString(), records: p.records, ...(p.issuerRef ? { issuer_ref: p.issuerRef } : {}) });
    return { card, term_months: p.term, term_ends_at: new Date(endsAt).toISOString(), agent_token: agentToken };
  }

  async prepareRenew(nameInput: string, input: Record<string, unknown>) {
    const term = Number(input.term) as Term;
    if (!(term in TERMS)) throw new ProgramError("bad_input", "term: 3, 6 or 12 (months)");
    const name = nameInput.toLowerCase();
    const t = await this.d.store.kvGet<ProgramTerm>(`pterm:${name}`);
    if (!t) throw new ProgramError("not_found", `${name} isn't a program card (or its name was released)`);
    const program = await this.get(t.program);
    if (!program) throw new ProgramError("not_found", `${t.program}.${PARENT} isn't a card program`);
    this.assertActive(program);
    return { name, term, t, program };
  }

  async renew(r: Awaited<ReturnType<Programs["prepareRenew"]>>) {
    const { name, term, t, program } = r;
    const endsAt = addMonths(Math.max(this.now(), t.endsAt), TERMS[term].months);
    // A lapsed card's records come back; a card frozen by its term thaws. A freeze by a person or the rules stays.
    if (t.lapsedAt && t.records) await this.d.store.putRecords(name, t.records);
    if (t.termFrozen) await this.d.svc().unfreeze(name, "renewed");
    const next: ProgramTerm = { program: t.program, endsAt, reminded: [], ...(t.issuerRef ? { issuerRef: t.issuerRef } : {}) };
    await this.d.store.kvPut(`pterm:${name}`, next);
    await this.notify(program, "card.renewed", name, { term_ends_at: new Date(endsAt).toISOString() });
    return { name, term_months: term, term_ends_at: new Date(endsAt).toISOString(), restored: Boolean(t.lapsedAt || t.termFrozen) };
  }

  /** Cron: reminders, term-end freezes, lapses and releases. At most `limit` actions a run. */
  async sweep(limit = 20) {
    const now = this.now();
    const done: { name: string; action: string }[] = [];
    for (const key of await this.d.store.kvKeys("pterm:")) {
      if (done.length >= limit) break;
      const name = key.slice("pterm:".length);
      const t = await this.d.store.kvGet<ProgramTerm>(key);
      const program = t ? await this.get(t.program) : null;
      if (!t || !program) continue;
      if (t.lapsedAt) {
        if (now - t.lapsedAt >= HOLD_MS) {
          await this.d.store.kvDelete(key);
          await this.d.store.kvDelete(`card:${name}`);
          await this.notify(program, "card.released", name, {});
          done.push({ name, action: "released" });
        }
        continue;
      }
      if (now >= t.endsAt + GRACE_MS) {
        t.records = (await this.d.store.getRecords(name)) ?? t.records;
        t.lapsedAt = now;
        await this.d.store.deleteRecordsOf(name);
        await this.d.store.kvPut(key, t);
        await this.notify(program, "card.lapsed", name, { held_until: new Date(now + HOLD_MS).toISOString() });
        done.push({ name, action: "lapsed" });
        continue;
      }
      if (now >= t.endsAt && !t.termFrozen) {
        const card = await this.d.svc().getCard(name).catch(() => null);
        if (card && card.status !== "frozen") {
          await this.d.svc().freeze(name, "term ended");
          t.termFrozen = true;
        }
        await this.d.store.kvPut(key, t);
        await this.notify(program, "card.term_ended", name, { grace_until: new Date(t.endsAt + GRACE_MS).toISOString() });
        done.push({ name, action: "frozen" });
        continue;
      }
      for (const days of REMIND_DAYS) {
        if (now < t.endsAt && t.endsAt - now <= days * 86400_000 && !t.reminded.includes(days)) {
          t.reminded = [...t.reminded, days];
          await this.d.store.kvPut(key, t);
          await this.notify(program, "card.term_ending", name, { term_ends_at: new Date(t.endsAt).toISOString(), days_left: days });
          done.push({ name, action: `reminded-${days}d` });
          break;
        }
      }
    }
    return done;
  }

  /** One paid setup or renewal per card at a time: refused before settling, so nobody pays twice. */
  async lock(name: string) {
    const key = `plock:${name}`;
    if (await this.d.store.kvGet(key)) return false;
    await this.d.store.kvPut(key, { at: this.now() }, 120);
    return true;
  }
  unlock(name: string) { return this.d.store.kvDelete(`plock:${name}`); }

  /** A payment that settled but whose work failed: kept for a refund, and ops are emailed at once. */
  async owed(receipt: Record<string, unknown>, payer: string | undefined, name: string, why: string) {
    const tx = String(receipt.transaction ?? crypto.randomUUID());
    const o: Owed = { tx, receipt, payer, name, why, at: this.now() };
    await this.d.store.kvPut(`x402owed:${tx}`, o);
    await this.alertOwed([o]);
  }

  async listOwed(all = false) {
    const out: Owed[] = [];
    for (const k of await this.d.store.kvKeys("x402owed:")) {
      const o = await this.d.store.kvGet<Owed>(k);
      if (o && (all || !o.resolved)) out.push(o);
    }
    return out.sort((a, b) => a.at - b.at);
  }

  async resolveOwed(tx: string, note: unknown) {
    const o = await this.d.store.kvGet<Owed>(`x402owed:${tx}`);
    if (!o) throw new ProgramError("not_found", "no such owed payment");
    if (typeof note !== "string" || !note.trim()) throw new ProgramError("bad_input", "note: how it was settled, e.g. the refund tx");
    o.resolved = { at: this.now(), note: note.trim().slice(0, 300) };
    await this.d.store.kvPut(`x402owed:${tx}`, o);
    return o;
  }

  /** Cron: every unresolved refund is re-sent to ops once a day until someone resolves it. */
  async remindOwed() {
    const due = (await this.listOwed()).filter((o) => !o.alertedAt || this.now() - o.alertedAt >= 86400_000);
    if (due.length) await this.alertOwed(due);
    return due.length;
  }

  private async alertOwed(list: Owed[]) {
    if (!this.d.mail || !this.d.alertTo) return;
    const lines = list.map((o) => `${o.name}: ${Number((o.receipt as { amount?: string }).amount ?? 0) / 1e6 || "?"} USDC from ${o.payer ?? "?"}, tx ${o.tx}, ${new Date(o.at).toISOString()} (${o.why})`);
    const text = `X Card was paid over x402 but couldn't do the work. Refund these from the Safe, then mark each resolved (POST /api/x402/owed/<tx>/resolve {note}).\n\n${lines.join("\n")}\n\nhttps://basescan.org/tx/<tx> shows each payment.`;
    const sent = await this.d.mail({
      from: "X Card <hello@x-card.dev>",
      to: this.d.alertTo,
      subject: `Refund owed: ${list.length} x402 payment${list.length === 1 ? "" : "s"}`,
      text,
      html: `<pre style="font:13px ui-monospace,Menlo,monospace;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`,
    }).then(() => true, () => false);
    if (!sent) return;
    for (const o of list) await this.d.store.kvPut(`x402owed:${o.tx}`, { ...o, alertedAt: this.now() });
  }

  // ---------- domain recheck ----------

  private assertActive(p: Program) {
    if (p.status === "suspended") {
      throw new ProgramError("suspended", `${p.slug}.${PARENT} is suspended: ${p.domain} no longer shows its proof (TXT _xcard.${p.domain} or /.well-known/xcard.json). Put it back and it comes back within a day; nothing was charged`);
    }
  }

  /** Cron: a few programs a run, each at most daily. Existing cards keep working while suspended. */
  async recheckDue(limit = 5) {
    const due: Program[] = [];
    for (const key of await this.d.store.kvKeys("program:")) {
      const p = await this.d.store.kvGet<Program>(key);
      if (p && this.now() - (p.lastCheckedAt ?? 0) >= RECHECK_MS) due.push(p);
    }
    due.sort((a, b) => (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0));
    const out = [];
    for (const p of due.slice(0, limit)) out.push(await this.recheck(p));
    return out;
  }

  async recheck(p: Program) {
    const was = p.status ?? "active";
    const ok = await proveDomain(this.d.probe, p.domain, p.token).catch(() => null);
    p.lastCheckedAt = this.now();
    p.failures = ok ? 0 : (p.failures ?? 0) + 1;
    p.status = ok ? "active" : p.failures >= FAILS_TO_SUSPEND ? "suspended" : was;
    await this.d.store.kvPut(`program:${p.slug}`, p);
    if (p.status !== was) {
      const type = p.status === "suspended" ? "program.suspended" : "program.restored";
      await this.notify(p, type, `${p.slug}.${PARENT}`, { domain: p.domain });
      const text = p.status === "suspended"
        ? `${p.slug}.${PARENT} is suspended: ${p.domain} hasn't shown its X Card proof for ${p.failures} daily checks (TXT _xcard.${p.domain} "xcard-verify=${p.token}" or https://${p.domain}/.well-known/xcard.json). Your cards keep working, but new cards and renewals are refused until the proof is back; it is rechecked daily.`
        : `${p.slug}.${PARENT} is active again: ${p.domain} shows its proof. New cards and renewals work again.`;
      await this.d.mail?.({ from: "X Card <hello@x-card.dev>", to: p.email, subject: `${p.slug}.${PARENT} ${p.status === "suspended" ? "is suspended" : "is active again"}`, text, html: `<p>${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</p>` }).catch(() => undefined);
    }
    return { slug: p.slug, status: p.status, failures: p.failures };
  }

  /** The program's cards with their terms, for its owner. */
  async cards(email: string, slug: string) {
    const p = await this.owned(email, slug);
    const out = [];
    for (const key of await this.d.store.kvKeys("pterm:")) {
      const t = await this.d.store.kvGet<ProgramTerm>(key);
      if (!t || t.program !== p.slug) continue;
      const name = key.slice("pterm:".length);
      const rec = await this.d.store.getRecords(name);
      out.push({
        name,
        status: t.lapsedAt ? "lapsed" : rec?.["card.status"] ?? "unknown",
        term_ends_at: new Date(t.endsAt).toISOString(),
        ...(t.lapsedAt ? { held_until: new Date(t.lapsedAt + HOLD_MS).toISOString() } : {}),
        ...(t.issuerRef ? { issuer_ref: t.issuerRef } : {}),
        limit_tx: rec?.["card.limit.tx"] ?? null,
        limit_monthly: rec?.["card.limit.monthly"] ?? null,
      });
    }
    return out.sort((a, b) => a.term_ends_at.localeCompare(b.term_ends_at));
  }

  /** Public: a program's namespace, domain, paying wallets and prices. */
  publicView(p: Program) {
    const { webhook: _w, ...v } = this.view(p);
    return v;
  }

  // ---------- webhooks ----------

  /**
   * POST {type, card, at, ...data} with X-XCard-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>.
   * Best effort, 5 s: the issuer also sees every state over the API and the public records.
   */
  async notify(program: Program, type: string, card: string, data: Record<string, unknown>) {
    if (!program.webhook) return;
    const t = Math.floor(this.now() / 1000);
    const body = JSON.stringify({ type, card, at: new Date(t * 1000).toISOString(), ...data });
    const sig = await hmacHex(program.webhook.secret, `${t}.${body}`);
    const post = this.d.post ?? defaultPost;
    const status = await post(program.webhook.url, body, { "Content-Type": "application/json", "X-XCard-Signature": `t=${t},v1=${sig}` }).catch(() => 0);
    const p = await this.get(program.slug);
    if (p?.webhook && p.webhook.url === program.webhook.url) {
      p.webhook = { ...p.webhook, lastStatus: status, lastAt: this.now() };
      await this.d.store.kvPut(`program:${p.slug}`, p);
    }
  }

  private async owned(email: string, slug: string) {
    const p = await this.get(slug);
    if (!p || p.email !== email) throw new ProgramError("not_found", `${slug}.${PARENT} isn't one of your card programs`);
    return p;
  }
  private async index(email: string, slug: string) {
    const s = (await this.d.store.kvGet<string[]>(`programs:${email}`)) ?? [];
    if (!s.includes(slug)) await this.d.store.kvPut(`programs:${email}`, [...s, slug]);
  }
  private async unindex(email: string, slug: string) {
    const s = (await this.d.store.kvGet<string[]>(`programs:${email}`)) ?? [];
    await this.d.store.kvPut(`programs:${email}`, s.filter((x) => x !== slug));
  }
}

async function hmacHex(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function defaultPost(url: string, body: string, headers: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(5000) });
  return r.status;
}

/**
 * The issuer for an attached program card: X Card keeps the state and tells the
 * issuer by webhook; the issuer enforces on its own platform and funds the card.
 */
export class AttachedIssuer implements Issuer {
  private store: Store;
  private programs: Programs;
  private slug: string;
  constructor(store: Store, programs: Programs, slug: string) {
    this.store = store;
    this.programs = programs;
    this.slug = slug;
  }
  private async program() {
    const p = await this.programs.get(this.slug);
    if (!p) throw new ServiceError("disconnected", `${this.slug}.${PARENT} isn't a card program anymore`);
    return p;
  }
  async createCardholder() { return { cardholderId: `program:${this.slug}` }; }
  async createCard(i: { nickName: string; controls: AuthorizationControls; requestId: string }) {
    const cardId = `att_${i.requestId}`;
    await this.store.kvPut(`att:${cardId}`, { name: i.nickName, status: "ACTIVE" });
    return { cardId, status: "ACTIVE" };
  }
  async getCardStatus(cardId: string) {
    return (await this.store.kvGet<{ status: string }>(`att:${cardId}`))?.status ?? "CLOSED";
  }
  async updateCard(cardId: string, i: { status?: "ACTIVE" | "INACTIVE"; controls?: Partial<AuthorizationControls> }) {
    const cur = await this.store.kvGet<{ name: string; status: string }>(`att:${cardId}`);
    if (!cur) throw new ServiceError("not_found", "attached card not found");
    if (i.status) await this.store.kvPut(`att:${cardId}`, { ...cur, status: i.status });
    const p = await this.program();
    if (i.status) await this.programs.notify(p, i.status === "INACTIVE" ? "card.frozen" : "card.unfrozen", cur.name, {});
    if (i.controls) await this.programs.notify(p, "card.policy", cur.name, { records: await this.store.getRecords(cur.name) });
  }
  async listTransactions() { return []; }
  /** The issuer funds its cards; X Card never holds the money. */
  async walletAvailable() { return Number.MAX_SAFE_INTEGER; }
  async simulateCharge(): Promise<ChargeResult> {
    throw new ServiceError("not_supported", "this card is attached: the agent pays on the issuer's platform, which enforces the published policy; X Card handles approvals, freezes and the name");
  }
}
