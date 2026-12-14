# @xcard/core

Code shared by the [X Card](https://x-card.dev) Worker and [`@xcard/sdk`](https://www.npmjs.com/package/@xcard/sdk), so the two can't drift:

- **records:** the ENS text records that are a card's public policy (`card.limit.tx`, `card.limit.monthly`, `card.mcc.allow`, `card.approver`, …).
- **changes:** which policy changes tighten (applied at once) and which loosen (they need the card's approver).
- **approvals:** the EIP-712 typed data an approver signs.
- **tap:** Visa Trusted Agent Protocol signing for agents and verification for merchants.

Most apps want [`@xcard/sdk`](https://www.npmjs.com/package/@xcard/sdk) or the [`xcard` CLI](https://www.npmjs.com/package/@xcard/cli) instead. MIT licensed.
