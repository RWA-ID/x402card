// Registers a card program and pays for its first card, the way an issuer would.
//
//   node scripts/register-program.ts claim  <email> <domain>
//       signs <email> in with the emailed 6-digit code, claims <domain>, and prints
//       the proof to publish (DNS TXT or /.well-known/xcard.json).
//   X402_PAYER_KEY=0x… node scripts/register-program.ts finish <card label> [term]
//       verifies the domain, registers the payer's wallet by signature, then pays
//       for the card's setup over x402 (asks for "yes" first), and signs out.
//   X402_PAYER_KEY=0x… node scripts/register-program.ts renew <card name> [term]
//       pays a renewal; no sign-in, the paying wallet must be one of the program's.
//
// The session and claim are kept in ~/.config/xcard/ (0600) between the two steps.
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createInterface } from "node:readline/promises";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = process.env.XCARD_API || "https://api.x-card.dev";
const SAFE = "0x5A578eDdD28Bac066464BB2462ff052a65103602";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICES: Record<string, bigint> = { "3": 1_000_000n, "6": 1_750_000n, "12": 3_000_000n };
const DIR = join(homedir(), ".config", "xcard");
const STATE = join(DIR, "program-registration.json");

const ask = async (q: string) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim();
  rl.close();
  return a;
};
const api = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${JSON.stringify(data.error ?? data)}`);
  return data;
};


/** Pays one x402 call with a USDC authorization on Base, after checking the terms. */
async function payX402(account: ReturnType<typeof privateKeyToAccount>, path: string, body: unknown, price: bigint) {
  const send = (headers: Record<string, string> = {}) => fetch(API + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const challenge = await send();
  if (challenge.status !== 402) throw new Error(`expected 402, got ${challenge.status}`);
  const pr = JSON.parse(Buffer.from(challenge.headers.get("PAYMENT-REQUIRED") ?? "", "base64").toString("utf8"));
  const req = pr.accepts?.[0];
  if (!req || req.scheme !== "exact" || req.network !== "eip155:8453" || getAddress(req.asset) !== USDC || getAddress(req.payTo) !== SAFE || BigInt(req.amount) !== price) {
    throw new Error(`unexpected terms ${JSON.stringify(req)}; nothing was paid`);
  }
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: account.address, to: getAddress(req.payTo), value: String(req.amount), validAfter: String(now - 600), validBefore: String(now + Number(req.maxTimeoutSeconds ?? 120)), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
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
  const res = await send({ "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payment), "utf8").toString("base64") });
  const receipt = res.headers.get("PAYMENT-RESPONSE");
  const out = (await res.json().catch(() => ({}))) as any;
  console.log(`\nHTTP ${res.status}`);
  if (out.agent_token) out.agent_token = `${String(out.agent_token).slice(0, 8)}… (hidden)`;
  console.log(JSON.stringify(out, null, 2).slice(0, 1200));
  if (receipt) {
    const r = JSON.parse(Buffer.from(receipt, "base64").toString("utf8"));
    console.log(`settled: ${r.success} ${r.transaction ? `https://basescan.org/tx/${r.transaction}` : ""}`);
  } else {
    console.log("not settled: nothing was charged");
  }
}

/** Balance shown, then "yes" asked; exits without paying otherwise. */
async function confirmPay(account: ReturnType<typeof privateKeyToAccount>, what: string, price: bigint) {
  const chain = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org") });
  const balance = await chain.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  console.log(`\n${what}`);
  console.log(`Payer:   ${account.address}, ${formatUnits(balance, 6)} USDC on Base`);
  console.log(`Price:   ${formatUnits(price, 6)} USDC to X Card's Safe ${SAFE}`);
  if (balance < price) {
    console.log("\nNot enough USDC on Base. Nothing was paid.");
    process.exit(1);
  }
  if ((await ask("\nType yes to pay: ")) !== "yes") {
    console.log("Nothing was paid.");
    process.exit(0);
  }
}

