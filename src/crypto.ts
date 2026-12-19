// AES-256-GCM envelope encryption for tenant secrets, plus HMAC-signed
// tokens (invite links and R2 share links) derived from MASTER_KEK via HKDF.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let kekPromise: Promise<CryptoKey> | null = null;
let signKeyPromise: Promise<CryptoKey> | null = null;

function loadKekBytes(kekB64: string): Uint8Array {
	const bytes = Uint8Array.from(atob(kekB64), (c) => c.charCodeAt(0));
	if (bytes.byteLength !== 32) {
		throw new Error("MASTER_KEK must be a base64-encoded 32-byte key");
	}
	return bytes;
}

function kek(env: Env): Promise<CryptoKey> {
	kekPromise ??= crypto.subtle.importKey("raw", loadKekBytes(env.MASTER_KEK), "AES-GCM", false, [
		"encrypt",
		"decrypt",
	]);
	return kekPromise;
}

// HKDF-derived signing key so share/invite tokens never touch the raw KEK.
function signKey(env: Env): Promise<CryptoKey> {
	signKeyPromise ??= crypto.subtle
		.importKey("raw", loadKekBytes(env.MASTER_KEK), "HKDF", false, ["deriveKey"])
		.then((hkdf) =>
			crypto.subtle.deriveKey(
				{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encoder.encode("hermes-signed-links") },
				hkdf,
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign", "verify"],
			),
		);
	return signKeyPromise;
}

export async function encryptSecret(env: Env, plaintext: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		await kek(env),
		encoder.encode(plaintext),
	);
	const packed = new Uint8Array(iv.byteLength + ciphertext.byteLength);
	packed.set(iv, 0);
	packed.set(new Uint8Array(ciphertext), iv.byteLength);
	return btoa(String.fromCharCode(...packed));
}

export async function decryptSecret(env: Env, packedB64: string): Promise<string> {
	const packed = Uint8Array.from(atob(packedB64), (c) => c.charCodeAt(0));
	const iv = packed.subarray(0, 12);
	const ciphertext = packed.subarray(12);
	const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await kek(env), ciphertext);
	return decoder.decode(plain);
}

function b64urlEncode(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
	const b64 = s.replaceAll("-", "+").replaceAll("_", "/");
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export interface SignedPayload {
	t: string; // token type: "inv" | "shr"
	exp: number; // ms epoch
	[key: string]: unknown;
}

export async function signToken(env: Env, payload: SignedPayload): Promise<string> {
	const payloadB64 = b64urlEncode(encoder.encode(JSON.stringify(payload)));
	const sig = await crypto.subtle.sign("HMAC", await signKey(env), encoder.encode(payloadB64));
	return `${payloadB64}.${b64urlEncode(new Uint8Array(sig))}`;
}

// Returns the decoded payload when the signature is valid, the type matches
// and the token is unexpired; null otherwise.
export async function verifyToken(env: Env, token: string, type: string): Promise<SignedPayload | null> {
	const dot = token.lastIndexOf(".");
	if (dot <= 0) return null;
	const payloadB64 = token.slice(0, dot);
	let sig: Uint8Array;
	let payload: SignedPayload;
	try {
		sig = b64urlDecode(token.slice(dot + 1));
		payload = JSON.parse(decoder.decode(b64urlDecode(payloadB64))) as SignedPayload;
	} catch {
		return null;
	}
	const ok = await crypto.subtle.verify("HMAC", await signKey(env), sig, encoder.encode(payloadB64));
	if (!ok || payload.t !== type || typeof payload.exp !== "number" || payload.exp < Date.now()) {
		return null;
	}
	return payload;
}
