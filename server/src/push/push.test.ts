import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { MAX_ENVELOPE_BYTES, fromBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import { FIRST_CHANNEL, chatChannelId, chatMessageId, chatThreadId } from "../domain/chat.ts";
import { deviceId } from "../domain/device.ts";
import { DEFAULT_PUSH_SETTINGS } from "../domain/push.ts";
import { taskId } from "../domain/model.ts";
import type { TaskStatus } from "../domain/status.ts";
import { chooseChatAction, postAgentMessage } from "../storage/chat.ts";
import { StorageError } from "../storage/errors.ts";
import { type ChatNotice, markChatRead } from "../storage/chat-channels.ts";
import { createChatThread, updateChatThread } from "../storage/chat-threads.ts";
import { activePushSubscriptions, activePushTargets, nativePushDevice, pushSubscription } from "../storage/push.ts";
import { memoryStorage, newTask, workspace } from "../storage/storage-fixtures.ts";
import { watchedTasks } from "../storage/task-watch.ts";
import { openMemoryDatabase } from "../storage/testing.ts";
import {
  type WatchedTask,
  Watch,
  agentMessageAlert,
  alertPayload,
  awaitingAlert,
  testAlert,
} from "./alerts.ts";
import { PushTestError, deliver, sendTest } from "./deliver.ts";
import { RETRY_DELAYS_MS, TIME_TO_LIVE } from "./push.ts";
import { PushInputError, parseSubscription } from "./subscription.ts";
import { Http, type SendError, isTransient } from "./transport.ts";
import { PushWorker } from "./worker.ts";
import { ACTIVE_WINDOW_MS } from "./presence.ts";
import { Browser, FakeGateway, FakeTransport, registered, subscribed, testGateway, testPush } from "./testing.ts";

function failures(db: Database): (string | null)[] {
  return activePushSubscriptions(db, 100).map((subscription) => subscription.lastFailure?.message ?? null);
}

function endpoints(db: Database): string[] {
  return activePushSubscriptions(db, 100).map((subscription) => subscription.endpoint.url);
}

async function errorOf(action: Promise<unknown>): Promise<Error> {
  try {
    await action;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("isTransient", () => {
  const refused = (status: number): SendError => ({ kind: "refused", response: { status, body: "" } });

  test("an unreachable push service is worth retrying", () => {
    expect(isTransient({ kind: "unreachable", message: "connection reset" })).toBe(true);
  });

  test("a dropped subscription and an unbuildable message are final", () => {
    expect(isTransient({ kind: "gone" })).toBe(false);
    expect(isTransient({ kind: "failed", message: "payload too large" })).toBe(false);
  });

  test("a refusal is transient for 429 and every 5xx", () => {
    for (const status of [429, 500, 502, 503, 599]) expect(isTransient(refused(status))).toBe(true);
  });

  test("any other refusal is final", () => {
    for (const status of [400, 401, 403, 404, 408, 410, 413, 428, 430, 499]) {
      expect(isTransient(refused(status))).toBe(false);
    }
  });
});

describe("push delivery", () => {
  test("transient failures are retried and the latest failure is kept", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    await subscribed(db, "Phone", "https://push.example/phone");

    // A busy push service, then an unreachable one, then the message gets through.
    transport.statuses.push(503, 0);
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(transport.requests.length).toBe(3);
    expect(failures(db)).toEqual([null]);

    // A refusal that would not change is not tried again, and is kept.
    transport.statuses.push(400);
    expect(await deliver(db, push, [testAlert()])).toBe(0);
    expect(transport.requests.length).toBe(4);
    expect(failures(db)).toEqual(["the push service refused the notification (400): nope"]);

    // An unreachable push service gets every retry, and the device's other alerts wait.
    transport.statuses.push(...new Array<number>(RETRY_DELAYS_MS.length + 1).fill(0));
    expect(await deliver(db, push, [testAlert(), testAlert()])).toBe(0);
    expect(transport.requests.length).toBe(4 + RETRY_DELAYS_MS.length + 1);
    expect(failures(db)).toEqual(["cannot reach the push service: connection refused"]);

    // The next message that gets through clears it.
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(failures(db)).toEqual([null]);
  });

  test("a stalled push service holds up neither other devices nor the next change", async () => {
    const deadline = 200;
    const transport = new FakeTransport();
    transport.stalled.add("https://push.example/stalled");
    const push = await testPush(transport, deadline);
    const db = openMemoryDatabase();
    // The stalled device comes first, as serial delivery would reach it first.
    await subscribed(db, "Stalled", "https://push.example/stalled");
    await subscribed(db, "Phone", "https://push.example/phone");

    const start = performance.now();
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    const took = performance.now() - start;
    expect(took).toBeGreaterThanOrEqual(deadline - 1);
    expect(took).toBeLessThan(deadline + 1000);
    // Both devices are tried side by side, so the order their requests start in is not fixed.
    expect(transport.requests.map((request) => request.endpoint).sort()).toEqual([
      "https://push.example/phone",
      "https://push.example/stalled",
    ]);
    expect(failures(db)).toEqual(["cannot reach the push service: no answer within 0.2 seconds", null]);

    // The next change reaches the phone again; the stalled device holds it up no longer
    // than the deadline.
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(transport.requests.filter((request) => request.endpoint === "https://push.example/phone").length).toBe(2);
  });

  test("nothing is posted to an endpoint off the public internet", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    // Subscriptions stored before endpoints were checked.
    await subscribed(db, "Metadata", "https://169.254.169.254/latest");
    await subscribed(db, "Loopback", "https://[::1]:8443/push");

    expect(await deliver(db, push, [testAlert()])).toBe(0);
    expect(transport.requests).toEqual([]);
    const refused = "push endpoint must be on a public address";
    expect(failures(db)).toEqual([refused, refused]);
  });

  test("http resolves push services to public addresses only", async () => {
    const http = new Http();
    expect(await errorOf(http.admit("localhost"))).toHaveProperty(
      "message",
      "push endpoint host localhost has no public address",
    );
    // A service listening on loopback never sees a connection.
    let connections = 0;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { open: () => void (connections += 1), data: () => {} },
    });
    try {
      const posted = http.post(
        {
          endpoint: `https://localhost:${listener.port}/push`,
          authorization: "",
          urgency: "normal",
          ttl: 0,
          body: new Uint8Array(),
        },
        new AbortController().signal,
      );
      expect(await errorOf(posted)).toBeInstanceOf(Error);
      expect(connections).toBe(0);
    } finally {
      listener.stop(true);
    }
  });

  test("alerts reach the subscriptions that want them and gone ones are dropped", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const phone = await subscribed(db, "Phone", "https://push.example/phone");
    await subscribed(db, "Laptop", "https://push.example/laptop", { ...DEFAULT_PUSH_SETTINGS, completion: false });
    const watch = new Watch();
    watch.tasks([{ id: taskId(4), status: "in_progress", resolution: null, title: "Task" }]);
    const alerts = watch.tasks([{ id: taskId(4), status: "in_review", resolution: null, title: "Task" }]);

    expect(await deliver(db, push, alerts)).toBe(1);
    const request = transport.requests.shift()!;
    expect(request.endpoint).toBe("https://push.example/phone");
    expect(request.urgency).toBe("normal");
    expect(request.ttl).toBe(86_400);
    expect(request.authorization.startsWith("vapid t=")).toBe(true);
    expect(await phone.decryptJson(request.body)).toEqual({
      title: "Task awaiting completion",
      body: "#4 Task",
      tag: "task-4-completion",
      taskId: 4,
    });

    // The laptop's push service forgot it: it is dropped, and the phone keeps going.
    transport.statusesFor.set("https://push.example/laptop", [410]);
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(endpoints(db)).toEqual(["https://push.example/phone"]);
  });

  test("each chat and task setting decides which alerts a device gets", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const none = { important: false, messages: false, started: false, completion: false, finished: false };
    const devices = {
      defaults: await subscribed(db, "Defaults", "https://push.example/defaults"),
      important: await subscribed(db, "Important", "https://push.example/important", { ...none, important: true }),
      messages: await subscribed(db, "Messages", "https://push.example/messages", { ...none, messages: true }),
      started: await subscribed(db, "Started", "https://push.example/started", { ...none, started: true }),
      completion: await subscribed(db, "Completion", "https://push.example/completion", { ...none, completion: true }),
      finished: await subscribed(db, "Finished", "https://push.example/finished", { ...none, finished: true }),
      none: await subscribed(db, "None", "https://push.example/none", none),
    };
    const notice = {
      channelId: chatChannelId(1),
      channel: "work",
      threadId: chatThreadId(3),
      thread: "Deploy",
      taskId: null,
      awaiting: false,
    };
    const watch = new Watch();
    watch.tasks([
      { id: taskId(1), status: "planned", resolution: null, title: "A" },
      { id: taskId(2), status: "in_progress", resolution: null, title: "B" },
      { id: taskId(3), status: "in_review", resolution: null, title: "C" },
    ]);
    const alerts = [
      ...watch.tasks([
        { id: taskId(1), status: "in_progress", resolution: null, title: "A" },
        { id: taskId(2), status: "in_review", resolution: null, title: "B" },
        { id: taskId(3), status: "done", resolution: "completed", title: "C" },
      ]),
      agentMessageAlert("Helper", notice, 10, "Pick a region", true),
      agentMessageAlert("Helper", notice, 11, "Deployed", false),
      awaitingAlert("Helper", { ...notice, awaiting: true }, { id: 12, body: "Send the code" }),
    ];

    await deliver(db, push, alerts);
    const got: Record<string, string[]> = {};
    for (const request of transport.requests) {
      const name = request.endpoint.slice("https://push.example/".length) as keyof typeof devices;
      const { tag } = (await devices[name].decryptJson(request.body)) as { tag: string };
      (got[name] ??= []).push(tag);
    }
    expect(got).toEqual({
      defaults: ["task-2-completion", "chat-10", "chat-11", "chat-12"],
      important: ["chat-10", "chat-12"],
      messages: ["chat-10", "chat-11"],
      started: ["task-1-status"],
      completion: ["task-2-completion"],
      finished: ["task-3-completion"],
    });
  });
});

