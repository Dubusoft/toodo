import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentMessages, fill, messagesFor } from "@/lib/i18n";
import { en } from "@/locales/en";
import { ko } from "@/locales/ko";

describe("currentMessages", () => {
  afterEach(() => {
    localStorage.removeItem("toodo-locale");
    vi.restoreAllMocks();
  });

  it("starts in Korean for a Korean browser that has shown no language", () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("ko-KR");
    localStorage.removeItem("toodo-locale");
    expect(currentMessages().settings.title).toBe(ko.settings?.title);
  });

  it.each(["en-US", "fr-FR"])("starts in English for a %s browser that has shown no language", (language) => {
    vi.spyOn(navigator, "language", "get").mockReturnValue(language);
    localStorage.removeItem("toodo-locale");
    expect(currentMessages()).toBe(en);
  });

  it("keeps the language this browser last showed, whatever its own language is", () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
    localStorage.setItem("toodo-locale", "ko");
    expect(currentMessages().settings.title).toBe(ko.settings?.title);
  });
});

describe("messagesFor", () => {
  it("shows a key the Korean catalog lacks in English", () => {
    const english = en as Record<string, Record<string, unknown>>;
    const korean = ko as Record<string, Record<string, unknown> | undefined>;
    const expected = Object.fromEntries(
      Object.entries(english).map(([area, messages]) => [
        area,
        Object.fromEntries(Object.keys(messages).map((key) => [key, korean[area]?.[key] ?? messages[key]])),
      ]),
    );
    expect(messagesFor("ko")).toEqual(expected);
    expect(messagesFor("ko").settings.title).toBe(ko.settings?.title);
  });

  it("is the English catalog itself for English", () => {
    expect(messagesFor("en")).toBe(en);
  });
});

describe("fill", () => {
  it("puts elements in place of their names and leaves an unknown name as written", () => {
    const { container } = render(<p>{fill("Run {command} on {host}, not {other}.", { command: <code>toodo update</code>, host: "the host" })}</p>);
    expect(container.innerHTML).toBe("<p>Run <code>toodo update</code> on the host, not {other}.</p>");
  });
});
