import { describe, expect, it } from "vitest";

import { isMessageRef, messageLinkAt, plainTaskTextParts, taskIdsOf, taskTextParts } from "./task-links";

const ids = (text: string) => taskIdsOf(taskTextParts(text));
const messages = (text: string) => taskTextParts(text).filter(isMessageRef).map((part) => part.message);

describe("task numbers", () => {
  it("are found standing alone, before punctuation, and in parentheses", () => {
    expect(taskTextParts("see #12, then (#7)")).toEqual([
      "see ",
      { id: 12, text: "#12" },
      ", then (",
      { id: 7, text: "#7" },
      ")",
    ]);
    expect(ids("#3 first")).toEqual([3]);
  });

  it("are not found inside words, entities, paths, or repeated hashes", () => {
    for (const text of ["a#12", "&#12;", "##12", "#12abc", "issue/#12", "#12_x", "#"]) {
      expect(ids(text), text).toEqual([]);
    }
  });

  it("take at most nine digits", () => {
    expect(ids("#123456789")).toEqual([123456789]);
    expect(ids("#1234567890")).toEqual([]);
  });

  it("count once however often they appear", () => {
    expect(ids("#4 and #4 and #5")).toEqual([4, 5]);
  });

  it("are not found in web addresses of plain text", () => {
    expect(plainTaskTextParts("see https://example.com/page#12 and #12")).toEqual([
      "see ",
      "https://example.com/page#12",
      " and ",
      { id: 12, text: "#12" },
    ]);
  });
});

describe("message tokens", () => {
  it("are found standing alone, before punctuation, and before a Hangul particle", () => {
    expect(taskTextParts("see msg:12, then (msg:7) and msg:1485에서")).toEqual([
      "see ",
      { message: 12, place: null, text: "msg:12" },
      ", then (",
      { message: 7, place: null, text: "msg:7" },
      ") and ",
      { message: 1485, place: null, text: "msg:1485" },
      "에서",
    ]);
  });

  it("are not found inside words, paths, entities, or other tokens, nor running on into a word", () => {
    for (const text of ["xmsg:12", "a/msg:12", "re:msg:12", "&msg:12", "msg:12abc", "msg:12_x", "Msg:12", "msg:", "msg:1234567890"]) {
      expect(messages(text), text).toEqual([]);
    }
  });

  it("leave #N a task number", () => {
    expect(taskTextParts("msg:12 and #12")).toEqual([{ message: 12, place: null, text: "msg:12" }, " and ", { id: 12, text: "#12" }]);
    expect(ids("msg:12 and #12")).toEqual([12]);
  });
});

describe("message links", () => {
  const here = `${location.origin}${location.pathname}`;

  it("are this app's own address of a chat message, whatever its hash", () => {
    const link = `${here}?chat=2&thread=5&message=9#host=abc`;
    expect(messageLinkAt(link)).toEqual({ message: 9, place: { channel: 2, thread: 5 }, text: link });
  });

  it("are no other address: another origin or path, or a query naming no message", () => {
    for (const href of [
      `https://elsewhere.example${location.pathname}?chat=2&message=9`,
      `${location.origin}/other/?chat=2&message=9`,
      `${here}?chat=2`,
      `${here}?message=9`,
      "msg:9",
    ]) {
      expect(messageLinkAt(href), href).toBeNull();
    }
  });

  it("refer to their message in plain text, where other addresses stay text", () => {
    const link = `${here}?chat=1&message=9`;
    expect(plainTaskTextParts(`see ${link} and https://example.com/?chat=1&message=9`)).toEqual([
      "see ",
      { message: 9, place: { channel: 1, thread: null }, text: link },
      " and ",
      "https://example.com/?chat=1&message=9",
    ]);
  });
});