describe("push test notifications", () => {
  test("a test notification reaches the device and clears its last failure", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const phone = await subscribed(db, "Phone", "https://push.example/phone");
    const device = deviceId(1);

    transport.statuses.push(400);
    const refused = await errorOf(sendTest(db, push, device));
    expect(refused).toBeInstanceOf(PushTestError);
    expect((refused as PushTestError).kind).toBe("external");
    expect(refused.message).toBe(
      "the push service refused the notification (400): nope; send a test notification again later, or disable and enable notifications on this device to subscribe it anew",
    );
    expect(pushSubscription(db, device)?.lastFailure?.message).toBe(
      "the push service refused the notification (400): nope",
    );

    await sendTest(db, push, device);
    expect(pushSubscription(db, device)?.lastFailure).toBeNull();
    const request = transport.requests.at(-1)!;
    expect(request.urgency).toBe("high");
    expect(await phone.decryptJson(request.body)).toEqual({
      title: "Toodo notifications are on",
      body: "This device will get notifications even while Toodo is closed.",
      tag: "test",
      taskId: null,
    });
  });

  test("a gone subscription is dropped and a device without one is told so", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    await subscribed(db, "Phone", "https://push.example/phone");

    transport.statuses.push(410);
    const gone = await errorOf(sendTest(db, push, deviceId(1)));
    expect((gone as PushTestError).kind).toBe("not_found");
    expect(pushSubscription(db, deviceId(1))).toBeNull();
    const missing = await errorOf(sendTest(db, push, deviceId(1)));
    expect(missing).toBeInstanceOf(StorageError);
    expect((missing as StorageError).failure).toEqual({ kind: "push_subscription_not_found", device: 1 });
  });
});

