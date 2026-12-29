import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseToodoRef, supervisorToodoChat, ToodoChat, ToodoChatError, toodoDelete, toodoInbound } from "../src/messenger/toodo-chat.ts";
import { replaceKnownSecrets } from "../src/redact.ts";
import { TOODO_TOOL_NOT_FOUND, type ToodoAttachment, type ToodoFile, type ToodoMcp, ToodoWriteFailed } from "../src/toodo-client.ts";

const message = (id: number, body: string, thread: number | null = null, attachments: ToodoAttachment[] = []) => ({
  id, channelId: 1, threadId: thread, author: "user", body, attachments,
});

type Mcp = Pick<ToodoMcp, "call" | "uploadAttachment" | "attachment">;

/** An MCP connection whose tools answer `call`; files are refused unless a test overrides them. */
const mcp = (call: Mcp["call"], files: Partial<Pick<Mcp, "uploadAttachment" | "attachment">> = {}): Mcp => ({
  call,
  uploadAttachment: files.uploadAttachment ?? (async () => { throw new Error("unexpected upload"); }),
  attachment: files.attachment ?? (async () => { throw new Error("unexpected download"); }),
});

const fakeChat = (pending: ReturnType<typeof message>[], calls: string[], files: Partial<Pick<Mcp, "attachment">> = {}) => {
  let taken = false;
  return new ToodoChat(mcp(async (name: string) => {
    calls.push(name);
    if (name === "peek_pending") return taken ? [] : pending;
    if (name === "take_pending") { taken = true; return pending; }
    if (name === "peek_deleted_chat" || name === "take_deleted_chat") return [];
    throw new Error(`unexpected tool ${name}`);
  }, files));
};

const dir = (): string => mkdtempSync(join(tmpdir(), "toodo-chat-"));

test("a pass journals the peeked messages before it takes them", async () => {
  const calls: string[] = [];
  const journal: string[] = [];
  const chat = fakeChat([message(4, "hello"), message(5, "in a thread", 9)], calls);
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id, line) => { calls.push(`enqueue ${id}`); journal.push(line); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect(calls.slice(0, 4)).toEqual(["peek_pending", "enqueue toodo-chat:4", "enqueue toodo-chat:5", "take_pending"]);
  expect(journal.slice(0, 2)).toEqual(["INBOUND toodo:channel/1 4 owner hello", "INBOUND toodo:thread/9 5 owner in a thread"]);
});

test("a message posted between the peek and the take is journaled from the take", async () => {
  const journal = new Map<string, string>();
  let peeks = 0;
  const chat = new ToodoChat(mcp(async (name: string) => {
    if (name === "peek_pending") return ++peeks === 1 ? [message(4, "first")] : [];
    if (name.endsWith("_deleted_chat")) return [];
    return [message(4, "first"), message(5, "late")];
  }));
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id, line) => { if (!journal.has(id)) journal.set(id, line); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect([...journal.keys()]).toEqual(["toodo-chat:4", "toodo-chat:5"]);
});

test("against a server that takes ids, a pass takes exactly the peeked ids and a message arriving after the peek stays pending", async () => {
  const pending = [message(4, "first")];
  const deleted = [{ id: 7, channelId: 1, threadId: 9 }];
  const calls: [string, unknown][] = [];
  const journal: string[] = [];
  const chat = new ToodoChat({
    ...mcp(async (name: string, args: Record<string, unknown>) => {
      calls.push([name, args]);
      if (name === "peek_pending") {
        const peeked = [...pending];
        // The owner posts again right after the peek answered.
        if (!pending.some((m) => m.id === 5)) pending.push(message(5, "late"));
        return peeked;
      }
      if (name === "take_pending") {
        const ids = args.ids as number[];
        const taken = pending.filter((m) => ids.includes(m.id));
        for (const m of taken) pending.splice(pending.indexOf(m), 1);
        return taken;
      }
      if (name === "peek_deleted_chat") return deleted;
      if (name === "take_deleted_chat") return deleted.splice(0).filter((d) => (args.ids as number[]).includes(d.id));
      throw new Error(`unexpected tool ${name}`);
    }),
    capabilities: async () => ({
      effectKey: true, statusLine: true, takeIds: true, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
    }),
  });
  let now = 0;
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id) => { journal.push(id); }, attachmentDir: dir(), now: () => now, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect(calls.filter(([name]) => name.startsWith("take_"))).toEqual([["take_pending", { ids: [4] }], ["take_deleted_chat", { ids: [7] }]]);
  expect(journal).toEqual(["toodo-chat:4", "toodo-chat:7:delete"]);
  expect(pending.map((m) => m.id)).toEqual([5]);
  // The next safety poll is due.
  now = 1;
  await inbound.tick();
  expect(journal).toEqual(["toodo-chat:4", "toodo-chat:7:delete", "toodo-chat:5"]);
  expect(pending).toEqual([]);
});

