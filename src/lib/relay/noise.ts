/**
 * The Noise handshake of a relay session, `Noise_NX_25519_ChaChaPoly_SHA256` (the Noise Protocol Framework, revision
 * 34), on @noble's X25519, ChaCha20-Poly1305, and SHA-256:
 *
 *     NX:
 *       -> e
 *       <- e, ee, s, es
 *
 * The client (initiator) sends an ephemeral key; the host (responder) answers with its own ephemeral key and its
 * static key, encrypted, and both derive the transport keys. The client learns the host's static key in the
 * handshake and checks it against the host's identity from the payload (`src/lib/relay/session.ts`).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

const PROTOCOL_NAME = "Noise_NX_25519_ChaChaPoly_SHA256";
const DH_BYTES = 32;
const HASH_BYTES = 32;
const TAG_BYTES = 16;
/** Nonce 2^64 - 1 is reserved; a session that would reach it ends instead. */
const MAX_NONCE = 2n ** 64n - 1n;

export type KeyPair = { readonly publicKey: Uint8Array; readonly secretKey: Uint8Array };

export class NoiseError extends Error {
  override readonly name = "NoiseError";
}

export function generateKeyPair(): KeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function keyPairFromSecret(secretKey: Uint8Array): KeyPair {
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  try {
    return x25519.getSharedSecret(secretKey, publicKey);
  } catch {
    // A low-order point gives an all-zero secret, which @noble refuses.
    throw new NoiseError("invalid public key");
  }
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** HKDF as Noise defines it (section 4.3), with two outputs. */
function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(sha256, chainingKey, input);
  const first = hmac(sha256, temp, Uint8Array.of(1));
  const second = hmac(sha256, temp, concat(first, Uint8Array.of(2)));
  return [first, second];
}

/** A cipher state (section 5.1): a key and a counter nonce, little-endian after four zero bytes. */
export class CipherState {
  #key: Uint8Array | null;
  #nonce = 0n;

  constructor(key: Uint8Array | null = null) {
    this.#key = key;
  }

  get hasKey(): boolean {
    return this.#key !== null;
  }

