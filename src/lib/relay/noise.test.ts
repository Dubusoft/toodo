// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Initiator, keyPairFromSecret, NoiseError, Responder } from "./noise";

const hex = (text: string): Uint8Array => Uint8Array.from(text.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

// The Noise_NX_25519_ChaChaPoly_SHA256 vector of cacophony's vectors/cacophony.txt.
const VECTOR = {
  prologue: "4a6f686e2047616c74",
  initEphemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
  respStatic: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
  respEphemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
  handshakeHash: "6959d38aed4b70824a50c722b47c07e00e88eb3eb14f351c11cbee4f56dac33b",
  messages: [
    ["4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444c756477696720766f6e204d69736573"],
    [
      "4d757272617920526f746862617264",
      "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088430da8899553a0e2d18bb3bcdf632634e25dd60e400ecc50c371de2cd83257c7636c5913e463b6bd3f3efe3eb1c9e92f10dde5d45c312e42ff98cfadd9f9e92b01ec7604e5d2150eef5db0aed53ab203",
    ],
    ["462e20412e20486179656b", "deefd230bea16077f1ceecaad5e4284c3bf2c564e20f694a61b9d4"],
    ["4361726c204d656e676572", "6bfa60de93cf432f460dcc86cf66716c22ffb502125832433808c0"],
    ["4a65616e2d426170746973746520536179", "9c9608d8fc3ef689ae393775e8bb60c16f28ab12ff5c94015961e54addb3d64983"],
    ["457567656e2042f6686d20766f6e2042617765726b", "2490983755cc8a904f08a5876acb67db6821de003421b2f72f9f2389b21105ed4d43c4c799"],
  ],
} as const;

describe("Noise_NX_25519_ChaChaPoly_SHA256", () => {
  it("matches the cacophony test vector byte for byte", () => {
    const respStatic = keyPairFromSecret(hex(VECTOR.respStatic));
    const initiator = new Initiator(hex(VECTOR.prologue), keyPairFromSecret(hex(VECTOR.initEphemeral)));
    const responder = new Responder(hex(VECTOR.prologue), respStatic, keyPairFromSecret(hex(VECTOR.respEphemeral)));
    const [[p0, c0], [p1, c1], ...transportMessages] = VECTOR.messages;

    const hello = initiator.writeHello(hex(p0));
    expect(toHex(hello)).toBe(c0);
    expect(toHex(responder.readHello(hello))).toBe(p0);

    const { message, transport: hostTransport } = responder.writeReply(hex(p1));
    expect(toHex(message)).toBe(c1);
    const reply = initiator.readReply(message);
    expect(toHex(reply.payload)).toBe(p1);
    expect(toHex(reply.remoteStatic)).toBe(toHex(respStatic.publicKey));
    expect(toHex(reply.transport.handshakeHash)).toBe(VECTOR.handshakeHash);
    expect(toHex(hostTransport.handshakeHash)).toBe(VECTOR.handshakeHash);

    transportMessages.forEach(([payload, ciphertext], index) => {
      const [sender, receiver] = index % 2 === 0 ? [reply.transport, hostTransport] : [hostTransport, reply.transport];
      const sealed = sender.send.encrypt(hex(payload));
      expect(toHex(sealed)).toBe(ciphertext);
      expect(toHex(receiver.receive.decrypt(sealed))).toBe(payload);
    });
  });

  it("refuses a reply that was altered on the way", () => {
    const initiator = new Initiator(hex(VECTOR.prologue));
    const responder = new Responder(hex(VECTOR.prologue), keyPairFromSecret(hex(VECTOR.respStatic)));
    responder.readHello(initiator.writeHello());
    const { message } = responder.writeReply();
    message[40] = (message[40] ?? 0) ^ 1;
    expect(() => initiator.readReply(message)).toThrow(NoiseError);
  });

  it("refuses a handshake whose prologues differ", () => {
    const initiator = new Initiator(hex("01"));
    const responder = new Responder(hex("02"), keyPairFromSecret(hex(VECTOR.respStatic)));
    responder.readHello(initiator.writeHello());
    expect(() => initiator.readReply(responder.writeReply().message)).toThrow(NoiseError);
  });
});
