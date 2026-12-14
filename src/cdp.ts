// Coinbase Developer Platform API auth: a fresh JWT per request, signed with an
// Ed25519 Secret API key (base64 of 64 bytes: a 32-byte seed, then the public key).
// Header {alg: EdDSA, typ: JWT, kid, nonce}; claims {sub, iss: "cdp", aud: ["cdp_service"],
// nbf, exp: +120s, uri: "<METHOD> <host><path>"}. Spec: docs.cdp.coinbase.com/api-reference/v2/authentication
export const CDP_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";

// PKCS#8 prefix for a raw Ed25519 seed (RFC 8410).
const PKCS8_ED25519 = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? unescape(encodeURIComponent(b)) : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function cdpSigner(keyId: string, secretB64: string) {
  const raw = Uint8Array.from(atob(secretB64.trim()), (c) => c.charCodeAt(0));
  if (raw.length !== 64) throw new Error("CDP secret must be an Ed25519 key: base64 of 64 bytes");
  const keyP = crypto.subtle.importKey("pkcs8", new Uint8Array([...PKCS8_ED25519, ...raw.slice(0, 32)]), { name: "Ed25519" }, false, ["sign"]);
  return async (method: string, url: string): Promise<string> => {
    const u = new URL(url);
    const now = Math.floor(Date.now() / 1000);
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const head = b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: keyId, nonce }));
    const body = b64url(JSON.stringify({ sub: keyId, iss: "cdp", aud: ["cdp_service"], nbf: now, exp: now + 120, uri: `${method.toUpperCase()} ${u.host}${u.pathname}` }));
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", await keyP, new TextEncoder().encode(`${head}.${body}`)));
    return `Bearer ${head}.${body}.${b64url(sig)}`;
  };
}
