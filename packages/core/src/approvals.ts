// EIP-712 typed data an approver signs: the Worker verifies it, the SDK and the
// approval pages build it. eth_signTypedData_v4 JSON (EIP712Domain spelled out,
// plain strings and numbers), so every wallet signs the same bytes.

export type Decision = "approve" | "deny";

export const APPROVAL_DOMAIN = { name: "X Card", version: "1", chainId: 1 } as const;

export const APPROVAL_TYPES = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
  ],
  Approval: [
    { name: "id", type: "string" },
    { name: "decision", type: "string" },
    { name: "card", type: "string" },
    { name: "kind", type: "string" },
    { name: "amount", type: "string" },
    { name: "currency", type: "string" },
    { name: "merchant", type: "string" },
    { name: "checkout", type: "string" },
    { name: "payee", type: "string" },
    { name: "approver", type: "string" },
    { name: "expires", type: "uint256" },
  ],
} as const;

/** A policy change gets its own type: the wallet shows each change, not an amount. */
export const POLICY_TYPES = {
  EIP712Domain: APPROVAL_TYPES.EIP712Domain,
  PolicyChange: [
    { name: "id", type: "string" },
    { name: "decision", type: "string" },
    { name: "card", type: "string" },
    { name: "changes", type: "string" },
    { name: "approver", type: "string" },
    { name: "expires", type: "uint256" },
  ],
} as const;
