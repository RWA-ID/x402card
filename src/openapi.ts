// OpenAPI 3.1 description of /v1, served at /openapi.json (where x402 catalogs such as
// x402scan look) and /v1/openapi.json. The SDK's types follow it.
import { SCOPES } from "./apikeys.ts";
import { PRICES } from "./x402.ts";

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
function paidOp(key: string, p: (typeof PRICES)[string]) {
  return {
    operationId: key.replace(/-(.)/g, (_, c: string) => c.toUpperCase()),
    summary: `Paid (x402): ${p.description}`,
    description: `$${Number(p.amount) / 1e6} in USDC on Base per call, paid with x402 (PAYMENT-SIGNATURE). The receipt comes back in PAYMENT-RESPONSE.`,
    tags: ["Paid checks"],
    // Open to anyone who pays: x-payment-info marks it paid, [] says no token is needed.
    security: [],
    "x-payment-info": {
      price: { mode: "fixed", currency: "USD", amount: (Number(p.amount) / 1e6).toFixed(6) },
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
        "Three paid checks, x402 in USDC on Base, no account: POST /v1/x402/payee-check {name, origin, network?, pay_to?} before paying a merchant checks that its ENS name lists that checkout origin and payout address ($0.01); POST /v1/x402/policy-check {name, amount, currency, mcc} says whether a payment passes an X Card card's public policy ($0.005); POST /v1/x402/tap-verify {url, method?, headers} verifies a Visa Trusted Agent Protocol signature on an agent's request ($0.005). A request without payment gets 402 with the terms. Bad input is refused before verify, so it is never charged. Free: GET /v1/policy/{name} reads a card's policy, GET /v1/x402 lists prices. Everything else needs a bearer token (an API key from x-card.dev/console).",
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
      "/v1/batches": { post: op("Preview a CSV of cards (company operators); nothing is issued until start", "batches:write", { requestBody: jsonBody({ type: "object", required: ["csv"], properties: { csv: { type: "string" } } }) }) },
      "/v1/batches/{id}": { get: op("A batch's progress", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/batches/{id}/start": { post: op("Start issuing a previewed batch", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
    },
  };
}
