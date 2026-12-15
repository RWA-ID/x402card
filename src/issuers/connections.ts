// A company's own issuer account, connected by one of its operators.
// Credentials are encrypted (AES-256-GCM, key from the CONNECTIONS_KEY secret)
// before they touch KV, are never returned by any API, and are replaced, not read.
// The connection id is bound into the ciphertext (as GCM additional data), so a
// ciphertext copied onto another company's record won't decrypt.
//
// KV: conn:<org slug> -> StoredConnection; itok:<connection id> -> that connection's cached issuer token
import type { Issuer } from "../service.ts";
import type { Store } from "../store.ts";
import { ADAPTERS, type Capability, type Environment, type IssuerAdapter, fieldsFor } from "./registry.ts";

export interface StoredConnection {
  id: string;
  org: string;
  issuer: string;
  environment: Environment;
  /** base64 of iv (12 bytes) + ciphertext. */
  secret: string;
  connectedBy: string;
  connectedAt: number;
}

export class ConnectionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function aesKey(hexKey: string): Promise<CryptoKey> {
  if (!/^[0-9a-f]{64}$/i.test(hexKey)) throw new ConnectionError("not_configured", "issuer connections aren't configured on this deployment");
  const raw = Uint8Array.from(hexKey.match(/../g)!.map((h) => parseInt(h, 16)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(hexKey: string, id: string, creds: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, await aesKey(hexKey), new TextEncoder().encode(JSON.stringify(creds))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64(out);
}

export async function open(hexKey: string, id: string, secret: string): Promise<Record<string, string>> {
  const all = unb64(secret);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12), additionalData: new TextEncoder().encode(id) }, await aesKey(hexKey), all.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

export function connectionView(c: StoredConnection, adapters: Record<string, IssuerAdapter> = ADAPTERS) {
  const a = adapters[c.issuer];
  return {
    id: c.id,
    issuer: c.issuer,
    issuer_name: a?.name ?? c.issuer,
    environment: c.environment,
    capabilities: a ? a.capabilities(c.environment) : [],
    connected_by: c.connectedBy,
    connected_at: new Date(c.connectedAt).toISOString(),
  };
}

export class Connections {
  private store: Store;
  private kv: KVNamespace;
  private key: string;
  private cache = new Map<string, Issuer>();
  /** Tests swap the adapter list. */
  private adapters: Record<string, IssuerAdapter>;

  constructor(store: Store, kv: KVNamespace, hexKey: string, adapters: Record<string, IssuerAdapter> = ADAPTERS) {
    this.store = store;
    this.kv = kv;
    this.key = hexKey;
    this.adapters = adapters;
  }

  get(org: string) { return this.store.kvGet<StoredConnection>(`conn:${org}`); }

  /** Checks the credentials against the issuer before saving anything. */
  async connect(org: string, by: string, input: { issuer?: unknown; environment?: unknown; credentials?: unknown }) {
    const adapter = typeof input.issuer === "string" ? this.adapters[input.issuer] : undefined;
    if (!adapter) throw new ConnectionError("bad_input", `issuer: one of ${Object.keys(this.adapters).join(", ")}`);
    const env = input.environment as Environment;
    if (!adapter.environments.includes(env)) throw new ConnectionError("bad_input", `environment: ${adapter.environments.join(" or ")}`);
    const c = input.credentials as Record<string, unknown> | undefined;
    const creds: Record<string, string> = {};
    for (const f of fieldsFor(adapter, env)) {
      const v = c?.[f.key];
      if (typeof v !== "string" || !v.trim() || v.length > 512) throw new ConnectionError("bad_input", `credentials.${f.key} (${f.label}) is required`);
      creds[f.key] = v.trim();
    }
    const previous = await this.get(org);
    if (previous && previous.issuer !== adapter.id && (await this.cardsOn(org, previous.id)) > 0) {
      throw new ConnectionError("in_use", `${org}'s cards are on ${previous.issuer}; a company changes issuer once those cards are retired`);
    }
    // Same id when replacing keys for the same issuer, so existing cards stay on it.
    const id = previous && previous.issuer === adapter.id ? previous.id : crypto.randomUUID();
    const probe = adapter.connect(creds, env, { kv: this.kv, cacheKey: `itok:check:${id}` });
    try {
      await adapter.check(probe);
    } catch (e) {
      throw new ConnectionError("credentials_rejected", `${adapter.name} didn't accept those credentials (${e instanceof Error ? e.message.slice(0, 160) : "error"})`);
    } finally {
      await this.store.kvDelete(`itok:check:${id}`);
    }
    const stored: StoredConnection = { id, org, issuer: adapter.id, environment: env, secret: await seal(this.key, id, creds), connectedBy: by, connectedAt: Date.now() };
    await this.store.kvPut(`conn:${org}`, stored);
    // A replaced key mustn't keep using the old token.
    await this.store.kvDelete(`itok:${id}`);
    this.cache.delete(id);
    return this.view(stored);
  }

  async disconnect(org: string) {
    const c = await this.get(org);
    if (!c) throw new ConnectionError("not_found", `${org} has no issuer connected`);
    const n = await this.cardsOn(org, c.id);
    if (n) throw new ConnectionError("in_use", `${n} of ${org}'s cards are on this connection; freeze and retire them first`);
    await this.store.kvDelete(`conn:${org}`);
    await this.store.kvDelete(`itok:${c.id}`);
    this.cache.delete(c.id);
  }

  /** The Issuer for a connection id, decrypting once per Worker instance. */
  async issuer(org: string, id: string): Promise<Issuer> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const c = await this.get(org);
    if (!c || c.id !== id) throw new ConnectionError("disconnected", `this card's issuer connection is gone; ${org}'s operators reconnect it`);
    const adapter = this.adapters[c.issuer];
    if (!adapter) throw new ConnectionError("disconnected", `issuer ${c.issuer} isn't available`);
    const issuer = adapter.connect(await open(this.key, c.id, c.secret), c.environment, { kv: this.kv, cacheKey: `itok:${c.id}` });
    this.cache.set(id, issuer);
    return issuer;
  }

  view(c: StoredConnection) { return connectionView(c, this.adapters); }

  capabilities(c: StoredConnection): Capability[] {
    return this.adapters[c.issuer]?.capabilities(c.environment) ?? [];
  }

  private async cardsOn(org: string, connectionId: string) {
    let n = 0;
    for (const label of await this.store.orgIndex(org)) {
      const ref = await this.store.getCard(label);
      if (ref?.connection === connectionId) n++;
    }
    return n;
  }
}
