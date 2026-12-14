// Pay X Card's x402 endpoints: USDC on Base, signed as an EIP-3009
// TransferWithAuthorization and settled by the facilitator (gasless for you).

import { XCardError } from "./errors.ts";

export const BASE = "eip155:8453";
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** X Card's 2-of-3 Safe on Base: every paid endpoint pays here. */
export const XCARD_PAY_TO = "0x5A578eDdD28Bac066464BB2462ff052a65103602";

type Hex = `0x${string}`;

/**
 * Anything that signs EIP-712 typed data for one address: a viem account
 * (privateKeyToAccount, toAccount, a wallet client's account) fits as is.
 */
export interface X402Signer {
  address: Hex;
  signTypedData(args: {
    domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<Hex>;
}

/** The terms in a 402 response's `accepts` list. */
export interface PaymentTerms {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: { name?: string; version?: string };
  [k: string]: unknown;
}

export interface Receipt {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  [k: string]: unknown;
}

export interface Paid<T> {
  result: T;
  /** What was paid, in USDC atomic units (6 decimals). */
  amount: bigint;
  /** The facilitator's settlement receipt, when the server sent one. */
  receipt?: Receipt;
}

export interface PayOptions {
  /** The most this call may cost, in USDC atomic units. Terms above it are refused before signing. */
  maxAmount: bigint;
  /** Who the payment must go to. Defaults to X Card's Safe. */
  payTo?: string;
  /** Called with the terms before signing; return false to stop (nothing is paid). */
  confirm?: (terms: PaymentTerms) => boolean | Promise<boolean>;
}

const TRANSFER_WITH_AUTHORIZATION = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];

/** base64 of UTF-8 JSON, in Node and browsers alike. */
export function encodeHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeHeader<T = unknown>(header: string): T {
  const bin = atob(header.trim());
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hex = (bytes: Uint8Array) => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;

/** The first term we'd pay: exact USDC on Base, to the expected address, within the cap. */
export function pickTerms(accepts: PaymentTerms[], o: PayOptions): PaymentTerms {
  const payTo = o.payTo ?? XCARD_PAY_TO;
  const ok = accepts.find((t) => t.scheme === "exact" && t.network === BASE && same(t.asset, USDC_BASE) && same(t.payTo, payTo));
  if (!ok) throw new XCardError(402, "unexpected_terms", `no USDC-on-Base terms paying ${payTo}; nothing was paid`);
  if (BigInt(ok.amount) > o.maxAmount) {
    throw new XCardError(402, "over_max_amount", `asks ${ok.amount} USDC atomic units, more than maxAmount ${o.maxAmount}; nothing was paid`);
  }
  return ok;
}

/** Sign the payment for these terms and return the PAYMENT-SIGNATURE header value. */
export async function signPayment(signer: X402Signer, required: { resource?: unknown; extensions?: unknown }, terms: PaymentTerms, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  const authorization = {
    from: signer.address,
    to: terms.payTo as Hex,
    value: String(terms.amount),
    // A little slack for a slow clock; the facilitator checks both ends.
    validAfter: String(t - 600),
    validBefore: String(t + Number(terms.maxTimeoutSeconds ?? 120)),
    nonce: hex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await signer.signTypedData({
    domain: { name: terms.extra?.name ?? "USD Coin", version: terms.extra?.version ?? "2", chainId: 8453, verifyingContract: terms.asset as Hex },
    types: { TransferWithAuthorization: TRANSFER_WITH_AUTHORIZATION },
    primaryType: "TransferWithAuthorization",
    message: {
      ...authorization,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
    },
  });
  return encodeHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: terms,
    payload: { signature, authorization },
    ...(required.extensions ? { extensions: required.extensions } : {}),
  });
}
