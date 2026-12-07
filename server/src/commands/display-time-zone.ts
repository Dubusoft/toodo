// The Date display time zone of Settings > General: the zone the web app shows dates in on
// every device.

import { debugString, trim } from "../domain/rust.ts";
import * as settings from "../storage/display-time-zone.ts";
import { command, invalidInput } from "./errors.ts";
import { zoneName } from "./report/calendar.ts";
import type { Command } from "./types.ts";

/** The IANA time zone the web app shows dates in; `null` while none is set. */
export const getDisplayTimeZone: Command<"getDisplayTimeZone"> = command((storage) => settings.displayTimeZone(storage.db));

/** Sets the IANA time zone (e.g. `Asia/Seoul`) the web app shows dates in; `null` or blank unsets it. */
export const setDisplayTimeZone: Command<"setDisplayTimeZone"> = command((storage, timeZone) => {
  const name = timeZone === null ? "" : trim(timeZone);
  const zone = name === "" ? null : zoneName(name);
  if (name !== "" && zone === null) {
    throw invalidInput(
      `unknown time zone ${debugString(name)}; pass an IANA time zone name such as Asia/Seoul or Europe/Berlin, or null to show this device's`,
    );
  }
  settings.setDisplayTimeZone(storage.db, zone);
  return zone;
});