const payerAccount = () => {
  const key = process.env.X402_PAYER_KEY?.trim();
  if (!key) throw new Error("set X402_PAYER_KEY");
  return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
};

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "claim") {
  const [email, domain] = args;
  if (!email || !domain) throw new Error("usage: claim <email> <domain>");
  await api("POST", "/auth/email/start", { email });
  const code = await ask(`A 6-digit code was sent to ${email}. Code: `);
  const { token } = await api("POST", "/auth/email/verify", { email, code });
  const c = await api("POST", "/v1/programs/claims", { domain }, token);
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(STATE, JSON.stringify({ session: token, claim_id: c.claim_id, domain: c.domain }), { mode: 0o600 });
  console.log(`\nSigned in. Claimed ${c.domain}; it can become ${c.namespaces.join(" or ")}.`);
  console.log(`Publish ONE of these, then run: finish <card label> [3|6|12]`);
  console.log(`  DNS TXT  ${c.dns.name}  "${c.dns.value}"`);
  console.log(`  or ${c.well_known.url}  ${JSON.stringify(c.well_known.body)}`);
} else if (cmd === "finish") {
  const [label, term = "3"] = args;
  if (!label || !/^[a-z0-9-]+$/.test(label) || !PRICES[term]) throw new Error("usage: finish <card label> [3|6|12]");
  const key = process.env.X402_PAYER_KEY?.trim();
  if (!key) throw new Error("set X402_PAYER_KEY");
  const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
  const st = JSON.parse(readFileSync(STATE, "utf8")) as { session: string; claim_id: string; domain: string };

  const programs = (await api("GET", "/v1/programs", undefined, st.session)).programs as { namespace: string; domain: string; wallets: string[] }[];
  let program = programs.find((p) => p.domain === st.domain);
  if (!program) program = await api("POST", `/v1/programs/claims/${st.claim_id}/verify`, undefined, st.session);
  const slug = program!.namespace.split(".")[0];
  console.log(`Program: ${program!.namespace} (${st.domain})`);
  if (!program!.wallets.includes(account.address)) {
    const { message } = await api("GET", `/v1/programs/${slug}/wallet-message?address=${account.address}`);
    const signature = await account.signMessage({ message });
    program = await api("POST", `/v1/programs/${slug}/wallets`, { address: account.address, signature }, st.session);
  }
  console.log(`Paying wallets: ${program!.wallets.join(", ")}`);
  const card = `${label}.${program!.namespace}`;

  const chain = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org") });
  const balance = await chain.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  const price = PRICES[term];
  console.log(`\nCard:    ${card}, ${term} months`);
  console.log(`Payer:   ${account.address}, ${formatUnits(balance, 6)} USDC on Base`);
  console.log(`Price:   ${formatUnits(price, 6)} USDC to X Card's Safe ${SAFE}`);
  if (balance < price) {
    console.log("\nNot enough USDC on Base. Nothing was paid; run finish again once it's there.");
    process.exit(1);
  }
  if ((await ask("\nType yes to pay: ")) !== "yes") {
    console.log("Nothing was paid.");
    process.exit(0);
  }
  const body = { name: card, term: Number(term), policy: { limit_tx: 50, limit_monthly: 500, approver: "hello@x-card.dev" }, issuer_ref: "first-program-card" };
  await payX402(account, "/v1/x402/cards", body, price);
  await api("POST", "/auth/signout", undefined, st.session).catch(() => undefined);
  rmSync(STATE, { force: true });
  console.log("Signed out.");
} else if (cmd === "renew") {
  // No sign-in: a renewal is paid by one of the program's wallets, and that is the check.
  const [card, term = "3"] = args;
  if (!card || !PRICES[term]) throw new Error("usage: renew <card>.<program>.xcard.eth [3|6|12]");
  const account = payerAccount();
  await confirmPay(account, `Renew:   ${card} by ${term} months`, PRICES[term]);
  await payX402(account, `/v1/x402/cards/${card}/renew`, { term: Number(term) }, PRICES[term]);
} else {
  console.log("usage: claim <email> <domain> | finish <card label> [3|6|12] | renew <card name> [3|6|12]");
}
