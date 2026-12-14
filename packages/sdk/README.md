# @xcard/sdk

TypeScript client for [X Card](https://x-card.dev): ENS names and public spend policies for payment cards held by people, teams and AI agents.

- **Companies and agents:** issue cards, change policy, pay merchants, ask for funding, sign Visa TAP requests.
- **Merchants:** claim your domain and publish `<you>.xcard.eth` with your origins and payout wallets.
- **Card programs:** register your domain, add paying wallets, and set up and renew card names, paid per term in USDC on Base.
- **Paid checks over x402:** payee-check, tap-verify and policy-check, paid per call in USDC on Base. No account needed.
- **Webhooks:** verify the `X-XCard-Signature` on card-program events.

Node 22+, browsers, Cloudflare Workers and Deno. No runtime dependencies besides `@xcard/core`.

```sh
npm install @xcard/sdk
```

## With an API key

Create a key in the [console](https://x-card.dev/console). A key acts as you, narrowed by its scopes.

```ts
import { XCard } from "@xcard/sdk";

const xcard = new XCard({ token: process.env.XCARD_API_KEY });

await xcard.cards.issue({ name: "researcher", policy: { limit_tx: 50, limit_monthly: 500, approver: "ops@acme.com" } });
await xcard.cards.pay("researcher.acme.xcard.eth", {
  amount: 12.5, currency: "USD", mcc: "5734", merchant: "Model Hub",
  merchant_url: "https://modelhub.example", payee_name: "modelhub.xcard.eth",
});
```

Tightening a policy applies at once. Loosening it becomes an approval for the card's approver: `setPolicy` returns the approval, and `approvals.get(id)` shows its status.

## Paid checks (x402, USDC on Base)

Pass a signer: any [viem](https://viem.sh) account works. Each call asks for the price first, checks the terms, and only then signs a USDC `transferWithAuthorization`. The facilitator submits it, so you need no ETH.

```ts
import { XCard } from "@xcard/sdk";
import { privateKeyToAccount } from "viem/accounts";

const xcard = new XCard({ signer: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`) });

const { result, amount, receipt } = await xcard.paid.payeeCheck({ name: "shop.xcard.eth", origin: "https://shop.example" });
if (result.verdict !== true) throw new Error(`don't pay: ${result.reason}`);
```

Nothing is signed unless the terms ask for USDC on Base, paid to X Card's Safe (`XCARD_PAY_TO`), for no more than the endpoint's price (`PRICE_CAPS`, or your own `maxAmount`). Payments are final. If a paid call settles and then fails on X Card's side, the `XCardError` carries the settlement `receipt`, and X Card refunds the payment from the Safe.

| Call | Price |
|---|---|
| `paid.payeeCheck` | 0.01 USDC |
| `paid.tapVerify` | 0.005 USDC |
| `paid.policyCheck` | 0.005 USDC |
| `paid.setupCard` / `paid.renewCard` | 1 USDC (3 months), 1.75 (6), 3 (12) |

## Card programs

```ts
const xcard = new XCard({ token: process.env.XCARD_API_KEY }); // scope programs:write

const claim = await xcard.programs.claim("acme.com");   // publish the proof it returns, then:
await xcard.programs.verify(claim.claim_id);                    // acme.xcard.eth is yours

const { message } = await xcard.programs.walletMessage("acme", payer.address);
await xcard.programs.addWallet("acme", payer.address, await payer.signMessage({ message }));

// Then, paid from that wallet:
const paying = new XCard({ signer: payer });
const { result } = await paying.paid.setupCard({
  name: "agent-7.acme.xcard.eth", term: 3,
  policy: { limit_tx: 50, limit_monthly: 500, approver: "ops@acme.com" },
});
// result.agent_token is shown once: give it to the agent.
```

Terms don't renew automatically. When one ends, the card is frozen. After a 14-day grace period its records are unpublished, and the name is held for 90 days before it's released.

## Webhooks

```ts
import { parseWebhook } from "@xcard/sdk";

const event = await parseWebhook({
  secret: process.env.XCARD_WEBHOOK_SECRET!,
  signature: req.headers.get("X-XCard-Signature"),
  body: await req.text(),          // the raw body, not re-serialized JSON
});
// event.type: card.created | card.renewed | card.term_ending | card.term_ended | card.lapsed | card.released | card.policy | program.suspended | program.restored
```

## Errors

Every refusal is an `XCardError` with `status`, `code` (`forbidden`, `not_found`, `over_max_amount`, …) and `message`.

## Disclaimer

X Card is a naming and policy layer, not a bank, card issuer or money transmitter. Card issuing in the X Card console runs in a sandbox. Paid calls move real USDC on Base. See the [disclaimer and terms](https://x-card.dev/legal.html). MIT licensed.
