import { describe, expect, test } from "bun:test";

import { deviceId } from "../domain/device.ts";
import { ACTIVE_WINDOW_MS, MAX_CLIENTS, Presence } from "./presence.ts";

const PC = deviceId(1);
const PHONE = deviceId(2);

describe("presence", () => {
  test("a client counts for the other devices until it reports otherwise or goes quiet", () => {
    const presence = new Presence();
    presence.report("pc-tab", PC, true, 1000);
    expect(presence.activeElsewhere(PHONE, 1000)).toBe(true);
    expect(presence.activeElsewhere(PC, 1000)).toBe(false);
    expect(presence.quietAt(PHONE, 1000)).toBe(1000 + ACTIVE_WINDOW_MS);
    expect(presence.activeElsewhere(PHONE, 1000 + ACTIVE_WINDOW_MS)).toBe(false);

    presence.report("pc-tab", PC, true, 2000);
    presence.report("pc-tab", PC, false, 3000);
    expect(presence.activeElsewhere(PHONE, 3000)).toBe(false);
  });

  test("a browser without a device counts as another device for every device", () => {
    const presence = new Presence();
    presence.report("shared-tab", null, true, 0);
    expect(presence.activeElsewhere(PC, 0)).toBe(true);
    expect(presence.activeElsewhere(PHONE, 0)).toBe(true);
  });

  test("the client that reported longest ago is forgotten past the limit", () => {
    const presence = new Presence();
    presence.report("first", PC, true, 0);
    for (let index = 0; index < MAX_CLIENTS; index += 1) presence.report(`phone-${index}`, PHONE, true, 1);
    expect(presence.activeElsewhere(PHONE, 1)).toBe(false);
  });
});
