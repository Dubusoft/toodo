/**
 * Delivers server events: listeners get the events of
 * `toodo-server`'s event stream (`GET /api/events`), which one connection reads for all
 * of them. When the stream drops, it reconnects after a growing delay with the id of the
 * last event it got (`Last-Event-ID`), and the server replays what was missed meanwhile.
 * When the server cannot, or this stream fell behind, the server sends a `resync` event and
 * `onReconnect` subscribers are told to refetch everything; so are they after a reconnect
 * without an id, and when the server answers again after it was unreachable (see
 * `connection.ts`), once per recovery: the stream reconnects at once then, and tells when it
 * is open, so the resync a restarted server starts it with tells nothing new.
 * A stream that sends nothing, not even the server's keep-alive, for `IDLE_TIMEOUT_MS` is
 * taken for a dead connection (one a network change left half open) and reconnected too.
 * A stream waiting to reconnect does so at once when the app comes back to the foreground.
 * A token the server rejects is forgotten, so the app asks for it again.
 * A listener that throws or rejects, or an event whose payload is not JSON, is logged and
 * skipped: the stream stays open and the other listeners and events are still delivered.
 * The other streams of the app (the Dori status, machine jobs, lane terminals) read their
 * events with `readServerSentEvents`, open with `openSignedStream` and retry with `followWithRetry`.
 */
import { platform } from "@/platform";
import { onReachable, recoveryCount, serverFetch } from "@/web/connection";
import { credentials, forgetRejected, rejectedByServer, subscribeToken } from "@/web/session";

export type Event<T> = { event: string; id: number; payload: T };
export type EventCallback<T> = (event: Event<T>) => void;
export type UnlistenFn = () => void;

export type ServerSentEvent = { event: string; data: string; id?: string };

/** Tells the client it missed events and has to refetch everything. */
const RESYNC = "resync";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/** The server sends a keep-alive every 15 s; a stream quiet for three of them has stalled. */
const IDLE_TIMEOUT_MS = 45_000;

const handlers = new Map<string, Set<EventCallback<unknown>>>();
const reconnectListeners = new Set<() => void>();
let connection: AbortController | null = null;
let nextId = 0;
/** The id of the last event the server sent, to resume from after a reconnect. */
let lastEventId: string | null = null;
/** The connection whose stream is open and reading. */
let streaming: AbortController | null = null;
/** The server answered again while the stream was down; it tells subscribers once it is open. */
let recovered = false;
/** Subscribers were told as the open stream started, so a resync it starts with tells nothing new. */
let toldAtOpen = false;


/**
 * Splits server-sent events off the front of `buffer`: complete events and the incomplete
 * rest. Comments (keep-alives) and events without a name are dropped; `id` is set only
 * on events that carry one.
 */
export function parseServerSentEvents(buffer: string): { events: ServerSentEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: ServerSentEvent[] = [];
  for (const block of blocks) {
    let event = "";
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      } else if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      }
    }
    if (event) {
      events.push(id === undefined ? { event, data: data.join("\n") } : { event, data: data.join("\n"), id });
    }
  }
  return { events, rest };
}

/**
 * Reads the server-sent events of `body` and calls `on` with each in order; resolves when the stream ends, or at once
 * after `on` returns true, cancelling the stream and skipping the events left. What `on` throws is passed on.
 */
export async function readServerSentEvents(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  on: (event: ServerSentEvent) => boolean | void,
): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const parsed = parseServerSentEvents(buffer + value);
    buffer = parsed.rest;
    for (const event of parsed.events) {
      if (on(event) === true) {
        await reader.cancel();
        return;
      }
    }
  }
}

/**
 * Opens the signed-in stream at `path`: throws `errors.noToken()` without a token, and `errors.failed` with the status
 * when the server refuses it. A token the server rejects is forgotten.
 */
export async function openSignedStream(
  path: string,
  signal: AbortSignal,
  errors: { noToken: () => Error; failed: (status: number) => Error },
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const signedIn = credentials();
  if (signedIn === null) throw errors.noToken();
  const response = await serverFetch(path, { headers: signedIn, signal });
  if (await rejectedByServer(response)) forgetRejected(signedIn);
  if (!response.ok || response.body === null) throw errors.failed(response.status);
  return response.body;
}

/**
 * Runs `follow` again and again until `signal` aborts, waiting a delay that doubles up to `MAX_RETRY_MS` after each
 * end or failure (told to `onError`); `follow` calls `received` on each item, which brings the delay back to the first.
 */