describe("push subscriptions from browsers", () => {
  test("a browser's subscription is checked before it is stored", async () => {
    const browser = await Browser.create();
    const parsed = await parseSubscription(browser.json("https://push.example/phone"));
    expect(parsed.endpoint.url).toBe("https://push.example/phone");
    expect(parsed.keys.p256dh).toEqual(browser.publicKey);

    const input = browser.json("https://push.example/phone");
    const messageOf = async (changed: typeof input) => (await errorOf(parseSubscription(changed))).message;
    expect(await messageOf({ ...input, endpoint: "http://push.example/phone" })).toBe(
      "push endpoint must be an https URL",
    );
    expect(await messageOf({ ...input, keys: { ...input.keys, auth: "not base64!" } })).toBe(
      "push subscription key auth is not base64url",
    );
    const offCurve = new Uint8Array(65).fill(1);
    offCurve[0] = 4;
    expect(await messageOf({ ...input, keys: { ...input.keys, p256dh: Buffer.from(offCurve).toString("base64url") } })).toBe(
      "push subscription key p256dh is not a point on P-256",
    );
    expect(await errorOf(parseSubscription({ ...input, endpoint: "ftp://x" }))).toBeInstanceOf(PushInputError);
  });

  test("only endpoints the server may post to are admitted", async () => {
    const push = await testPush(new FakeTransport());
    const admit = async (url: string) => push.admit((await parseSubscription((await Browser.create()).json(url))).endpoint);
    expect(await admit("https://fcm.googleapis.com/fcm/send/abc")).toBeNull();
    expect(await admit("https://private.example/push")).toBe("push endpoint host private.example has no public address");
    expect(await admit("https://user:pw@push.example/push")).toBe(
      "push endpoint must not carry credentials or a fragment",
    );
    expect(await admit("https://push.example/push#x")).toBe("push endpoint must not carry credentials or a fragment");
    expect(await admit("https://10.0.0.1/push")).toBe("push endpoint must be on a public address");
  });
});

