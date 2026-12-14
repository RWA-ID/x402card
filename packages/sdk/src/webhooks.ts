// Verify the card-program webhooks X Card sends:
//   X-XCard-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

export type WebhookType =
  | "card.created"
  | "card.renewed"
  | "card.policy"
  | "card.term_ending"
  | "card.term_ended"
  | "card.lapsed"
  | "card.released"
  | "program.suspended"
  | "program.restored";

export interface WebhookEvent {
  type: WebhookType | (string & {});
  /** The card's full name, e.g. agent-7.acme.xcard.eth. */
  card: string;
  /** ISO time the event was sent. */
  at: string;
  [k: string]: unknown;
}

export interface VerifyWebhookInput {
  /** The webhook secret shown once when you set the webhook. */
  secret: string;
  /** The X-XCard-Signature header. */
  signature: string | null | undefined;
  /** The raw request body, exactly as received (not re-serialized JSON). */
  body: string;
  /** Oldest signature accepted, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** Current time in ms, for tests. */
  now?: number;
}

/** True when the signature is X Card's, over this exact body, and recent. */
export async function verifyWebhook(i: VerifyWebhookInput): Promise<boolean> {
  const parts = Object.fromEntries(String(i.signature ?? "").split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const now = Math.floor((i.now ?? Date.now()) / 1000);
  if (Math.abs(now - t) > (i.toleranceSeconds ?? 300)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(i.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${i.body}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  let diff = 0;
  for (let k = 0; k < 64; k++) diff |= expected.charCodeAt(k) ^ v1.charCodeAt(k);
  return diff === 0;
}

/** Verify, then parse. Throws when the signature doesn't check out. */
export async function parseWebhook(i: VerifyWebhookInput): Promise<WebhookEvent> {
  if (!(await verifyWebhook(i))) throw new Error("invalid X-XCard-Signature");
  return JSON.parse(i.body) as WebhookEvent;
}