export async function followWithRetry(
  signal: AbortSignal,
  follow: (received: () => void) => Promise<void>,
  onError?: (error: unknown) => void,
): Promise<void> {
  let delay = FIRST_RETRY_MS;
  while (!signal.aborted) {
    try {
      await follow(() => {
        delay = FIRST_RETRY_MS;
      });
    } catch (error) {
      if (signal.aborted) return;
      onError?.(error);
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  }
}

/** Calls `listener`, logging what it throws or rejects with instead of passing it on. */
function run(event: string, listener: () => unknown) {
  const failed = (error: unknown) => console.error(`toodo: a listener for ${event} failed`, error);
  try {
    const result = listener();
    if (result instanceof Promise) result.catch(failed);
  } catch (error) {
    failed(error);
  }
}

function notifyReconnect() {
  reconnectListeners.forEach((listener) => run(RESYNC, listener));
}

onReachable(() => {
  if (connection !== null && streaming !== connection) {
    recovered = true;
  } else {
    notifyReconnect();
  }
});

// The id moves on even when the event cannot be delivered: a replay would fail the same way.
function deliver({ event, data, id }: ServerSentEvent) {
  if (id !== undefined) lastEventId = id;
  const told = toldAtOpen;
  toldAtOpen = false;
  if (event === RESYNC) {
    if (!told) notifyReconnect();
    return;
  }
  const listeners = handlers.get(event);
  if (!listeners) return;
  let payload: unknown = null;
  try {
    if (data) payload = JSON.parse(data);
  } catch (error) {
    console.error(`toodo: dropped a ${event} event whose payload is not JSON`, error);
    return;
  }
  for (const listener of listeners) {
    run(event, () => listener({ event, id: nextId++, payload }));
  }
}

/** Opens the event stream; resolves once the server accepted it. */
async function open(signedIn: Record<string, string>, signal: AbortSignal): Promise<ReadableStreamDefaultReader<string>> {
  const headers = { ...signedIn, ...(lastEventId === null ? {} : { "Last-Event-ID": lastEventId }) };
  const response = await serverFetch("/api/events", { headers, signal });
  if (await rejectedByServer(response)) {
    // Stops this connection: forgetting the token disconnects.
    forgetRejected(signedIn);
  }
  if (!response.ok || response.body === null) {
    throw new Error(`event stream failed: ${response.status}`);
  }
  return response.body.pipeThrough(new TextDecoderStream()).getReader();
}

/** Reads the next chunk; cancels the stream and throws when none comes in `IDLE_TIMEOUT_MS`. */
async function readWithinIdleTimeout(reader: ReadableStreamDefaultReader<string>): Promise<ReadableStreamReadResult<string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel();
      reject(new Error(`event stream sent nothing for ${IDLE_TIMEOUT_MS / 1000} s`));
    }, IDLE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

async function read(reader: ReadableStreamDefaultReader<string>): Promise<void> {
  let buffer = "";
  for (;;) {
    const { value, done } = await readWithinIdleTimeout(reader);
    if (done) return;
    const parsed = parseServerSentEvents(buffer + value);
    buffer = parsed.rest;
    parsed.events.forEach(deliver);
  }
}

function connect() {
  const signedIn = credentials();
  if (connection !== null || signedIn === null || handlers.size === 0) return;
  const controller = new AbortController();
  connection = controller;
  void (async () => {
    let delay = FIRST_RETRY_MS;
    let connected = false;
    while (!controller.signal.aborted) {
      const recoveries = recoveryCount();
      try {
        const reader = await open(signedIn, controller.signal);
        // With an id, the server replays what was missed or sends a resync itself.
        toldAtOpen = recovered || (connected && lastEventId === null);
        recovered = false;
        if (toldAtOpen) notifyReconnect();
        connected = true;
        streaming = controller;
        delay = FIRST_RETRY_MS;
        await read(reader);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.warn("toodo: event stream dropped, reconnecting", error);
      } finally {
        if (streaming === controller) streaming = null;
      }
      if (recovered && recoveryCount() === recoveries) {
        // The stream failed although the server answers; the data is not left waiting for it.
        recovered = false;
        notifyReconnect();
      }
      if (recoveryCount() !== recoveries) {
        continue;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          stopReachable();
          stopResume();
          resolve();
        };
        const timer = setTimeout(wake, delay);
        const stopReachable = onReachable(wake);
        const stopResume = platform.onResume(wake);
      });
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  })();
}

function disconnect() {
  connection?.abort();
  connection = null;
}

subscribeToken(() => {
  disconnect();
  connect();
});

export async function listen<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  const listeners = handlers.get(event) ?? new Set();
  listeners.add(handler as EventCallback<unknown>);
  handlers.set(event, listeners);
  connect();
  return () => {
    listeners.delete(handler as EventCallback<unknown>);
    if (listeners.size === 0) handlers.delete(event);
    if (handlers.size === 0) disconnect();
  };
}

/** Calls `listener` whenever events may have been missed, so everything has to be refetched. */
export function onReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}
