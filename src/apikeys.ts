// API keys for companies and developers (xk_…), used by the SDK and the CLI.
// A key is made by a signed-in person (an email session, never another key) and
// acts with that person's access, live: it reaches the cards their email reaches
// today, nothing more. Scopes narrow it further.
//
// What no key can do, whatever its scopes: decide an approval, unfreeze a card,
// or loosen a policy without the approver. Keys tighten; humans loosen.
import { sha256Hex } from "./mcp.ts";
import type { ApiKey, Store } from "./store.ts";

export const SCOPES = {
  "cards:read": "list cards, read a card, its transactions and its approvals",
  "cards:write": "issue cards, freeze them, change policy (loosening still waits for the approver)",
  "batches:write": "issue cards from a CSV (company operators only)",
  "payments:write": "pay, request funding and sign agent requests for the key's cards, like an agent token",
  "merchants:write": "claim and verify merchant names, set their origins and payout wallets",
  "programs:write": "register a card program (an issuer's namespace), its paying wallets and its webhook",
} as const;
export type Scope = keyof typeof SCOPES;
export const DEFAULT_SCOPES: Scope[] = ["cards:read", "cards:write"];
export const MAX_KEYS_PER_EMAIL = 10;
/** lastUsedAt is written at most this often, so a busy key doesn't write KV on every call. */
const TOUCH_MS = 60 * 60 * 1000;

export class ApiKeyError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const isScope = (s: unknown): s is Scope => typeof s === "string" && s in SCOPES;

function randomKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return "xk_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Public view: never the hash, never the key. */
export const keyView = (k: ApiKey) => ({ id: k.id, name: k.name, scopes: k.scopes, created_at: new Date(k.createdAt).toISOString(), last_used_at: k.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : null });

export async function createApiKey(store: Store, email: string, input: { name?: unknown; scopes?: unknown }) {
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 60) : "API key";
  let scopes: Scope[] = DEFAULT_SCOPES;
  if (input.scopes !== undefined) {
    if (!Array.isArray(input.scopes) || !input.scopes.length || !input.scopes.every(isScope)) {
      throw new ApiKeyError("bad_input", `scopes must be a non-empty list of: ${Object.keys(SCOPES).join(", ")}`);
    }
    scopes = [...new Set(input.scopes)];
  }
  const index = await store.apiKeyIndex(email);
  if (index.length >= MAX_KEYS_PER_EMAIL) throw new ApiKeyError("too_many_keys", `at most ${MAX_KEYS_PER_EMAIL} keys per account: revoke one first`);
  const key = randomKey();
  const hash = await sha256Hex(key);
  const record: ApiKey = { id: key.slice(3, 11), email, name, scopes, createdAt: Date.now() };
  await store.putApiKey(hash, record);
  await store.putApiKeyIndex(email, [...index, { id: record.id, hash }]);
  // The only time the key itself is returned.
  return { key, ...keyView(record) };
}

export async function listApiKeys(store: Store, email: string) {
  const out = [];
  for (const { hash } of await store.apiKeyIndex(email)) {
    const k = await store.getApiKey(hash);
    if (k) out.push(keyView(k));
  }
  return out;
}

export async function revokeApiKey(store: Store, email: string, id: string) {
  const index = await store.apiKeyIndex(email);
  const hit = index.find((k) => k.id === id);
  if (!hit) throw new ApiKeyError("not_found", "no key with that id on this account");
  await store.deleteApiKey(hit.hash);
  await store.putApiKeyIndex(email, index.filter((k) => k.id !== id));
}

/** The key behind a bearer token, or null. Shape-checked first so other tokens never hit KV here. */
export async function apiKeyFor(store: Store, token: string): Promise<ApiKey | null> {
  if (!/^xk_[0-9a-f]{48}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const k = await store.getApiKey(hash);
  if (!k) return null;
  if (!k.lastUsedAt || Date.now() - k.lastUsedAt > TOUCH_MS) await store.putApiKey(hash, { ...k, lastUsedAt: Date.now() });
  return k;
}
