// OpenAPI 3.1 description of /v1, served at /v1/openapi.json. The SDK's types follow it.
import { SCOPES } from "./apikeys.ts";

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

export function openapi(origin: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "X Card API",
      version: "1.0.0",
      description:
        "Programmable spending for people and AI agents. Every card has an ENS name whose text records are its public policy. Keys tighten; humans loosen: no token can decide an approval, unfreeze a card or loosen a policy without the approver.",
    },
    servers: [{ url: origin }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description: `An API key (xk_…, made from a signed-in session), an agent token (x4c_…, one card) or a session (xs_…). Key scopes: ${Object.entries(SCOPES).map(([k, v]) => `${k} (${v})`).join("; ")}.`,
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
      "/v1/x402/payee-check": { post: { ...op("Paid (x402): does this origin and payTo belong to the named merchant?", null, { security: [], requestBody: jsonBody({ type: "object", required: ["name", "origin"], properties: { name: { type: "string" }, origin: { type: "string" }, network: { type: "string" }, pay_to: { type: "string" } } }) }), responses: { "200": ok("Result; receipt in PAYMENT-RESPONSE"), "402": ok("Payment required: terms in PAYMENT-REQUIRED"), "4XX": err } } },
      "/v1/x402/tap-verify": { post: { ...op("Paid (x402): verify an agent request's Visa TAP signature", null, { security: [], requestBody: jsonBody({ type: "object", required: ["url", "headers"], properties: { url: { type: "string" }, method: { type: "string" }, headers: { type: "object", additionalProperties: { type: "string" } } } }) }), responses: { "200": ok("Verdict"), "402": ok("Payment required"), "4XX": err } } },
      "/v1/x402/policy-check": { post: { ...op("Paid (x402): would this payment pass the card's public policy?", null, { security: [], requestBody: jsonBody({ type: "object", required: ["name", "amount", "currency", "mcc"], properties: { name: { type: "string" }, amount: { type: "number" }, currency: { type: "string" }, mcc: { type: "string" } } }) }), responses: { "200": ok("Result"), "402": ok("Payment required"), "4XX": err } } },
      "/v1/batches": { post: op("Preview a CSV of cards (company operators); nothing is issued until start", "batches:write", { requestBody: jsonBody({ type: "object", required: ["csv"], properties: { csv: { type: "string" } } }) }) },
      "/v1/batches/{id}": { get: op("A batch's progress", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
      "/v1/batches/{id}/start": { post: op("Start issuing a previewed batch", "batches:write", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }) },
    },
  };
}
