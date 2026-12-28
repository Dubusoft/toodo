import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MACHINE_JOB_KEPT_UPDATES } from "@/lib/machines";
import { type HubMessage, isSharedPath, type PageMessage, StreamHub } from "@/web/stream-hub";

const EVENTS = "/api/events";
const STATUS = "/api/supervisor/status";
const JOBS = "/api/machines/jobs";

/** A request the hub made, which the test answers. */
type Request = {
  path: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  answer: (response: Response) => void;
  fail: (error: Error) => void;
};

let requests: Request[];
let hub: StreamHub;

beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  hub = new StreamHub();
  vi.stubGlobal("fetch", (path: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
    return new Promise<Response>((answer, fail) => requests.push({ path, ...init, answer, fail }));
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets what was sent reach the followers. */
const settle = () => vi.advanceTimersByTimeAsync(0);

const event = (name: string, id: string, data = "") => `id: ${id}\nevent: ${name}\ndata: ${data}\n\n`;

/** Accepts request `index` with an open stream. */
async function accept(index: number) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) });
  requests[index]!.answer(new Response(body, { headers: { "content-type": "text/event-stream" } }));
  await settle();
  return {
    send: async (text: string) => {
      stream.enqueue(new TextEncoder().encode(text));
      await settle();
    },
    end: async () => {
      stream.close();
      await settle();
    },
  };
}

/** A page that follows `path`; it answers comments unless it is `silent`. */
function join(path: string, options: { lastEventId?: string; token?: string; silent?: boolean } = {}) {
  const { lastEventId, token = "a", silent = false } = options;
  const messages: HubMessage[] = [];
  const port: Pick<MessagePort, "postMessage" | "onmessage" | "close"> = {
    onmessage: null,
    close: () => {},
    postMessage: (message: HubMessage) => {
      messages.push(message);
      if (!silent && message.type === "text" && message.text === ":\n\n") say("alive");
    },
  };
  const say = (data: PageMessage) =>
    port.onmessage?.call(port as MessagePort, new MessageEvent("message", { data }));
  hub.follow({
    path,
    headers: {
      authorization: `Bearer ${token}`,
      ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
    },
    port,
  });
  return {
    messages,
    leave: () => say("leave"),
    types: () => messages.map(({ type }) => type),
    text: () => messages.map((message) => (message.type === "text" ? message.text : "")).join(""),
  };
}

