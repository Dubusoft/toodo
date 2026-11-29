const encode = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function secret(bytes = 32): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export const secretPattern = /^[a-f0-9]{64}$/;
const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const userCodePattern = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;

export function userCode(): string {
  const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => alphabet.charAt(byte % alphabet.length)).join("");
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export async function hash(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(value))));
}

export function equalDigest(first: string, second: string): boolean {
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
  return difference === 0;
}

export async function passwordHash(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encode.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", iterations: 100_000, salt: encode.encode(salt) },
    key,
    256,
  );
  return hex(new Uint8Array(bits));
}