  #nonceBytes(): Uint8Array {
    if (this.#nonce >= MAX_NONCE) throw new NoiseError("nonce exhausted");
    const out = new Uint8Array(12);
    new DataView(out.buffer).setBigUint64(4, this.#nonce, true);
    return out;
  }

  encrypt(plaintext: Uint8Array, ad: Uint8Array = new Uint8Array()): Uint8Array {
    if (this.#key === null) return plaintext;
    const out = chacha20poly1305(this.#key, this.#nonceBytes(), ad).encrypt(plaintext);
    this.#nonce += 1n;
    return out;
  }

  decrypt(ciphertext: Uint8Array, ad: Uint8Array = new Uint8Array()): Uint8Array {
    if (this.#key === null) return ciphertext;
    let out: Uint8Array;
    try {
      out = chacha20poly1305(this.#key, this.#nonceBytes(), ad).decrypt(ciphertext);
    } catch {
      throw new NoiseError("decryption failed");
    }
    this.#nonce += 1n;
    return out;
  }
}

/** The symmetric state of a handshake (section 5.2). */
class SymmetricState {
  #chainingKey: Uint8Array;
  #hash: Uint8Array;
  #cipher = new CipherState();

  constructor(prologue: Uint8Array) {
    const name = new TextEncoder().encode(PROTOCOL_NAME);
    this.#hash = name.byteLength <= HASH_BYTES ? concat(name, new Uint8Array(HASH_BYTES - name.byteLength)) : sha256(name);
    this.#chainingKey = this.#hash;
    this.mixHash(prologue);
  }

  get hash(): Uint8Array {
    return this.#hash;
  }

  mixHash(data: Uint8Array): void {
    this.#hash = sha256(concat(this.#hash, data));
  }

  mixKey(input: Uint8Array): void {
    const [chainingKey, key] = hkdf(this.#chainingKey, input);
    this.#chainingKey = chainingKey;
    this.#cipher = new CipherState(key);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.#cipher.encrypt(plaintext, this.#hash);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.#cipher.decrypt(ciphertext, this.#hash);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [first, second] = hkdf(this.#chainingKey, new Uint8Array());
    return [new CipherState(first), new CipherState(second)];
  }
}

/** The keys of a finished handshake: `send` encrypts what this side sends, `receive` decrypts what it receives. */
export type Transport = {
  readonly send: CipherState;
  readonly receive: CipherState;
  /** The handshake hash, the same on both sides of one session. */
  readonly handshakeHash: Uint8Array;
};

/** The client's side of the handshake. */
export class Initiator {
  readonly #state: SymmetricState;
  readonly #ephemeral: KeyPair;
  #step: "hello" | "reply" | "done" = "hello";

  constructor(prologue: Uint8Array, ephemeral: KeyPair = generateKeyPair()) {
    this.#state = new SymmetricState(prologue);
    this.#ephemeral = ephemeral;
  }

  /** `-> e`, with `payload` after it in the clear (no key is mixed in yet). */
  writeHello(payload: Uint8Array = new Uint8Array()): Uint8Array {
    if (this.#step !== "hello") throw new NoiseError("hello already written");
    this.#step = "reply";
    this.#state.mixHash(this.#ephemeral.publicKey);
    return concat(this.#ephemeral.publicKey, this.#state.encryptAndHash(payload));
  }

  /** `<- e, ee, s, es`: the host's static key, its payload, and the transport keys. */
  readReply(message: Uint8Array): { readonly remoteStatic: Uint8Array; readonly payload: Uint8Array; readonly transport: Transport } {
    if (this.#step !== "reply") throw new NoiseError("no reply is expected");
    if (message.byteLength < DH_BYTES + DH_BYTES + TAG_BYTES + TAG_BYTES) throw new NoiseError("reply too short");
    this.#step = "done";
    const remoteEphemeral = message.subarray(0, DH_BYTES);
    this.#state.mixHash(remoteEphemeral);
    this.#state.mixKey(dh(this.#ephemeral.secretKey, remoteEphemeral));
    const remoteStatic = this.#state.decryptAndHash(message.subarray(DH_BYTES, DH_BYTES * 2 + TAG_BYTES));
    this.#state.mixKey(dh(this.#ephemeral.secretKey, remoteStatic));
    const payload = this.#state.decryptAndHash(message.subarray(DH_BYTES * 2 + TAG_BYTES));
    const [send, receive] = this.#state.split();
    return { remoteStatic, payload, transport: { send, receive, handshakeHash: this.#state.hash } };
  }
}

/** The host's side of the handshake. */
export class Responder {
  readonly #state: SymmetricState;
  readonly #static: KeyPair;
  readonly #ephemeral: KeyPair;
  #remoteEphemeral: Uint8Array | undefined;
  #step: "hello" | "reply" | "done" = "hello";

  constructor(prologue: Uint8Array, staticKey: KeyPair, ephemeral: KeyPair = generateKeyPair()) {
    this.#state = new SymmetricState(prologue);
    this.#static = staticKey;
    this.#ephemeral = ephemeral;
  }

  /** `-> e`: the client's ephemeral key and its payload. */
  readHello(message: Uint8Array): Uint8Array {
    if (this.#step !== "hello") throw new NoiseError("hello already read");
    if (message.byteLength < DH_BYTES) throw new NoiseError("hello too short");
    this.#step = "reply";
    this.#remoteEphemeral = message.slice(0, DH_BYTES);
    this.#state.mixHash(this.#remoteEphemeral);
    return this.#state.decryptAndHash(message.subarray(DH_BYTES));
  }

  /** `<- e, ee, s, es` with `payload`, and the transport keys. */
  writeReply(payload: Uint8Array = new Uint8Array()): { readonly message: Uint8Array; readonly transport: Transport } {
    const remoteEphemeral = this.#remoteEphemeral;
    if (this.#step !== "reply" || remoteEphemeral === undefined) throw new NoiseError("no hello was read");
    this.#step = "done";
    this.#state.mixHash(this.#ephemeral.publicKey);
    this.#state.mixKey(dh(this.#ephemeral.secretKey, remoteEphemeral));
    const encryptedStatic = this.#state.encryptAndHash(this.#static.publicKey);
    this.#state.mixKey(dh(this.#static.secretKey, remoteEphemeral));
    const message = concat(this.#ephemeral.publicKey, encryptedStatic, this.#state.encryptAndHash(payload));
    const [receive, send] = this.#state.split();
    return { message, transport: { send, receive, handshakeHash: this.#state.hash } };
  }
}
