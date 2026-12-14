// OpenAPI 3.1 description of /v1, served at /openapi.json (where x402 catalogs such as
// x402scan look) and /v1/openapi.json. The SDK's types follow it.
import { SCOPES } from "./apikeys.ts";
import { PRICES } from "./x402.ts";
import { TERMS, cardPrice } from "./programs.ts";

const err = { $ref: "#/components/responses/Error" };
const name = { name: "name", in: "path", required: true, schema: { type: "string" }, description: "Card name, e.g. maria.acme.xcard.eth" };
const ok = (description: string) => ({ description, content: { "application/json": { schema: { type: "object" } } } });
const jsonBody = (schema: object, required = true) => ({ required, content: { "application/json": { schema } } });
const op = (summary: string, scope: string | null, extra: object = {}) => ({
  summary,
  ...(scope ? { description: `Scope: \`${scope}\`.` } : {}),
  responses: { "200": ok("OK"), "4XX": err },
  ...extra,
});

const policy = {
  type: "object",
  description: "Card policy. Limits are in the card's currency (USD).",
  properties: {
    limit_tx: { type: "number" },
    limit_daily: { type: "number", description: "0 removes the daily limit" },
    limit_monthly: { type: "number" },
    mcc_allow: { type: "string", description: "Comma-separated merchant category codes; empty = any" },
    payee: { type: "string", enum: ["any", "verified-or-escalate", "verified-only"] },
    payee_allow: { type: "string", description: "Comma-separated payee names always allowed" },
    approver: { type: "string", description: "Email, ENS name or address that approves anything over the limits (issue only)" },
  },
};

/** A paid operation, as x402scan's discovery spec wants it: x-payment-info, a 402, input and output schemas. */
const usd = (atomic: string) => (Number(atomic) / 1e6).toFixed(6);
const termPrices = Object.entries(TERMS).map(([k, t]) => `${k} months $${Number(t.amount) / 1e6}`).join(", ");

function paidOp(key: string, p: (typeof PRICES)[string], o: { tag?: string; price?: object; description?: string; parameters?: object[] } = {}) {
  return {
    operationId: key.replace(/-(.)/g, (_, c: string) => c.toUpperCase()),
    summary: `Paid (x402): ${p.description}`,
    description: o.description ?? `$${Number(p.amount) / 1e6} in USDC on Base per call, paid with x402 (PAYMENT-SIGNATURE). The receipt comes back in PAYMENT-RESPONSE.`,
    tags: [o.tag ?? "Paid checks"],
    ...(o.parameters ? { parameters: o.parameters } : {}),
    // Open to anyone who pays: x-payment-info marks it paid, [] says no token is needed.
    security: [],
    "x-payment-info": {
      price: o.price ?? { mode: "fixed", currency: "USD", amount: usd(p.amount) },
      protocols: [{ x402: {} }],
    },
    requestBody: { required: true, content: { "application/json": { schema: p.input, example: p.example } } },
    responses: {
      "200": { description: "Result; the settlement receipt is in PAYMENT-RESPONSE", content: { "application/json": { schema: p.output, example: p.outputExample } } },
      "400": err,
      "402": { description: "Payment Required: terms in the PAYMENT-REQUIRED header and the body", content: { "application/json": { schema: { type: "object" } } } },
    },
  };
}

