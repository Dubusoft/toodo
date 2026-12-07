import { describe, expect, it } from "vitest";
import { onServerHost } from "@/components/machine-state";

describe("onServerHost", () => {
  it("is true only for loopback addresses", () => {
    expect(["localhost", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "LOCALHOST"].map(onServerHost)).toEqual(
      Array(6).fill(true),
    );
    expect(["toodo.example.com", "192.168.0.10", "127.0.0.1.example.com", "[::2]", "mac-mini.local"].map(onServerHost)).toEqual(
      Array(5).fill(false),
    );
  });
});
