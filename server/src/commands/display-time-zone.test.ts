import { expect, test } from "bun:test";
import { memoryStorage } from "../storage/storage-fixtures.ts";
import { commandFailure } from "./command-fixtures.ts";
import { getDisplayTimeZone, setDisplayTimeZone } from "./display-time-zone.ts";

test("the display time zone is saved by its IANA name, refused when unknown, and cleared by null or blank", () => {
  const storage = memoryStorage();
  expect(getDisplayTimeZone(storage)).toBeNull();

  expect(setDisplayTimeZone(storage, " asia/seoul ")).toBe("Asia/Seoul");
  expect(getDisplayTimeZone(storage)).toBe("Asia/Seoul");

  const error = commandFailure(() => setDisplayTimeZone(storage, "Mars/Olympus"));
  expect(error.kind).toBe("invalidInput");
  expect(error.message).toContain("Mars/Olympus");
  expect(getDisplayTimeZone(storage)).toBe("Asia/Seoul");

  expect(setDisplayTimeZone(storage, "  ")).toBeNull();
  expect(getDisplayTimeZone(storage)).toBeNull();
  setDisplayTimeZone(storage, "UTC");
  expect(setDisplayTimeZone(storage, null)).toBeNull();
  expect(getDisplayTimeZone(storage)).toBeNull();
});
