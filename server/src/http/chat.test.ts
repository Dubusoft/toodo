import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { chatAttachmentId, FIRST_CHANNEL } from "../domain/chat.ts";
import { closeChatActions, postAgentMessage, postUserMessage } from "../storage/chat.ts";
import { AGENT, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { READY } from "./event-log.ts";

let servers: TestServer[] = [];

async function start(options: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

describe("chat", () => {
  test("chat attachments go up and come back to people", async () => {
    const server = await start({ attachmentLimit: 64 });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const uploaded = await server.fetch("POST", "/api/chat/attachments?name=shots%2Fscreen.png", {
      token: WEB,
      body: png,
      headers: { "content-type": "image/png" },
    });
    expect(uploaded.status).toBe(201);
    const attachment = (await uploaded.json()) as { id: number };
    expect(attachment).toMatchObject({ name: "screen.png", contentType: "image/png", size: png.length });
    postUserMessage(
      server.services.storage.db,
      { place: { kind: "channel", id: FIRST_CHANNEL }, body: "See", clientId: "c1", attachments: [chatAttachmentId(attachment.id)], replyTo: null },
      server.services.storage.now(),
    );

    const sent = await server.fetch("GET", `/api/chat/attachments/${attachment.id}`, { token: WEB });
    expect(sent.status).toBe(200);
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(png);
    expect(sent.headers.get("content-disposition")).toBe(`inline; filename="screen.png"; filename*=UTF-8''screen.png`);
    expect(sent.headers.get("x-content-type-options")).toBe("nosniff");
    expect(sent.headers.get("content-security-policy")).toStartWith("sandbox");
    expect((await server.fetch("GET", `/api/chat/attachments/${attachment.id}`, { token: AGENT })).status).toBe(401);
    expect((await server.fetch("GET", "/api/chat/attachments/999", { token: WEB })).status).toBe(404);

    const page = (await (await server.fetch("POST", "/api/chat/attachments?name=page.html", {
      token: WEB,
      body: "<script>1</script>",
      headers: { "content-type": "text/html" },
    })).json()) as { id: number };
    const download = await server.fetch("GET", `/api/chat/attachments/${page.id}`, { token: WEB });
    expect(download.headers.get("content-disposition")).toStartWith("attachment;");

    const tooBig = await server.fetch("POST", "/api/chat/attachments?name=big.bin", { token: WEB, body: new Uint8Array(65) });
    expect(tooBig.status).toBe(413);
    const unnamed = await server.fetch("POST", "/api/chat/attachments", { token: WEB, body: "x" });
    expect(unnamed.status).toBe(422);
    // The two uploads kept are the only files: refused ones leave nothing behind.
    expect(readdirSync(join(server.dir, "attachments"))).toHaveLength(2);
  });

  test("choosing an action announces the chat change once", async () => {
    const server = await start();
    const { storage } = server.services;
    const asked = postAgentMessage(
      storage.db,
      { place: null, body: "Deploy?", handles: [], actions: [{ key: "go", label: "Go", style: "primary" }], changeable: false, form: null, attachments: [] },
      storage.now(),
    );
    const stream = server.services.events.stream(null);
    const choose = (client: string) =>
      server.send("POST", "/api/rpc/choose_chat_action", WEB, { messageId: asked.id, key: "go", clientId: client });
    const chosen = await choose("k1");
    expect(chosen.status).toBe(200);
    expect(chosen.body.body).toBe("Go");
    expect(chosen.body.choiceOf.key).toBe("go");
    expect((await choose("k2")).status).toBe(409);
    const events = stream.ready();
    expect(events.map((event) => event.name)).toEqual([READY, "chat-changed"]);
  });

  test("a changeable choice changes until the agent closes the actions", async () => {
    const server = await start();
    const { storage } = server.services;
    const actions = [
      { key: "a", label: "A", style: "default" as const },
      { key: "b", label: "B", style: "default" as const },
    ];
    const asked = postAgentMessage(
      storage.db,
      { place: null, body: "Which?", handles: [], actions, changeable: true, form: null, attachments: [] },
      storage.now(),
    );
    const choose = (key: string, client: string) =>
      server.send("POST", "/api/rpc/choose_chat_action", WEB, { messageId: asked.id, key, clientId: client });
    const first = await choose("a", "k1");
    const second = await choose("b", "k2");
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body.id).not.toBe(first.body.id);
    const listed = await server.send("POST", "/api/rpc/list_chat", WEB, { place: { channel: FIRST_CHANNEL }, before: null });
    const offered = (listed.body.messages as { id: number; choices: { key: string }[]; changeable: boolean }[])
      .find((m) => m.id === asked.id);
    expect(offered?.changeable).toBe(true);
    expect(offered?.choices.map((c) => c.key)).toEqual(["a", "b"]);
    closeChatActions(storage.db, asked.id, storage.now());
    const refused = await choose("a", "k3");
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ kind: "rejected", code: "rejected" });
  });

  test("a form saves drafts and takes submissions over RPC until the agent closes it", async () => {
    const server = await start();
    const { storage } = server.services;
    const form = {
      title: "Plan",
      items: [
        { id: "D1", question: "Which?", details: [], options: ["A", "B"], recommend: 2, allowText: false },
        { id: "D2", question: "How?", details: [], options: ["Fast"], recommend: 1, allowText: true },
      ],
    };
    const asked = postAgentMessage(
      storage.db,
      { place: null, body: "Questions", handles: [], actions: [], changeable: false, form, attachments: [] },
      storage.now(),
    );
    const stream = server.services.events.stream(null);
    const rpc = (command: string, args: unknown) => server.send("POST", `/api/rpc/${command}`, WEB, args);
    const draft = await rpc("save_chat_form_draft", { messageId: asked.id, answers: [{ item: "D2", choice: null, text: " Mine " }] });
    expect(draft.status).toBe(200);
    expect(draft.body.form.draft).toEqual([{ item: "D2", choice: null, text: "Mine" }]);
    const answers = [{ item: "D1", choice: 1, text: null }, { item: "D2", choice: null, text: "Mine" }];
    const submitted = await rpc("submit_chat_form", { messageId: asked.id, answers, clientId: "f1" });
    expect(submitted.status).toBe(200);
    expect([submitted.body.author, submitted.body.body]).toEqual(["user", 'Q1 → 1. A\nQ2 → "Mine"']);
    // A web app that sends no note submits none.
    expect(submitted.body.formOf).toEqual({ messageId: asked.id, answers, note: null });
    expect(stream.ready().map((event) => event.name)).toEqual([READY, "chat-changed", "chat-changed"]);
    const offered = await rpc("get_chat_message", { id: asked.id });
    expect(offered.body.form.submitted).toMatchObject({ answerId: submitted.body.id, answers, note: null });
    const noted = await rpc("submit_chat_form", { messageId: asked.id, answers, clientId: "f2", note: " Ship it " });
    expect([noted.status, noted.body.body, noted.body.formOf.note]).toEqual([
      200,
      'Q1 → 1. A\nQ2 → "Mine"\nNote → "Ship it"',
      "Ship it",
    ]);

    const both = await rpc("save_chat_form_draft", { messageId: asked.id, answers: [{ item: "D2", choice: 1, text: "x" }] });
    expect([both.status, both.body.code]).toEqual([422, "invalidInput"]);
    const typed = await rpc("submit_chat_form", { messageId: asked.id, answers: [{ item: "D1", choice: "1" }], clientId: "f2" });
    expect([typed.status, typed.body.code]).toEqual([400, "invalidArguments"]);
    expect(typed.body.message).toContain("answers[0].choice: invalid type");
    const incomplete = await rpc("submit_chat_form", { messageId: asked.id, answers: answers.slice(1), clientId: "f3" });
    expect([incomplete.status, incomplete.body.code]).toEqual([422, "invalidInput"]);
    closeChatActions(storage.db, asked.id, storage.now());
    const refused = await rpc("submit_chat_form", { messageId: asked.id, answers, clientId: "f4" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ kind: "rejected", code: "rejected" });
  });

  test("setting the App language announces each language set", async () => {
    const server = await start();
    const stream = server.services.events.stream(null);
    for (const language of ["ko", "en", null]) {
      expect((await server.send("POST", "/api/rpc/set_app_language", WEB, { language })).status).toBe(200);
    }
    const events = stream.ready();
    expect(events.map((event) => event.name)).toEqual([READY, "app-language-changed", "app-language-changed", "app-language-changed"]);
    expect(events.slice(1).map((event) => JSON.parse(event.data))).toEqual(["ko", "en", null]);
  });
});