test("a keyed reply sends effect_key and reports a replay; statusLine writes only the status fields", async () => {
  const calls: [string, unknown][] = [];
  let replay = false;
  const chat = new ToodoChat(mcp(async (name: string, args: unknown) => {
    calls.push([name, args]);
    return name === "reply_in_chat" ? { ...message(11, "answer", 9), ...(replay ? { replayed: true } : {}) } : {};
  }));
  const first = await chat.reply(parseToodoRef("toodo:thread/9"), "answer", [4], [], [], false, undefined, "c-answer:h:9:4:r1");
  expect(first.replayed).toBeUndefined();
  replay = true;
  expect((await chat.reply(parseToodoRef("toodo:thread/9"), "answer", [4], [], [], false, undefined, "c-answer:h:9:4:r1")).replayed).toBe(true);
  expect(calls[0]).toEqual(["reply_in_chat", { body: "answer", thread_id: 9, handles: [4], effect_key: "c-answer:h:9:4:r1" }]);
  await chat.statusLine(9, " reading the brief ", "lane:blog-1", 3);
  expect(calls.at(-1)).toEqual(["update_thread", { id: 9, status_line: "reading the brief", status_source: "lane:blog-1", status_version: 3 }]);
  await chat.formNotice(11, " The wait timed out. ");
  await chat.formNotice(11, null);
  expect(calls.slice(-2)).toEqual([
    ["set_form_notice", { id: 11, notice: "The wait timed out." }], ["set_form_notice", { id: 11, notice: null }],
  ]);
  // A connection without the probe reports no capability.
  expect(await chat.capabilities()).toEqual({
    effectKey: false, statusLine: false, takeIds: false, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false,
  });
});

test("the typing dots are set at the place the reply goes", async () => {
  const calls: unknown[] = [];
  const chat = new ToodoChat(mcp(async (name: string, args: unknown) => { calls.push([name, args]); return { typing: true }; }));
  await chat.typing(parseToodoRef("toodo:thread/9"), true);
  await chat.typing(parseToodoRef("toodo"), false);
  expect(calls).toEqual([["set_typing", { typing: true, thread_id: 9 }], ["set_typing", { typing: false, channel_id: 1 }]]);
});

test("nothing is taken when journaling fails, so the messages stay pending", async () => {
  const calls: string[] = [];
  const chat = new ToodoChat(mcp(async (name: string) => { calls.push(name); return name.endsWith("_deleted_chat") ? [] : [message(4, "hello")]; }));
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: () => { throw new Error("journal unavailable"); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await expect(inbound.tick()).rejects.toThrow("journal unavailable");
  expect(calls).toEqual(["peek_pending"]);
});

const deletion = (id: number, thread: number | null, channelId = 1) => ({ id, channelId, threadId: thread, deletedAt: 100 + id });

/** A chat with no pending messages whose deletions are `deleted` until taken; `calls` records the tools used. */
const deletionChat = (deleted: ReturnType<typeof deletion>[], calls: string[]) => {
  let taken = false;
  return new ToodoChat(mcp(async (name: string) => {
    calls.push(name);
    if (name === "peek_pending" || name === "take_pending") return [];
    if (name === "peek_deleted_chat") return taken ? [] : deleted;
    if (name === "take_deleted_chat") { taken = true; return deleted; }
    throw new Error(`unexpected tool ${name}`);
  }));
};

test("a deleted owner message is journaled with its exact id and line, in a thread and in a channel", async () => {
  const calls: string[] = [];
  const journal: [string, string][] = [];
  const chat = deletionChat([deletion(7, 3), deletion(8, null, 2)], calls);
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id, line) => { calls.push(`enqueue ${id}`); journal.push([id, line]); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect(journal.slice(0, 2)).toEqual([
    ["toodo-chat:7:delete", "INBOUND_DELETE toodo:thread/3 7 owner"],
    ["toodo-chat:8:delete", "INBOUND_DELETE toodo:channel/2 8 owner"],
  ]);
  expect(calls).toEqual(["peek_pending", "peek_deleted_chat", "enqueue toodo-chat:7:delete", "enqueue toodo-chat:8:delete", "take_deleted_chat", "enqueue toodo-chat:7:delete", "enqueue toodo-chat:8:delete"]);
  expect(toodoDelete({ id: 7, place: { kind: "thread", id: 3 } })).toEqual({ id: "toodo-chat:7:delete", line: "INBOUND_DELETE toodo:thread/3 7 owner" });
});

test("a pass with deletions and no pending messages still journals and takes them", async () => {
  const calls: string[] = [];
  const chat = deletionChat([deletion(5, null)], calls);
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: () => {}, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect(calls).toContain("take_deleted_chat");
  expect(calls).not.toContain("take_pending");
});

test("a toodo-server without the deleted-chat tools is read as no deletions, logged once", async () => {
  const logs: string[] = [];
  const journal: string[] = [];
  const chat = new ToodoChat(mcp(async (name: string) => {
    if (name === "peek_pending" || name === "take_pending") return [message(4, "hi")];
    throw new ToodoWriteFailed(`toodo-server ${name} failed: tool not found`, TOODO_TOOL_NOT_FOUND);
  }));
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id) => { journal.push(id); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: (l) => { logs.push(l); } });
  await inbound.tick();
  await inbound.tick();
  expect(journal).toContain("toodo-chat:4");
  expect(logs).toHaveLength(1);
});