describe("push worker", () => {
  test("changes from agents notify, changes from the app only move the baseline", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const phone = await subscribed(db, "Phone", "https://push.example/phone");
    let tasks: WatchedTask[] = [{ id: taskId(1), status: "in_progress", resolution: null, title: "Ship" }];
    const set = (status: TaskStatus) => {
      tasks = [{ id: taskId(1), status, resolution: null, title: "Ship" }];
    };
    const worker = new PushWorker(db, push, () => tasks);

    set("in_review");
    worker.tasksSeen();
    await worker.idle();
    expect(transport.requests).toEqual([]);

    set("in_progress");
    worker.tasksSeen();
    set("in_review");
    worker.tasksChanged();
    worker.alert(
      agentMessageAlert("Helper", { channelId: chatChannelId(1), channel: "work", threadId: null, thread: null, taskId: null, awaiting: false }, 9, "Done", false),
    );
    await worker.idle();
    expect(transport.requests.length).toBe(2);
    const tags = [];
    for (const request of transport.requests) {
      tags.push(((await phone.decryptJson(request.body)) as { tag: string }).tag);
    }
    expect(tags).toEqual(["task-1-completion", "chat-9"]);
  });

  test("a batch without a task change leaves a change still being announced to notify", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const phone = await subscribed(db, "Phone", "https://push.example/phone");
    let tasks: WatchedTask[] = [{ id: taskId(1), status: "in_progress", resolution: null, title: "Ship" }];
    const worker = new PushWorker(db, push, () => tasks);

    tasks = [{ id: taskId(1), status: "in_review", resolution: null, title: "Ship" }];
    worker.alert(
      agentMessageAlert("Helper", { channelId: chatChannelId(1), channel: "work", threadId: null, thread: null, taskId: null, awaiting: false }, 9, "Done", false),
    );
    await worker.idle();
    worker.tasksChanged();
    await worker.idle();
    const tags = [];
    for (const request of transport.requests) {
      tags.push(((await phone.decryptJson(request.body)) as { tag: string }).tag);
    }
    expect(tags).toEqual(["chat-9", "task-1-completion"]);
  });

  test("stored status changes notify through the watched tasks", async () => {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const storage = memoryStorage();
    const all = { important: true, messages: true, started: true, completion: true, finished: true };
    const phone = await subscribed(storage.db, "Phone", "https://push.example/phone", all);
    const ws = workspace(storage);
    const [started, dropped] = ["Started", "Dropped"].map((title) => storage.createTask(newTask(ws, title)).id);
    const worker = new PushWorker(storage.db, push, () => watchedTasks(storage.db));

    storage.setTaskStatus(started, "in_progress");
    storage.concludeTask(dropped, "Not needed", null);
    worker.tasksChanged();
    await worker.idle();
    const sent = [];
    for (const request of transport.requests) {
      sent.push((await phone.decryptJson(request.body)) as { tag: string; title: string });
    }
    expect(sent.map(({ tag, title }) => [tag, title])).toEqual([
      [`task-${started}-status`, "Task started"],
      [`task-${dropped}-completion`, "Task concluded without merging"],
    ]);
  });
});

