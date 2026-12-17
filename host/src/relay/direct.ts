// The host's direct listener: the client side of the relay protocol (docs/relay.md, "Client sessions") served by the
// host itself, so an app on the same LAN or machine opens its end-to-end Noise session without relay.toodo.dev. The
// client still checks the host's identity against the hostId it dialed, and every request still goes to the core's
// remote port as a remote request, so nothing about sign-in changes; only peers on loopback or a private network are
// accepted. It runs only while remote access is on, like the uplink, and answers with the uplink's Noise static key.

import type { Server, ServerWebSocket } from "bun";
import { networkInterfaces } from "node:os";
import { isPrivateNetwork, peerAddress } from "../../../server/src/http/auth.ts";
import { isLoopback } from "../../../server/src/surface/auth.ts";
import { HostSession, type HostIdentity } from "../../../src/lib/relay/session.ts";
import { ackText, CloseCode, MAX_MESSAGE_BYTES, MAX_SESSIONS, readAckText, sendableCloseCode } from "../../../src/lib/relay/wire.ts";
import type { Forward } from "./uplink.ts";

export type DirectState =
  | { readonly state: "on"; readonly listen: string; readonly endpoints: readonly string[] }
  | { readonly state: "off" }
  | { readonly state: "failed"; readonly error: string };

export type DirectOptions = {
  readonly listen: { readonly hostname: string; readonly port: number };
  readonly hostId: string;
  readonly identity: HostIdentity;
  readonly forward: Forward;
  readonly log?: (line: string) => void;
};

/** What each socket carries: its peer's address, and its session once it opened (none when it was refused). */
type SocketData = { readonly peer: string; readonly refused: boolean; session?: HostSession };

/** A socket with no message (and no `ping`) this long is closed, as the relay closes an idle one. */
const IDLE_TIMEOUT_S = 90;

/** The base URL of `hostname` and `port` for a client, with no path; IPv6 addresses are bracketed. */
const endpoint = (hostname: string, port: number): string =>
  `ws://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;

/**
 * Serves direct sessions while it is on ({@link setOn}). A port it cannot bind is reported in its state, not thrown:
 * the host keeps running, with the relay as the only way in from outside.
 */
export class DirectListener {
  readonly #options: DirectOptions;
  readonly #log: (line: string) => void;
  #server: Server<SocketData> | undefined;
  #sockets = new Set<ServerWebSocket<SocketData>>();
  #failure: string | undefined;

  constructor(options: DirectOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => { console.log(line); });
  }

  /**
   * The listener as `/api/host` reports it. The endpoints are read anew each time, so an address the machine gained
   * or lost since it started (another network, a VPN) shows at once.
   */
  get state(): DirectState {
    if (this.#failure !== undefined) return { state: "failed", error: this.#failure };
    const server = this.#server;
    if (server === undefined) return { state: "off" };
    const { hostname } = this.#options.listen;
    const port = server.port!;
    return { state: "on", listen: endpoint(hostname, port).slice("ws://".length), endpoints: this.#endpoints(port) };
  }

  /** Starts or stops serving; stopping closes every open session. */
  setOn(on: boolean): void {
    if (on === (this.#server !== undefined)) return;
    if (on) this.#start();
    else this.#stop();
  }

  #endpoints(port: number): string[] {
    const { hostname } = this.#options.listen;
    if (hostname !== "0.0.0.0") return [endpoint(hostname, port)];
    const lan = Object.values(networkInterfaces())
      .flatMap((addresses) => addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal && isPrivateNetwork(address.address))
      .map((address) => endpoint(address.address, port));
    return [endpoint("127.0.0.1", port), ...lan];
  }

  #start(): void {
    const path = `/v1/client/${this.#options.hostId}`;
    try {
      this.#server = Bun.serve<SocketData>({
        hostname: this.#options.listen.hostname,
        port: this.#options.listen.port,
        fetch: (request, server) => {
          if (new URL(request.url).pathname !== path) return new Response("Toodo: not found\n", { status: 404 });
          const peer = peerAddress(server.requestIP(request)?.address ?? null);
          // The direct path is for this machine and the LAN; anyone else goes through the relay.
          if (!isLoopback(peer) && !isPrivateNetwork(peer)) {
            return new Response("Toodo: direct sessions are only for this machine and its private network\n", { status: 403 });
          }
          const refused = this.#sockets.size >= MAX_SESSIONS;
          if (server.upgrade(request, { data: { peer, refused } })) return undefined;
          return new Response("Toodo: open a WebSocket here\n", { status: 426 });
        },
        websocket: {
          maxPayloadLength: MAX_MESSAGE_BYTES,
          idleTimeout: IDLE_TIMEOUT_S,
          open: (ws) => { this.#open(ws); },
          message: (ws, message) => {
            const session = ws.data.session;
            if (session === undefined) return;
            if (typeof message !== "string") return session.receiveData(message);
            if (message === "ping") return void ws.send("pong");
            const total = readAckText(message);
            if (total === undefined) ws.close(CloseCode.ProtocolError, "unexpected text message");
            else session.receiveAck(total);
          },
          close: (ws, code, reason) => {
            this.#sockets.delete(ws);
            ws.data.session?.receiveClose(code, reason);
          },
        },
      });
    } catch (error) {
      this.#failure = error instanceof Error ? error.message : String(error);
      this.#log(`HOST_DIRECT_FAILED ${this.#failure}`);
      return;
    }
    this.#failure = undefined;
    const state = this.state;
    if (state.state === "on") this.#log(`HOST_DIRECT_ON ${state.listen} ${state.endpoints.join(" ")}`);
  }

  #open(ws: ServerWebSocket<SocketData>): void {
    if (ws.data.refused) return ws.close(CloseCode.RateLimited, "too many sessions");
    this.#sockets.add(ws);
    ws.data.session = new HostSession(
      {
        sendData: (message) => { ws.send(message); },
        sendAck: (total) => { ws.send(ackText(total)); },
        close: (code, reason) => {
          this.#sockets.delete(ws);
          ws.close(sendableCloseCode(code), reason);
        },
      },
      this.#options.identity,
      (head, body, signal) => this.#options.forward(head, body, signal, ws.data.peer),
    );
  }

  #stop(): void {
    const server = this.#server;
    this.#server = undefined;
    this.#failure = undefined;
    const sockets = [...this.#sockets];
    this.#sockets = new Set();
    for (const ws of sockets) ws.close(CloseCode.HostOffline, "direct access stopped");
    void server?.stop(true);
    this.#log("HOST_DIRECT_OFF");
  }
}