describe("StreamHub", () => {
  it("shares only the long-lived streams", () => {
    expect([EVENTS, STATUS, `${STATUS}?watch=0`, JOBS].every(isSharedPath)).toBe(true);
    expect(["/api", "/api/machines", `${JOBS}/1`, "/api/rpc/list_tasks"].some(isSharedPath)).toBe(false);
  });

  it("opens one upstream per path and sign-in, and passes whole blocks to every follower", async () => {
    const first = join(EVENTS);
    const second = join(EVENTS);
    join(EVENTS, { token: "b" });
    join(JOBS);
    expect(requests.map(({ path, headers }) => [path, headers.authorization])).toEqual([
      [EVENTS, "Bearer a"],
      [EVENTS, "Bearer b"],
      [JOBS, "Bearer a"],
    ]);
    const upstream = await accept(0);
    expect(first.messages[0]).toEqual({ type: "open", status: 200, headers: [["content-type", "text/event-stream"]] });
    const block = event("tasks-changed", "e-1", "{}");
    await upstream.send(`:\n\n${block.slice(0, 20)}`);
    expect(first.text()).toBe(":\n\n");
    await upstream.send(block.slice(20));
    expect(first.text()).toBe(`:\n\n${block}`);
    expect(second.messages).toEqual(first.messages);
  });

  it("keeps the upstream while a follower is left and aborts it when the last one leaves", async () => {
    const first = join(EVENTS);
    const second = join(EVENTS);
    const upstream = await accept(0);
    first.leave();
    await upstream.send(event("tasks-changed", "e-1"));
    expect(first.text()).toBe(":\n\n");
    expect(second.text()).toContain("tasks-changed");
    expect(requests[0]!.signal.aborted).toBe(false);
    second.leave();
    expect(requests[0]!.signal.aborted).toBe(true);
    join(EVENTS);
    expect(requests).toHaveLength(2);
  });

  it("starts a late follower of the events at the id the stream has reached", async () => {
    join(EVENTS, { lastEventId: "e-1" });
    const upstream = await accept(0);
    await upstream.send(event("tasks-changed", "e-2"));
    expect(join(EVENTS).text()).toBe(`:\n\n${event("ready", "e-2")}`);
    expect(join(EVENTS, { lastEventId: "e-2" }).text()).toBe(":\n\n");
    expect(join(EVENTS, { lastEventId: "e-1" }).text()).toBe(`:\n\n${event("resync", "e-2")}`);
  });

  it("resyncs a follower that resumes on a stream opened without an id", async () => {
    const opener = join(EVENTS);
    const resuming = join(EVENTS, { lastEventId: "e-1" });
    const upstream = await accept(0);
    await upstream.send(event("ready", "e-4") + event("tasks-changed", "e-5"));
    expect(opener.text()).toBe(`:\n\n${event("ready", "e-4")}${event("tasks-changed", "e-5")}`);
    expect(resuming.text()).toBe(`:\n\n${event("resync", "e-4")}${event("tasks-changed", "e-5")}`);
  });

  it("gives a late follower the latest status and the kept job updates", async () => {
    join(STATUS);
    join(JOBS);
    const status = await accept(0);
    const jobs = await accept(1);
    await status.send(event("status", "s-1", "old") + event("status", "s-2", "new"));
    const updates = Array.from({ length: MACHINE_JOB_KEPT_UPDATES + 1 }, (_, index) => event("job", `j-${index}`));
    await jobs.send(updates.join(""));
    expect(join(STATUS).text()).toBe(`:\n\n${event("status", "s-2", "new")}`);
    expect(join(JOBS).text()).toBe(`:\n\n${updates.slice(1).join("")}`);
  });

  it("watches the status only while a follower wants it, under open streams", async () => {
    const quiet = join(`${STATUS}?watch=0`);
    const before = await accept(0);
    await before.send(event("status", "s-1"));
    const panel = join(STATUS);
    expect(requests.map(({ path, signal }) => [path, signal.aborted])).toEqual([
      [`${STATUS}?watch=0`, true],
      [STATUS, false],
    ]);
    expect(panel.text()).toBe(`:\n\n${event("status", "s-1")}`);

    // What the replaced connection still held is ignored.
    await before.send(event("status", "s-late"));
    const after = await accept(1);
    await after.send(event("status", "s-2"));
    expect(quiet.text()).toBe(`:\n\n${event("status", "s-1")}${event("status", "s-2")}`);
    expect(quiet.types()).toEqual(["open", "text", "text", "text"]);

    panel.leave();
    expect(requests.map(({ path }) => path)).toEqual([`${STATUS}?watch=0`, STATUS, `${STATUS}?watch=0`]);
    expect(requests[1]!.signal.aborted).toBe(true);
  });

  it("passes on a refusal with its body and a network failure, and forgets the upstream", async () => {
    const refused = [join(EVENTS), join(EVENTS)];
    const headers: [string, string][] = [["content-type", "text/plain"]];
    requests[0]!.answer(new Response("Toodo API: no", { status: 401, headers }));
    await settle();
    for (const { messages } of refused) {
      expect(messages).toEqual([{ type: "refused", status: 401, headers, body: "Toodo API: no" }]);
    }
    const failed = join(EVENTS);
    requests[1]!.fail(new TypeError("connection refused"));
    await settle();
    expect(failed.messages).toEqual([{ type: "failed", message: "connection refused" }]);
    join(EVENTS);
    expect(requests).toHaveLength(3);
  });

  it("ends the streams when the upstream ends or sends nothing for 45 s", async () => {
    const first = join(EVENTS);
    await (await accept(0)).end();
    expect(first.types()).toEqual(["open", "text", "end"]);

    const second = join(EVENTS);
    const upstream = await accept(1);
    await vi.advanceTimersByTimeAsync(40_000);
    await upstream.send(":\n\n");
    await vi.advanceTimersByTimeAsync(44_999);
    expect(second.types()).not.toContain("end");
    await vi.advanceTimersByTimeAsync(1);
    expect(second.types().at(-1)).toBe("end");
    expect(requests[1]!.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a follower that answers no comment, also while events keep coming", async () => {
    const live = join(`${STATUS}?watch=0`);
    const silent = join(STATUS, { silent: true });
    const upstream = await accept(1);
    for (let second = 10; second <= 60; second += 10) {
      expect(silent.types()).not.toContain("end");
      await vi.advanceTimersByTimeAsync(10_000);
      await upstream.send(event("status", `s-${second}`));
    }
    expect(silent.types().at(-1)).toBe("end");
    expect(live.types()).not.toContain("end");
    // Nobody is left who wants the status watched.
    expect(requests.at(-1)!.path).toBe(`${STATUS}?watch=0`);
  });
});
