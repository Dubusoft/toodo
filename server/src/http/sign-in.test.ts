import { expect, test } from "bun:test";

import { DeviceLabel } from "../domain/device.ts";
import { loopbackOrigin, normalizeSignInCode, SIGN_IN_LIFETIME_MS, signInCommands, SignIns } from "./sign-in.ts";

const phone = { label: DeviceLabel.parse("Phone"), scope: "full", lifetimeDays: 90 } as const;

const issue = (signIns: SignIns, peer = "192.0.2.1") => signIns.issue(phone, peer)!;

test("a code is approved once, and its sign-in is collected once", () => {
  const signIns = new SignIns(() => 1_000_000);
  const shown = issue(signIns);
  expect(shown.expiresAt).toBe(Math.floor((1_000_000 + SIGN_IN_LIFETIME_MS) / 1000));
  expect(signIns.collect(shown.request)).toEqual({ kind: "pending", expiresAt: shown.expiresAt });
  expect(signIns.collect("not the request")).toEqual({ kind: "unknown" });

  expect(signIns.approve(shown.code)).toBe(phone);
  expect(signIns.approve(shown.code)).toBeNull();
  expect(signIns.collect(shown.request)).toEqual({ kind: "approved", device: phone });
  expect(signIns.collect(shown.request)).toEqual({ kind: "unknown" });
});

test("an expired code is refused, and a late approval still reaches its browser", () => {
  let now = 1_000_000;
  const signIns = new SignIns(() => now);
  const expired = issue(signIns);
  const late = issue(signIns);
  now += SIGN_IN_LIFETIME_MS - 1;
  expect(signIns.approve(late.code)).toBe(phone);
  now += 1;
  expect(signIns.approve(expired.code)).toBeNull();
  expect(signIns.collect(expired.request)).toEqual({ kind: "unknown" });
  expect(signIns.collect(late.request)).toEqual({ kind: "approved", device: phone });

  const abandoned = issue(signIns);
  expect(signIns.approve(abandoned.code)).toBe(phone);
  now += SIGN_IN_LIFETIME_MS;
  expect(signIns.collect(abandoned.request)).toEqual({ kind: "unknown" });
});

test("an address over its cap evicts only its own oldest sign-in", () => {
  const signIns = new SignIns(() => 1_000_000);
  const other = issue(signIns, "192.0.2.2");
  const flood = Array.from({ length: 20 }, () => issue(signIns, "192.0.2.3"));
  expect(signIns.collect(other.request).kind).toBe("pending");
  expect(signIns.collect(flood[0]!.request).kind).toBe("unknown");
  expect(signIns.collect(flood[15]!.request).kind).toBe("unknown");
  expect(signIns.collect(flood[16]!.request).kind).toBe("pending");
  expect(signIns.approve(other.code)).toBe(phone);
  expect(signIns.collect(other.request).kind).toBe("approved");
});

test("a full table drops the oldest only when its address holds more than one, else refuses", () => {
  const signIns = new SignIns(() => 1_000_000);
  const singles = Array.from({ length: 16 }, (_, i) => issue(signIns, `192.0.2.${10 + i}`));
  expect(signIns.issue(phone, "192.0.2.99")).toBeNull();
  expect(signIns.collect(singles[0]!.request).kind).toBe("pending");

  const crowded = new SignIns(() => 1_000_000);
  const first = [issue(crowded, "192.0.2.1"), issue(crowded, "192.0.2.1")];
  for (let i = 0; i < 14; i += 1) issue(crowded, `192.0.2.${10 + i}`);
  expect(crowded.issue(phone, "192.0.2.99")).not.toBeNull();
  expect(crowded.collect(first[0]!.request).kind).toBe("unknown");
  expect(crowded.collect(first[1]!.request).kind).toBe("pending");
});

test("a code is read back without regard to case, dashes, or letters that look like digits", () => {
  expect(normalizeSignInCode("ab1o-il 0z")).toBe("AB10110Z");
});

test("the commands read the token file from $HOME when it lies there and post to loopback", () => {
  const origin = loopbackOrigin({ hostname: "0.0.0.0", port: 47616 });
  expect(origin).toBe("http://127.0.0.1:47616");
  expect(loopbackOrigin({ hostname: "::", port: 1 }, 2)).toBe("http://[::1]:2");
  const home = signInCommands("7K2M-9QXD-4TRB", origin, "/home/ada/.local/share/toodo-server/web-token", "/home/ada");
  expect(home.linux).toBe(
    `curl -sS -X POST -H "Authorization: Bearer $(cat "$HOME/.local/share/toodo-server/web-token")" 'http://127.0.0.1:47616/api/sign-in/approve/7K2M-9QXD-4TRB'`,
  );
  expect(home.macos).toBe(home.linux);
  expect(home.windows).toBe(
    `Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:47616/api/sign-in/approve/7K2M-9QXD-4TRB' -Headers @{ Authorization = "Bearer $((Get-Content -Raw "$HOME/.local/share/toodo-server/web-token").Trim())" }`,
  );
  const elsewhere = signInCommands("7K2M-9QXD-4TRB", origin, "/srv/it's/web-token", "/home/ada");
  expect(elsewhere.linux).toContain(`$(cat '/srv/it'\\''s/web-token')`);
  expect(elsewhere.windows).toContain(`Get-Content -Raw '/srv/it''s/web-token'`);
});