test("another failure of the deletion tools fails the pass", async () => {
  const chat = new ToodoChat(mcp(async (name: string) => {
    if (name === "peek_pending") return [];
    throw new ToodoWriteFailed(`toodo-server ${name} answered HTTP 500`);
  }));
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: () => {}, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await expect(inbound.tick()).rejects.toThrow("HTTP 500");
});

test("an owner's attached file is saved for the lead and its INBOUND line names the saved path", async () => {
  const root = dir();
  const photo: ToodoAttachment = { id: 31, name: "../photo 1.png", contentType: "image/png", size: 3 };
  const downloads: number[] = [];
  const chat = fakeChat([message(7, "two\nlines", 3, [photo])], [], { attachment: async (id) => { downloads.push(id); return new Uint8Array([1, 2, 3]); } });
  const journal = new Map<string, string>();
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (id, line) => { if (!journal.has(id)) journal.set(id, line); }, attachmentDir: root, now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  const path = join(root, "7", "31-_photo_1.png");
  expect(journal.get("toodo-chat:7")).toBe(`INBOUND toodo:thread/3 7 owner two lines [attachment name=../photo_1.png type=image/png path=${path}]`);
  expect([...readFileSync(path)]).toEqual([1, 2, 3]);
  // The take repeats the peeked message: the file already saved is not fetched again.
  expect(downloads).toEqual([31]);
});

test("a file that cannot be fetched still journals the message, naming the attachment and the error", async () => {
  const chat = fakeChat([message(8, "", null, [{ id: 32, name: "a.pdf", contentType: "application/pdf", size: 9 }])], [], {
    attachment: async () => { throw new Error("toodo-server attachment 32 answered HTTP 404"); },
  });
  const journal: string[] = [];
  const inbound = supervisorToodoChat({ chat: () => chat, enqueue: (_id, line) => { journal.push(line); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} });
  await inbound.tick();
  expect(journal[0]).toBe("INBOUND toodo:channel/1 8 owner (no text) [attachment name=a.pdf type=application/pdf id=32 error=toodo-server attachment 32 answered HTTP 404]");
});

test("Dori's message carries the ids of its uploaded files and may then have no text", async () => {
  const sent: Record<string, unknown>[] = [];
  const uploaded: ToodoFile[] = [];
  const chat = new ToodoChat(mcp(async (name, args) => {
    if (name !== "reply_in_chat") throw new Error(`unexpected tool ${name}`);
    sent.push(args);
    return { id: 50, channelId: 1, threadId: 4, author: "agent", body: "report.md", attachments: [{ id: 41, name: "report.md", contentType: "text/markdown", size: 2 }] };
  }, { uploadAttachment: async (file) => { uploaded.push(file); return { id: 41, name: file.name, contentType: file.contentType, size: file.data.length }; } }));
  const file = await chat.upload({ name: "report.md", data: new Uint8Array([35, 10]), contentType: "text/markdown" });
  const reply = await chat.reply({ kind: "thread", id: 4 }, " ", [], [file.id]);
  expect(uploaded.map((f) => f.name)).toEqual(["report.md"]);
  expect(sent).toEqual([{ body: "", thread_id: 4, handles: [], attachments: [41] }]);
  expect(reply.attachments.map((a) => a.id)).toEqual([41]);
  await expect(chat.reply({ kind: "thread", id: 4 }, " ")).rejects.toThrow(ToodoChatError);
});

