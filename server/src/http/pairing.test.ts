import { expect, test } from "bun:test";

import { normalizePairingCode, PAIRING_LIFETIME_MS, PairingCodes } from "./pairing.ts";

test("a pairing code works once, until it expires", () => {
  let now = 1_000_000;
  const codes = new PairingCodes(() => now);
  const first = codes.issue();
  expect(first.expiresAt).toBe(Math.floor((now + PAIRING_LIFETIME_MS) / 1000));
  expect(codes.redeem(first.code)).toBe(true);
  expect(codes.redeem(first.code)).toBe(false);

  const late = codes.issue();
  now += PAIRING_LIFETIME_MS;
  expect(codes.redeem(late.code)).toBe(false);
});

test("a code is read back without regard to case, dashes, or letters that look like digits", () => {
  expect(normalizePairingCode("ab1o-il 0z")).toBe("AB10110Z");
});
