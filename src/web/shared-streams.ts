/**
 * The page's side of the streams the tabs of a browser share (`stream-hub.ts`): `sharedStream` answers as `fetch`
 * does, with a body the hub in the SharedWorker feeds. When the worker cannot load, streams are fetched by the page
 * itself. A page that is hidden for good or kept in the back/forward cache (`pagehide`) leaves the hub at once: its
 * streams end, and a page that is restored reopens them as it does any that dropped.
 */
import { COMMENT, type HubMessage, type PageMessage, type StreamRequest } from "@/web/stream-hub";

type Stream = {
  /** Fetches the stream without the hub, unless the hub answered already. */
  fallBack: () => void;
  /** Leaves the hub and ends the stream. */
  hide: () => void;
};

const streams = new Set<Stream>();
let worker: SharedWorker | null = null;
let workerFailed = false;

addEventListener("pagehide", () => {
  for (const stream of [...streams]) stream.hide();
  // The worker may end while the page is in the back/forward cache, so a restored page connects to it anew.
  worker?.port.close();
  worker = null;
});

/** The port of the worker, connected on the first call. */
function workerPort(): MessagePort {
  if (worker === null) {
    worker = new SharedWorker(new URL("./stream-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("error", () => {
      workerFailed = true;
      for (const stream of [...streams]) stream.fallBack();
    });
  }
  return worker.port;
}

/** `fetch` for a GET of the stream at `path`, over the connection all tabs share. */
export async function sharedStream(path: string, init: RequestInit = {}): Promise<Response> {
  const signal = init.signal ?? null;
  signal?.throwIfAborted();
  if (workerFailed) return fetch(path, init);
  const hub = workerPort();
  const { port1: port, port2 } = new MessageChannel();
  return new Promise<Response>((resolve, reject) => {
    let body: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | null = null;
    const encoder = new TextEncoder();
    const say = (message: PageMessage) => port.postMessage(message);
    const forget = () => {
      streams.delete(stream);
      signal?.removeEventListener("abort", abort);
      port.onmessage = null;
    };
    const leave = () => {
      forget();
      say("leave");
    };
    const fail = (reason: unknown) => {
      if (body === null) reject(reason);
      else body.error(reason);
    };
    const abort = () => {
      leave();
      fail(signal?.reason);
    };
    const stream: Stream = {
      fallBack: () => {
        if (body !== null) return;
        leave();
        resolve(fetch(path, init));
      },
      hide: () => {
        leave();
        if (body === null) reject(new DOMException("the page was hidden", "AbortError"));
        else body.close();
      },
    };
    port.onmessage = ({ data }: MessageEvent<HubMessage>) => {
      if (data.type === "text") {
        body?.enqueue(encoder.encode(data.text));
        if (data.text === COMMENT) say("alive");
        return;
      }
      if (data.type === "open") {
        const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
          start: (controller) => {
            body = controller;
          },
          cancel: leave,
        });
        resolve(new Response(source, { status: data.status, headers: data.headers }));
        return;
      }
      forget();
      port.close();
      if (data.type === "end") body?.close();
      else if (data.type === "refused") {
        resolve(new Response(data.body || null, { status: data.status, headers: data.headers }));
      } else {
        // `connection.ts` takes a TypeError for an unreachable server, as `fetch` throws it.
        fail(new TypeError(data.message));
      }
    };
    streams.add(stream);
    signal?.addEventListener("abort", abort);
    const headers = Object.fromEntries(new Headers(init.headers));
    hub.postMessage({ path, headers, port: port2 } satisfies StreamRequest, [port2]);
  });
}