export function openapi(origin: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "X Card API",
      version: "1.0.0",
      description:
        "Programmable spending for people and AI agents. Every card has an ENS name whose text records are its public policy. Keys tighten; humans loosen: no token can decide an approval, unfreeze a card or loosen a policy without the approver.",
      "x-guidance":
        "Three paid checks, x402 in USDC on Base, no account: POST /v1/x402/payee-check {name, origin, network?, pay_to?} before paying a merchant checks that its ENS name lists that checkout origin and payout address ($0.01); POST /v1/x402/policy-check {name, amount, currency, mcc} says whether a payment passes an X Card card's public policy ($0.005); POST /v1/x402/tap-verify {url, method?, headers} verifies a Visa Trusted Agent Protocol signature on an agent's request ($0.005). A request without payment gets 402 with the terms. Bad input is refused before verify, so it is never charged. Free: GET /v1/policy/{name} reads a card's policy, GET /v1/x402 lists prices. For card issuers: POST /v1/x402/cards {name, term, policy} gives a card an X Card name and public policy for 3, 6 or 12 months ($1, $1.75, $3), paid by a wallet registered to the issuer's program (register free at /v1/programs/claims); POST /v1/x402/cards/{name}/renew {term} extends it. Everything else needs a bearer token (an API key from x-card.dev/console).",
      contact: { name: "X Card", email: "hello@x-card.dev", url: "https://x-card.dev" },
    },
    servers: [{ url: origin }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: {
        // Declared as an apiKey in the Authorization header (value "Bearer <token>") so x402
        // catalogs class these routes as key-protected rather than probing them for a 402.
        bearer: {
          type: "apiKey",
          in: "header",
          name: "Authorization",
          description: `"Bearer <token>": an API key (xk_…, made from a signed-in session), an agent token (x4c_…, one card) or a session (xs_…). Key scopes: ${Object.entries(SCOPES).map(([k, v]) => `${k} (${v})`).join("; ")}.`,
        },
      },
      responses: {
        Error: {
          description: "Error",
          content: { "application/json": { schema: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] } } } } },
        },
      },
    },
    paths: {
      "/v1/policy/{name}": { get: op("A card's public policy (its ENS text records)", null, { security: [], parameters: [name] }) },
      "/v1/me": { get: op("Who this token is: email, org, card (agent tokens) and scopes", null) },
      "/v1/keys": {
        get: op("List this account's API keys (session only)", null),
        post: op("Create an API key; the key is returned once (session only)", null, {
          requestBody: jsonBody({ type: "object", properties: { name: { type: "string" }, scopes: { type: "array", items: { type: "string", enum: Object.keys(SCOPES) } } } }, false),
        }),
      },
      "/v1/billing": { get: op("This account's plan, card limit and the plans on offer (session only)", null) },
      "/v1/billing/checkout": {
        post: op("A Stripe Checkout URL to start the Team or Business plan (session only)", null, {
          requestBody: jsonBody({ type: "object", required: ["plan"], properties: { plan: { type: "string", enum: ["team", "business"] } } }),
        }),
      },
      "/v1/billing/portal": { post: op("A Stripe Customer Portal URL: change plan, update the card, invoices, cancel (session only)", null) },
      "/v1/keys/{id}": { delete: op("Revoke an API key (session only)", null, { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/cards": {
        get: op("List the cards this token reaches", "cards:read"),
        post: op("Issue a card", "cards:write", {
          requestBody: jsonBody({ type: "object", required: ["name"], properties: { name: { type: "string" }, policy, holder: { type: "string", description: "Company operators: email of the employee who claims the card" } } }),
        }),
      },
      "/v1/cards/{name}": { get: op("A card: status, records, pending approvals", "cards:read", { parameters: [name] }) },
      "/v1/cards/{name}/transactions": { get: op("A card's transactions", "cards:read", { parameters: [name] }) },
      "/v1/cards/{name}/policy": {
        patch: op("Change policy: tightening applies at once, loosening waits for the approver", "cards:write", { parameters: [name], requestBody: jsonBody({ ...policy, properties: { ...policy.properties, reason: { type: "string" } } }) }),
      },
      "/v1/cards/{name}/freeze": { post: op("Freeze a card (unfreezing is for a person in the console)", "cards:write", { parameters: [name], requestBody: jsonBody({ type: "object", properties: { reason: { type: "string" } } }, false) }) },
      "/v1/cards/{name}/pay": {
        post: op("Pay a merchant, checked against the card's policy and the payee's ENS name", "payments:write", {
          parameters: [name],
          requestBody: jsonBody({
            type: "object",
            required: ["amount", "currency", "mcc", "merchant"],
            properties: { amount: { type: "number" }, currency: { type: "string" }, mcc: { type: "string" }, merchant: { type: "string" }, merchant_url: { type: "string" }, payee_name: { type: "string" }, purpose: { type: "string" }, request_id: { type: "string", description: "Idempotency: retrying with the same id replays the result" } },
          }),
        }),
      },
      "/v1/cards/{name}/funding": {
        post: op("Ask for more allowance; above the policy it waits for the approver", "payments:write", { parameters: [name], requestBody: jsonBody({ type: "object", required: ["amount", "currency"], properties: { amount: { type: "number" }, currency: { type: "string" }, purpose: { type: "string" } } }) }),
      },
      "/v1/cards/{name}/sign-request": {
        post: op("Visa TAP signature headers for an agent's request to a merchant", "payments:write", { parameters: [name], requestBody: jsonBody({ type: "object", required: ["url", "purpose"], properties: { url: { type: "string" }, purpose: { type: "string", enum: ["browse", "checkout"] } } }) }),
      },
      "/v1/approvals/{id}": { get: op("An approval's status and its approval_url (deciding is for the approver, on that page)", "cards:read", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/merchants": { get: op("Your merchant names", "merchants:write") },
      "/v1/merchants/claims": {
        post: op("Claim a domain: returns the DNS TXT record or well-known file that proves it", "merchants:write", { requestBody: jsonBody({ type: "object", required: ["domain"], properties: { domain: { type: "string" } } }) }),
      },
      "/v1/merchants/claims/{id}/verify": { post: op("Check the proof and publish <slug>.xcard.eth", "merchants:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/merchants/{slug}": {
        get: op("A merchant name's public listing", null, { security: [], parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" }, description: "The name\u2019s label: acme for acme.xcard.eth" }] }),
        patch: op("Set origins (https, on the verified domain)", "merchants:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" }, description: "The name\u2019s label: acme for acme.xcard.eth" }], requestBody: jsonBody({ type: "object", required: ["origins"], properties: { origins: { type: "array", items: { type: "string" } } } }) }),
        delete: op("Unpublish a merchant name", "merchants:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" }, description: "The name\u2019s label: acme for acme.xcard.eth" }] }),
      },
      "/v1/merchants/{slug}/payto-message": {
        get: op("The text a payout wallet signs", null, { security: [], parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" }, description: "The name\u2019s label: acme for acme.xcard.eth" }, { name: "network", in: "query", required: true, schema: { type: "string" } }, { name: "address", in: "query", required: true, schema: { type: "string" } }] }),
      },
      "/v1/merchants/{slug}/payto": {
        post: op("Add a payout wallet with its signature", "merchants:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" }, description: "The name\u2019s label: acme for acme.xcard.eth" }], requestBody: jsonBody({ type: "object", required: ["network", "address", "signature"], properties: { network: { type: "string" }, address: { type: "string" }, signature: { type: "string" } } }) }),
      },
      "/v1/issuers": { get: op("Issuer adapters: credential fields, environments, capabilities", null, { security: [] }) },
      "/v1/org/issuer": {
        get: op("The company's connected issuer account (operators)", null),
        put: op("Connect or rotate the company's issuer credentials (operator, signed-in session only; checked before saving)", null, {
          requestBody: jsonBody({ type: "object", required: ["issuer", "environment", "credentials"], properties: { issuer: { type: "string" }, environment: { type: "string", enum: ["sandbox", "production"] }, credentials: { type: "object", additionalProperties: { type: "string" } } } }),
        }),
        delete: op("Disconnect (refused while cards are on it)", null),
      },
      "/v1/x402": { get: op("Paid endpoints and their x402 terms (USDC on Base)", null, { security: [] }) },
      ...Object.fromEntries(Object.entries(PRICES).map(([k, p]) => [`/v1/x402/${k}`, { post: paidOp(k, p) }])),
      "/v1/x402/cards": {
        post: paidOp("card-setup", cardPrice("setup", 3), {
          tag: "Card programs",
          price: { mode: "dynamic", currency: "USD", min: usd(TERMS[3].amount), max: usd(TERMS[12].amount) },
          description: `For card issuers: give a card your program issues an X Card name, public policy, approvals and a kill switch. Priced by term (${termPrices}), USDC on Base, settled before the card is made. The paying wallet must be registered to the program (POST /v1/programs/claims, then /wallets); a wrong payer is refused before anything is charged.`,
        }),
      },
      "/v1/x402/cards/{name}/renew": {
        post: paidOp("card-renew", cardPrice("renew", 3), {
          tag: "Card programs",
          price: { mode: "dynamic", currency: "USD", min: usd(TERMS[3].amount), max: usd(TERMS[12].amount) },
          description: `Extend a program card from its current end (${termPrices}). A card frozen or unpublished because its term ended comes back as it was. Paid by one of the program's wallets.`,
          parameters: [name],
        }),
      },
      "/v1/programs": { get: op("Your card programs", "programs:write") },
      "/v1/programs/claims": {
        post: op("Start a card program: claim your domain; returns the DNS TXT record or well-known file that proves it", "programs:write", { requestBody: jsonBody({ type: "object", required: ["domain"], properties: { domain: { type: "string" } } }) }),
      },
      "/v1/programs/claims/{id}/verify": { post: op("Check the proof; your namespace <slug>.xcard.eth is yours", "programs:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/programs/{slug}": { get: op("A card program's public view: namespace, domain, paying wallets, term prices", null, { security: [], parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/programs/{slug}/wallet-message": {
        get: op("The text a paying wallet signs to join a program", null, { security: [], parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }, { name: "address", in: "query", required: true, schema: { type: "string" } }] }),
      },
      "/v1/programs/{slug}/wallets": {
        post: op("Add a paying wallet (Base) with its signature of the wallet message", "programs:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], requestBody: jsonBody({ type: "object", required: ["address", "signature"], properties: { address: { type: "string" }, signature: { type: "string" } } }) }),
      },
      "/v1/programs/{slug}/wallets/{address}": {
        delete: op("Remove a paying wallet", "programs:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }, { name: "address", in: "path", required: true, schema: { type: "string" } }] }),
      },
      "/v1/programs/{slug}/cards": { get: op("Your program's cards with their terms (owner)", "programs:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/programs/{slug}/webhook": {
        put: op("Set the webhook for card events (signed X-XCard-Signature: t=…,v1=HMAC-SHA256(secret, \"t.body\")); the secret is returned once", "programs:write", { parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], requestBody: jsonBody({ type: "object", required: ["url"], properties: { url: { type: "string" } } }) }),
      },
      "/v1/batches": { post: op("Preview a CSV of cards (company operators); nothing is issued until start", "batches:write", { requestBody: jsonBody({ type: "object", required: ["csv"], properties: { csv: { type: "string" } } }) }) },
      "/v1/batches/{id}": { get: op("A batch's progress", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/batches/{id}/start": { post: op("Start issuing a previewed batch", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
    },
  };
}