describe("push worker while the owner uses a device", () => {
  const general = {
    channelId: chatChannelId(1),
    channel: "general",
    threadId: null,
    thread: null,
    taskId: null,
    awaiting: false,
  };
  const PC = deviceId(1);

  /** A PC and a phone subscribed with every notification on, a worker on a clock the test
   * moves, and the tags each device received so far. */
  async function setup() {
    const transport = new FakeTransport();
    const push = await testPush(transport);
    const db = openMemoryDatabase();
    const all = { important: true, messages: true, started: true, completion: true, finished: true };
    const browsers = {
      pc: await subscribed(db, "PC", "https://push.example/pc", all),
      phone: await subscribed(db, "Phone", "https://push.example/phone", all),
    };
    let tasks: WatchedTask[] = [{ id: taskId(1), status: "in_progress", resolution: null, title: "Ship" }];
    const clock = { now: 1_000_000 };
    const worker = new PushWorker(db, push, () => tasks, { now: () => clock.now });
    const received = async () => {
      await worker.idle();
      const got: { pc: string[]; phone: string[] } = { pc: [], phone: [] };
      for (const request of transport.requests) {
        const name = request.endpoint.slice("https://push.example/".length) as keyof typeof browsers;
        got[name].push(((await browsers[name].decryptJson(request.body)) as { tag: string }).tag);
      }
      return got;
    };
    const finishTask = () => {
      tasks = [{ id: taskId(1), status: "in_review", resolution: null, title: "Ship" }];
      worker.tasksChanged();
    };
    return { db, worker, clock, received, finishTask };
  }

  test("with no device active every device gets every notification", async () => {
    const { worker, received } = await setup();
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    expect(await received()).toEqual({ pc: ["chat-9"], phone: ["chat-9"] });
  });

  test("a chat notification waits on the other devices until the active one goes idle", async () => {
    const { worker, received, finishTask } = await setup();
    worker.activity("pc-tab", PC, true);
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    // A task's notification has nothing to read, so it never waits.
    finishTask();
    expect(await received()).toEqual({ pc: ["chat-9", "task-1-completion"], phone: ["task-1-completion"] });

    worker.activity("pc-tab", PC, false);
    expect(await received()).toEqual({ pc: ["chat-9", "task-1-completion"], phone: ["task-1-completion", "chat-9"] });
  });

  test("a held notification waits as long as the other device stays active", async () => {
    const { worker, clock, received } = await setup();
    worker.activity("pc-tab", PC, true);
    worker.alert(agentMessageAlert("Helper", general, 9, "Pick a region", true));
    expect(await received()).toEqual({ pc: ["chat-9"], phone: [] });

    for (let step = 0; step < 10; step++) {
      clock.now += 30_000;
      worker.activity("pc-tab", PC, true);
      worker.release();
    }
    expect(await received()).toEqual({ pc: ["chat-9"], phone: [] });
    worker.activity("pc-tab", PC, false);
    expect(await received()).toEqual({ pc: ["chat-9"], phone: ["chat-9"] });
  });

  test("a held notification goes out once the active client stops reporting", async () => {
    const { worker, clock, received } = await setup();
    worker.activity("pc-tab", PC, true);
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    clock.now += 75_000;
    worker.release();
    expect(await received()).toEqual({ pc: ["chat-9"], phone: ["chat-9"] });
  });

  test("a held notification of a message people read meanwhile is dropped", async () => {
    const { db, worker, received } = await setup();
    worker.activity("pc-tab", PC, true);
    worker.alert(agentMessageAlert("Helper", general, 9, "Read on the PC", false));
    worker.alert(agentMessageAlert("Helper", general, 10, "Not read yet", false));
    await worker.idle();
    markChatRead(db, { kind: "channel", id: chatChannelId(1) }, chatMessageId(9));
    worker.activity("pc-tab", PC, false);
    expect(await received()).toEqual({ pc: ["chat-9", "chat-10"], phone: ["chat-10"] });
  });

  test("a device showing the chat gets no notification of it, while the other device still waits for it", async () => {
    const { worker, received, finishTask } = await setup();
    worker.activity("pc-tab", PC, true, { channelId: general.channelId, threadId: null });
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    finishTask();
    expect(await received()).toEqual({ pc: ["task-1-completion"], phone: ["task-1-completion"] });

    worker.activity("pc-tab", PC, false);
    expect(await received()).toEqual({ pc: ["task-1-completion"], phone: ["task-1-completion", "chat-9"] });
  });

  test("a device showing another channel or thread gets the notification", async () => {
    const { worker, received } = await setup();
    worker.activity("pc-tab", PC, true, { channelId: general.channelId, threadId: chatThreadId(3) });
    worker.alert(agentMessageAlert("Helper", general, 9, "In the channel", false));
    worker.alert(agentMessageAlert("Helper", { ...general, channelId: chatChannelId(2), threadId: chatThreadId(3), thread: "Deploy" }, 10, "Elsewhere", false));
    expect(await received()).toEqual({ pc: ["chat-9", "chat-10"], phone: [] });
  });

  test("a device that showed the chat gets the notification once its client goes quiet or idle", async () => {
    const { worker, clock, received } = await setup();
    const shown = { channelId: general.channelId, threadId: null };
    worker.activity("pc-tab", PC, true, shown);
    clock.now += ACTIVE_WINDOW_MS;
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    expect(await received()).toEqual({ pc: ["chat-9"], phone: ["chat-9"] });

    worker.activity("pc-tab", PC, false, shown);
    worker.alert(agentMessageAlert("Helper", general, 10, "Again", false));
    expect(await received()).toEqual({ pc: ["chat-9", "chat-10"], phone: ["chat-9", "chat-10"] });
  });

  test("a browser without a device holds notifications for every device, and closing sends them", async () => {
    const { worker, received } = await setup();
    worker.activity("shared-tab", null, true);
    worker.alert(agentMessageAlert("Helper", general, 9, "Done", false));
    expect(await received()).toEqual({ pc: [], phone: [] });

    await worker.close();
    expect(await received()).toEqual({ pc: ["chat-9"], phone: ["chat-9"] });
  });
});