/** A chat whose `reply_in_chat` records the body it was sent. */
const replyChat = (bodies: string[]) => new ToodoChat(mcp(async (name, args) => {
  if (name !== "reply_in_chat") throw new Error(`unexpected tool ${name}`);
  bodies.push(String(args.body));
  return { id: 60, channelId: 1, threadId: null, author: "agent", body: String(args.body), attachments: [] };
}));

afterEach(() => replaceKnownSecrets([]));

test("a literal backslash-n in Dori's message is posted as a real line break, except inside code", async () => {
  const bodies: string[] = [];
  const chat = replyChat(bodies);
  await chat.reply({ kind: "thread", id: 4 }, "done\\nnext: `a\\nb`\\r\\nC:\\\\new\n```\nx\\ny\n```");
  expect(bodies).toEqual(["done\nnext: `a\\nb`\nC:\\\\new\n```\nx\\ny\n```"]);
});

test("secrets stay masked whether they hold a literal backslash-n or are typed with one", async () => {
  const escaped = "{\"blob\":\"k9-part-one\\nk9-part-two\"}";
  replaceKnownSecrets([escaped, "abcd1234\nefgh5678"]);
  const bodies: string[] = [];
  const chat = replyChat(bodies);
  await chat.reply({ kind: "thread", id: 4 }, `key ${escaped}\\nnext abcd1234\\nefgh5678 end`);
  expect(bodies).toEqual(["key [REDACTED]\nnext [REDACTED] end"]);
});

test("an INBOUND line without files flattens the text", () => {
  const m = { id: 7, place: { kind: "thread" as const, id: 3 }, author: "user" as const, body: "two\nlines", attachments: [] };
  expect(toodoInbound(m)).toEqual({ id: "toodo-chat:7", line: "INBOUND toodo:thread/3 7 owner two lines" });
});

test("a reply's INBOUND line quotes the message it answers, and a reply to a deleted one is journaled all the same", async () => {
  const journal: string[] = [];
  const long = `Pick a plan. ${"가".repeat(600)} 1 or 2?`;
  const reply = (id: number, body: string, original: { author: string; body: string } | null) =>
    ({ ...message(id, body), replyTo: { messageId: 3, original } });
  const chat = fakeChat([
    reply(4, "the second", { author: "agent", body: "Which one?\n\n1. A\n2. B" }),
    reply(5, "never mind", null),
    reply(6, "1", { author: "agent", body: long }),
  ], []);
  await supervisorToodoChat({ chat: () => chat, enqueue: (_id, line) => { journal.push(line); }, attachmentDir: dir(), now: () => 0, pollMs: 1, log: () => {} }).tick();
  expect(journal.slice(0, 2)).toEqual([
    "INBOUND toodo:channel/1 4 owner the second [reply to msg:3 dori: Which one? 1. A 2. B]",
    "INBOUND toodo:channel/1 5 owner never mind [reply to msg:3, deleted since]",
  ]);
  expect(journal[2]).toStartWith("INBOUND toodo:channel/1 6 owner 1 [reply to msg:3 dori: Pick a plan. 가");
  expect(journal[2]).toEndWith("가 1 or 2?]");
  expect(Bun.stringWidth(journal[2] ?? "")).toBeLessThan(768);
});

test("Toodo chat refs name a channel, a thread or the default room", () => {
  expect(parseToodoRef("toodo:channel/1")).toEqual({ kind: "channel", id: 1 });
  expect(parseToodoRef("toodo:thread/42")).toEqual({ kind: "thread", id: 42 });
  expect(parseToodoRef("toodo")).toEqual({ kind: "channel", id: 1 });
  expect(() => parseToodoRef("toodo:thread/0")).toThrow(ToodoChatError);
  expect(() => parseToodoRef("discord:1/2")).toThrow(ToodoChatError);
});

test("ensureOpen reopens a closed thread and leaves an open one alone", async () => {
  const calls: Record<string, unknown>[] = [];
  const chat = new ToodoChat(mcp(async (name: string, args: Record<string, unknown> = {}) => {
    if (name === "list_threads") return [{ id: 3, status: "closed", awaitingAt: null }, { id: 4, status: "open", awaitingAt: "2026-12-03T00:00:00Z" }];
    calls.push({ name, ...args });
    return {};
  }));
  await chat.ensureOpen(4);
  expect(calls).toEqual([]);
  await chat.ensureOpen(3);
  expect(calls).toEqual([{ name: "update_thread", id: 3, status: "open" }]);
  await expect(chat.ensureOpen(9)).rejects.toBeInstanceOf(ToodoChatError);
  expect(await chat.threads()).toEqual([{ id: 3, status: "closed", awaiting: false }, { id: 4, status: "open", awaiting: true }]);
});
