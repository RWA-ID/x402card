// Pays X Card's own x402 endpoints once each, from a wallet you control, so the
// facilitator settles a first real payment and catalogs (agentic.market, the
// Bazaar) index them. Gasless for the payer: it signs a USDC transferWithAuthorization
// (EIP-3009) and the facilitator submits it.
//
//   X402_PAYER_KEY=0x… node scripts/x402-pay.ts [--api https://api.x-card.dev]
//
// Refuses unless each 402 asks for USDC on Base, to X Card's Safe, at the listed price.
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createInterface } from "node:readline/promises";

const SAFE = "0x5A578eDdD28Bac066464BB2462ff052a65103602";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const API = process.argv.includes("--api") ? process.argv[process.argv.indexOf("--api") + 1] : "https://api.x-card.dev";
const CALLS: { path: string; max: bigint; body: unknown }[] = [
  { path: "/v1/x402/payee-check", max: 10000n, body: { name: "shop.xcard.eth", origin: "https://api.x-card.dev" } },
  { path: "/v1/x402/tap-verify", max: 5000n, body: { url: "https://shop.example/product/1", method: "GET", headers: { "signature-input": 'sig2=("@authority" "@path");created=1765700000;expires=1765700480;keyid="key-1";alg="ed25519";nonce="n1";tag="agent-browser-auth"', signature: "sig2=:AAAA:" } } },
  { path: "/v1/x402/policy-check", max: 5000n, body: { name: "researcher.xcard.eth", amount: 12.5, currency: "USD", mcc: "5734" } },
];

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

const key = process.env.X402_PAYER_KEY?.trim();
if (!key) throw new Error("set X402_PAYER_KEY");
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
const chain = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org") });
const balance = await chain.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
const total = CALLS.reduce((s, c) => s + c.max, 0n);
console.log(`Payer:   ${account.address}`);
console.log(`Balance: ${formatUnits(balance, 6)} USDC on Base`);
console.log(`Plan:    ${CALLS.length} calls to ${API}, ${formatUnits(total, 6)} USDC in all, paid to X Card's Safe ${SAFE}`);
if (balance < total) {
  console.log(`\nNot enough USDC on Base: need ${formatUnits(total, 6)}. Nothing was paid.`);
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await rl.question("\nType yes to pay: ")).trim();
rl.close();
if (answer !== "yes") {
  console.log("Nothing was paid.");
  process.exit(0);
}

for (const c of CALLS) {
  const url = API + c.path;
  const send = (headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(c.body) });
  const challenge = await send();
  if (challenge.status !== 402) throw new Error(`${c.path}: expected 402, got ${challenge.status}`);
  const pr = unb64(challenge.headers.get("PAYMENT-REQUIRED") ?? "");
  const req = pr.accepts?.[0];
  if (!req || req.scheme !== "exact" || req.network !== "eip155:8453" || getAddress(req.asset) !== USDC || getAddress(req.payTo) !== SAFE || BigInt(req.amount) > c.max) {
    throw new Error(`${c.path}: unexpected terms ${JSON.stringify(req)}; nothing was paid`);
  }
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: getAddress(req.payTo),
    value: String(req.amount),
    validAfter: String(now - 600),
    validBefore: String(now + Number(req.maxTimeoutSeconds ?? 120)),
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await account.signTypedData({
    domain: { name: req.extra?.name ?? "USD Coin", version: req.extra?.version ?? "2", chainId: 8453, verifyingContract: USDC },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce as Hex },
  });
  const payment = { x402Version: 2, resource: pr.resource, accepted: req, payload: { signature, authorization }, ...(pr.extensions ? { extensions: pr.extensions } : {}) };
  const paid = await send({ "PAYMENT-SIGNATURE": b64(payment) });
  const receipt = paid.headers.get("PAYMENT-RESPONSE");
  const body = await paid.text();
  console.log(`\n${c.path}: HTTP ${paid.status}, ${formatUnits(BigInt(req.amount), 6)} USDC`);
  console.log(`  result:  ${body.slice(0, 300)}`);
  if (receipt) {
    const r = unb64(receipt);
    console.log(`  settled: ${r.success} ${r.transaction ? `https://basescan.org/tx/${r.transaction}` : ""}`);
  } else {
    console.log("  not settled: nothing was charged for this call");
  }
}