describe("native push delivery", () => {
  const HANDLE = "phone".padEnd(22, "0");

  async function nativeSetup(settings = DEFAULT_PUSH_SETTINGS) {
    const fake = new FakeGateway();
    const transport = new FakeTransport();
    const gateway = await testGateway(fake);
    const push = await testPush(transport, undefined, gateway);
    const db = openMemoryDatabase();
    const app = registered(db, "Phone", HANDLE, settings);
    return { fake, transport, gateway, push, db, app };
  }

  const NOTICE: ChatNotice = {
    channel: "general",
    thread: null,
    channelId: chatChannelId(1),
    threadId: null,
    taskId: null,
    awaiting: false,
  };
  const calm = { ...testAlert(), kind: "completion" as const, urgent: false, tag: "task-1-completion" };

  const nativeFailures = (db: Database) =>
    activePushTargets(db, 100).map((target) => target.lastFailure?.message ?? null);

  test("alerts reach the app sealed to its key, beside Web Push subscriptions", async () => {
    const { fake, transport, gateway, push, db, app } = await nativeSetup();
    await subscribed(db, "Laptop", "https://push.example/laptop");
    const urgent = agentMessageAlert("Agent", NOTICE, 7, "Please choose", true);
    expect(await deliver(db, push, [calm, urgent])).toBe(4);
    expect(transport.requests.length).toBe(2);
    const [task, message] = fake.messages;
    expect(task).toMatchObject({
      handle: HANDLE,
      urgency: "normal",
      ttl: TIME_TO_LIVE,
      collapse: await gateway.key.collapse("task-1-completion"),
    });
    expect(message!.urgency).toBe("high");
    expect(task!.id).not.toBe(message!.id);
    expect(task!.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await app.open(task!)).toMatchObject({ tag: "task-1-completion", taskId: null });
    expect(await app.open(message!)).toMatchObject({ tag: urgent.tag, body: "Please choose", chat: true });
    // The gateway sees neither the alert nor its tag.
    expect(JSON.stringify(fake.messages)).not.toContain("Please choose");
    expect(JSON.stringify(fake.messages)).not.toContain("completion");
  });

  test("settings choose, transient failures are retried, refusals are kept, and gone devices are dropped", async () => {
    const { fake, push, db } = await nativeSetup({ ...DEFAULT_PUSH_SETTINGS, messages: false, important: false });
    expect(await deliver(db, push, [agentMessageAlert("Agent", NOTICE, 7, "hi", false)])).toBe(0);
    expect(fake.messages).toEqual([]);

    fake.statuses.push(503, 0, 429);
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(fake.messages.length).toBe(4);
    expect(nativeFailures(db)).toEqual([null]);

    fake.statuses.push(400);
    expect(await deliver(db, push, [testAlert()])).toBe(0);
    expect(fake.messages.length).toBe(5);
    expect(nativeFailures(db)).toEqual(['the push service refused the notification (400): {"error":"provider"}']);
    fake.statuses.push(...new Array<number>(RETRY_DELAYS_MS.length + 1).fill(502));
    expect(await deliver(db, push, [testAlert()])).toBe(0);
    expect(nativeFailures(db)).toEqual(['the push service refused the notification (502): {"error":"provider"}']);
    expect(await deliver(db, push, [testAlert()])).toBe(1);
    expect(nativeFailures(db)).toEqual([null]);

    fake.statuses.push(410);
    expect(await deliver(db, push, [testAlert(), testAlert()])).toBe(0);
    expect(activePushTargets(db, 100)).toEqual([]);
    fake.statuses.push(404);
    registered(db, "Tablet", "tablet".padEnd(22, "0"));
    expect(await deliver(db, push, [testAlert()])).toBe(0);
    expect(activePushTargets(db, 100)).toEqual([]);
  });

  test("the worker holds chat alerts for the app while another device is in use", async () => {
    const { fake, push, db } = await nativeSetup();
    let now = 0;
    const worker = new PushWorker(db, push, () => [], { now: () => now });
    worker.activity("laptop-tab", deviceId(99), true);
    worker.alert(agentMessageAlert("Agent", NOTICE, 7, "hi", false));
    await worker.idle();
    expect(fake.messages).toEqual([]);
    now = ACTIVE_WINDOW_MS;
    worker.release();
    await worker.idle();
    expect(fake.messages.length).toBe(1);
    await worker.close();
  });

  test("the test notification reaches the app, and nothing is sent while native push is off", async () => {
    const { fake, push, db } = await nativeSetup();
    const device = activePushTargets(db, 100)[0]!.device;
    await sendTest(db, push, device);
    expect(fake.messages.length).toBe(1);
    fake.statuses.push(410);
    const gone = await errorOf(sendTest(db, push, device));
    expect(gone).toBeInstanceOf(PushTestError);
    expect((gone as PushTestError).kind).toBe("not_found");
    expect(nativePushDevice(db, device)).toBeNull();

    const off = await testPush(new FakeTransport());
    registered(db, "Tablet", "tablet".padEnd(22, "0"));
    expect(await deliver(db, off, [testAlert()])).toBe(0);
    expect(nativeFailures(db)).toEqual([null]);
    const tablet = activePushTargets(db, 100)[0]!.device;
    expect(await errorOf(sendTest(db, off, tablet))).toBeInstanceOf(StorageError);
  });
});

describe("notifications of decisions that are over", () => {
  const PHONE = "phone".padEnd(22, "0");
  const OLD_PHONE = "old".padEnd(22, "0");
  const IPHONE = "iphone".padEnd(22, "0");
  const NOTICE: ChatNotice = {
    channel: "general",
    thread: null,
    channelId: chatChannelId(1),
    threadId: null,
    taskId: null,
    awaiting: false,
  };

  /** A phone whose app clears, one whose app does not, and a laptop's browser, with a worker over them. */
  async function setup(settings = DEFAULT_PUSH_SETTINGS) {
    const fake = new FakeGateway();
    const transport = new FakeTransport();
    const gateway = await testGateway(fake);
    const push = await testPush(transport, undefined, gateway);
    const storage = memoryStorage();
    const { db } = storage;
    const phone = registered(db, "Phone", PHONE, settings, "fcm", true);
    const oldPhone = registered(db, "Old phone", OLD_PHONE, settings, "fcm");
    await subscribed(db, "Laptop", "https://push.example/laptop", settings);
    const worker = new PushWorker(db, push, () => [], { now: () => 0 });
    /** Posts a message that offers a choice and raises its notification. */
    const ask = () => {
      const post = { place: null, body: "Ship?", handles: [], changeable: false, form: null, attachments: [] };
      const { id } = postAgentMessage(db, { ...post, actions: [{ key: "yes", label: "Yes", style: "primary" }] }, 100);
      worker.alert(agentMessageAlert("Agent", NOTICE, id, "Ship?", true));
      return id;
    };
    const answer = (id: ReturnType<typeof ask>) => {
      chooseChatAction(db, { message: id, key: "yes", clientId: `c${id}` }, 100);
      worker.decisionsChanged();
    };
    /** What each phone was sent so far: the tags, those of clear signals after `clear `. */
    const sent = async () => {
      await worker.idle();
      const got: { phone: string[]; oldPhone: string[] } = { phone: [], oldPhone: [] };
      for (const message of fake.messages) {
        const name = message.handle === PHONE ? "phone" : "oldPhone";
        const opened = (await { phone, oldPhone }[name].open(message)) as { tag: string; clear?: true };
        got[name].push(opened.clear ? `clear ${opened.tag}` : opened.tag);
      }
      return got;
    };
    return { fake, transport, gateway, storage, phone, worker, ask, answer, sent };
  }

  test("only an app that clears gets the signal, sealed, calm, and in place of the notification", async () => {
    const { fake, transport, gateway, phone, worker, ask, answer, sent } = await setup();
    const [answered, open] = [ask(), ask()];
    const both = [`chat-${answered}`, `chat-${open}`];
    expect(await sent()).toEqual({ phone: both, oldPhone: both });
    expect(transport.requests.length).toBe(2);

    answer(answered);
    expect(await sent()).toEqual({ phone: [...both, `clear chat-${answered}`], oldPhone: both });
    expect(transport.requests.length).toBe(2);
    const signal = fake.messages.at(-1)!;
    expect(await phone.open(signal)).toEqual({ clear: true, tag: `chat-${answered}` });
    expect(signal).toMatchObject({
      handle: PHONE,
      urgency: "normal",
      ttl: TIME_TO_LIVE,
      collapse: await gateway.key.collapse(`chat-${answered}`),
    });

    // It goes out once.
    worker.decisionsChanged();
    expect((await sent()).phone.length).toBe(3);
  });

  test("the signal goes out whatever the settings and while another device is in use", async () => {
    const none = { important: false, messages: false, started: false, completion: false, finished: false };
    const { worker, ask, answer, sent } = await setup(none);
    worker.activity("laptop-tab", deviceId(3), true);
    const id = ask();
    await worker.idle();
    answer(id);
    expect(await sent()).toEqual({ phone: [`clear chat-${id}`], oldPhone: [] });
  });

  test("a held notification of a decision answered meanwhile is never sent, though nobody read the chat", async () => {
    const { worker, ask, answer, sent } = await setup();
    worker.activity("laptop-tab", deviceId(3), true);
    const [answered, open] = [ask(), ask()];
    expect(await sent()).toEqual({ phone: [], oldPhone: [] });

    answer(answered);
    worker.activity("laptop-tab", deviceId(3), false);
    expect(await sent()).toEqual({ phone: [`clear chat-${answered}`, `chat-${open}`], oldPhone: [`chat-${open}`] });
  });

  test("a notification still queued when its decision ends is not sent", async () => {
    const { worker, ask, answer, sent } = await setup();
    // The first one is being delivered, so the next waits for it.
    const [first, second] = [ask(), ask()];
    answer(second);
    expect(await sent()).toEqual({
      phone: [`chat-${first}`, `clear chat-${second}`],
      oldPhone: [`chat-${first}`],
    });
    await worker.close();
  });

  test("the iOS app gets no signal, but its next notification names the decision that is over", async () => {
    const { fake, storage, phone, worker, ask, answer } = await setup();
    const iphone = registered(storage.db, "iPhone", IPHONE);
    const to = (handle: string) => fake.messages.filter((message) => message.handle === handle);
    const [answered, open] = [ask(), ask()];
    await worker.idle();
    expect(to(IPHONE).length).toBe(2);
    for (const message of to(IPHONE)) expect(await iphone.open(message)).not.toHaveProperty("settled");

    answer(answered);
    await worker.idle();
    expect(to(IPHONE).length).toBe(2);

    const next = ask();
    await worker.idle();
    expect(to(IPHONE).length).toBe(3);
    const opened = (await iphone.open(to(IPHONE).at(-1)!)) as { tag: string; settled: string[] };
    expect(opened.tag).toBe(`chat-${next}`);
    expect(opened.settled).toEqual([`chat-${answered}`]);
    expect(opened.settled).not.toContain(`chat-${open}`);
    const android = await phone.open(to(PHONE).at(-1)!);
    expect(android).toMatchObject({ tag: `chat-${next}` });
    expect(android).not.toHaveProperty("settled");
  });

  test("a notification to the iOS app too long with the settled tags goes out without them", async () => {
    const { fake, storage, worker, ask, answer } = await setup();
    answer(ask());
    await worker.idle();
    const iphone = registered(storage.db, "iPhone", IPHONE);
    // Fills the envelope to its last byte: it adds an ephemeral key of 32 bytes and a tag of 16.
    const bare = JSON.stringify(alertPayload({ ...testAlert(), body: "" }));
    const alert = { ...testAlert(), body: "x".repeat(MAX_ENVELOPE_BYTES - 48 - bare.length) };
    worker.alert(alert);
    await worker.idle();
    const messages = fake.messages.filter((message) => message.handle === IPHONE);
    expect(messages.length).toBe(1);
    expect(fromBase64Url(messages[0]!.envelope)!.byteLength).toBe(MAX_ENVELOPE_BYTES);
    expect(await iphone.open(messages[0]!)).toEqual(alertPayload(alert));
  });

  test("a thread that waits again is notified again and not cleared by the earlier answer", async () => {
    const { storage, worker, ask, sent } = await setup();
    const { id } = createChatThread(storage.db, { channel: FIRST_CHANNEL, title: "Deploy", task: null }, 100);
    const tag = `thread-${id}-awaiting`;
    const wait = () => {
      updateChatThread(storage.db, id, { awaiting: true }, 100);
      worker.alert(awaitingAlert("Agent", { ...NOTICE, thread: "Deploy", threadId: id }, null));
    };
    const answered = () => {
      updateChatThread(storage.db, id, { awaiting: false }, 100);
      worker.decisionsChanged();
    };
    wait();
    expect((await sent()).phone).toEqual([tag]);

    // Another delivery is under way, so the clear is still queued when the thread waits again.
    const other = ask();
    answered();
    wait();
    expect((await sent()).phone).toEqual([tag, `chat-${other}`, tag]);

    answered();
    expect((await sent()).phone).toEqual([tag, `chat-${other}`, tag, `clear ${tag}`]);
  });
});
