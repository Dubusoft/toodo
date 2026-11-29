import { DurableObject } from "cloudflare:workers";
import { type Env, numberVar } from "./env.ts";
import { DEFAULT_PASS_REQUEST_S, DEFAULT_PASS_TTL_S, issuePass, passKeys, u64 } from "./pass.ts";
import type { SlotRecord } from "./slot.ts";
import {
  ascii,
  AUTH_ANSWER_BYTES,
  CHALLENGE_BYTES,
  CloseCode,
  closeFrame,
  concat,
  CONTROL_RESERVE_BYTES,
  CREDIT_STEP_BYTES,
  creditFrame,
  frame,
  fromBase64Url,
  hostIdOf,
  LIGHT_SESSION_BYTES,
  MAX_ACTIVE_SESSIONS,
  MAX_PENDING_SESSIONS,
  MAX_SESSION_SEND_BYTES,
  MAX_UNACKED_BYTES,
  MUX_HEADER_BYTES,
  MuxType,
  openFrame,
  PAIR_SLOT_PATTERN,
  pairSlotAckFrame,
  PairSlotAckStatus,
  PENDING_SEND_BYTES,
  readAck,
  readMux,
  readPairSlot,
  RELAY_MESSAGE_CAP,
  refuse,
  sendableCloseCode,
  SESSION_WINDOW_BYTES,
  slotOf,
  toBase64Url,
  verifyEd25519,
} from "./wire.ts";

/** What the Worker hands the Durable Object about an upgrade it admitted, as request headers. */
export const UpgradeHeader = {
  role: "x-relay-role",
  hostId: "x-relay-host",
  origin: "x-relay-origin",
  source: "x-relay-source",
  /** The prover's hostId on a proven upgrade, which groups its pending sessions. */
  prover: "x-relay-prover",
  nonce: "x-relay-nonce",
} as const;

const DEFAULT_PENDING_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const PAIR_WINDOW_MS = 10 * 60_000;
const PAIR_SESSIONS_PER_SLOT = 10;
const PAIR_SESSIONS_PER_SOURCE = 3;
/** A proof's nonce is remembered at least this long at its target. */
const NONCE_MS = 360_000;

interface Uplink {
  readonly role: "host";
  readonly serial: number;
  readonly at: number;
  readonly origin: string;
  readonly challenge: string;
  readonly credit: boolean;
  readonly wantsPass: boolean;
  authed: boolean;
  signPub?: string;
  sent: number;
  acked: number;
  nextSession: number;
  passServedAt?: number;
}

interface Client {
  readonly role: "client";
  readonly at: number;
  readonly source: string;
  /** Pending eviction groups a proven session by its prover and any other by its source. */
  readonly group: string;
  readonly credit: boolean;
  readonly slot?: string;
  sessionId?: number;
  active: boolean;
  /** Relay to client: bytes sent on this socket and the client's cumulative ack. */
  sent: number;
  acked: number;
  /** The client's ack already passed on to a credit uplink as CREDIT. */
  ackForwarded: number;
  /** This session's DATA bytes, headers included, the uplink has not acked yet. */
  unackedOnUplink: number;
  /** Client to host: payload bytes forwarded, and the host's CREDIT for them. */
  forwarded: number;
  credited: number;
  /** Host credit not yet passed to a credit client as `c:<n>`. */
  creditPending: number;
}

type Attachment = Uplink | Client;

interface PairBudget {
  answered: number[];
  bySource: Record<string, number[]>;
}

interface HeldSlot {
  readonly slot: string;
  readonly until: number;
}

/**
 * One host's relay: its uplink, its client sessions, its pairing slot and the slot's session budget. All socket
 * state lives in the sockets' attachments so it survives hibernation; the uplink's queue of unacked frames is rebuilt
 * from them on wake.
 */
export class HostRelay extends DurableObject<Env> {
  readonly #uplinks = new Map<WebSocket, Uplink>();
  readonly #clients = new Map<WebSocket, Client>();
  readonly #sessions = new Map<number, WebSocket>();
  /** DATA and relay frames sent on the current uplink and not yet acked, oldest first; session 0 is the relay's own. */
  #unacked: { sessionId: number; bytes: number }[] = [];
  #current: WebSocket | undefined;
  #tail: Promise<void> = Promise.resolve();
  #alarmAt: number | undefined;
  #slot: HeldSlot | undefined;
  #budgets: Record<string, PairBudget> = {};
  #hostId = "";
  /** Upgrades of clients that came while the host was offline, each waiting on the uplinks authenticating then. */
  #waiters: { serials: Set<number>; resolve: (online: boolean) => void }[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.#slot = await ctx.storage.get<HeldSlot>("slot");
      this.#budgets = (await ctx.storage.get<Record<string, PairBudget>>("budgets")) ?? {};
      this.#hostId = (await ctx.storage.get<string>("hostId")) ?? "";
    });
    for (const ws of ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (attachment === null) continue;
      if (attachment.role === "host") {
        this.#uplinks.set(ws, attachment);
        if (attachment.authed) this.#current = ws;
      } else {
        this.#clients.set(ws, attachment);
        if (attachment.sessionId !== undefined) this.#sessions.set(attachment.sessionId, ws);
      }
    }
    const uplink = this.#currentUplink();
    if (uplink !== undefined) {
      const sessions = [...this.#clients.values()].filter((client) => client.unackedOnUplink > 0);
      const own = uplink.sent - uplink.acked - sessions.reduce((total, client) => total + client.unackedOnUplink, 0);
      this.#unacked = [
        ...(own > 0 ? [{ sessionId: 0, bytes: own }] : []),
        ...sessions.map((client) => ({ sessionId: client.sessionId ?? 0, bytes: client.unackedOnUplink })),
      ];
    }
  }

  #pendingTimeout(): number {
    return numberVar(this.env.PENDING_TIMEOUT_MS, DEFAULT_PENDING_TIMEOUT_MS);
  }

  #idleTimeout(): number {
    return numberVar(this.env.IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS);
  }

  #authTimeout(): number {
    return numberVar(this.env.AUTH_TIMEOUT_MS, DEFAULT_AUTH_TIMEOUT_MS);
  }

  /** Every event runs in arrival order, one at a time, even across the awaits of crypto and storage. */
  #serial<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.#tail.then(task);
    this.#tail = run.then(
      () => undefined,
      (error: unknown) => {
        console.error(JSON.stringify({ ev: "error", message: error instanceof Error ? error.message : String(error) }));
      },
    );
    return run;
  }

  /**
   * A client that comes while the host is offline but an uplink is authenticating waits for that uplink before its
   * upgrade is answered. Its socket is accepted only once the host is online: workerd delivers the close of a
   * hibernatable socket that never received a frame about 10 s late (cloudflare/workerd#7566), so a refusal goes out on
   * a socket that is not hibernatable.
   */
  override async fetch(request: Request): Promise<Response> {
    const first = await this.#serial(() => this.#upgrade(request));
    if (first instanceof Response) return first;
    const online = await new Promise<boolean>((resolve) => this.#waiters.push({ serials: first, resolve }));
    return this.#serial(() =>
      online && this.#current !== undefined ? this.#acceptClient(request) : refuse(CloseCode.HostOffline, "host offline"),
    );
  }

  async #upgrade(request: Request): Promise<Response | Set<number>> {
    const url = new URL(request.url);
    const role = request.headers.get(UpgradeHeader.role);
    const hostId = request.headers.get(UpgradeHeader.hostId) ?? "";
    if (this.#hostId !== hostId) {
      this.#hostId = hostId;
      await this.ctx.storage.put("hostId", hostId);
    }
    const nonce = request.headers.get(UpgradeHeader.nonce);
    if (nonce !== null && !(await this.#freshNonce(nonce))) {
      // A replayed proof: refused like any failed proof, and charged to its source.
      await this.env.CONNECT_LIMIT.limit({ key: request.headers.get(UpgradeHeader.source) ?? "unknown" });
      return refuse(CloseCode.PassRefused, "proof replayed");
    }
    if (role !== "host") {
      if (this.#current !== undefined) return this.#acceptClient(request);
      const authenticating = new Set([...this.#uplinks.values()].filter((uplink) => !uplink.authed).map((u) => u.serial));
      return authenticating.size === 0 ? refuse(CloseCode.HostOffline, "host offline") : authenticating;
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const now = Date.now();
    {
      const challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
      const uplink: Uplink = {
        role: "host",
        serial: this.#nextSerial(),
        at: now,
        origin: request.headers.get(UpgradeHeader.origin) ?? "",
        challenge: toBase64Url(challenge),
        credit: url.searchParams.get("credit") === "1",
        wantsPass: url.searchParams.get("pass") === "1",
        authed: false,
        sent: CHALLENGE_BYTES,
        acked: 0,
        nextSession: 1,
      };
      this.ctx.acceptWebSocket(server);
      this.#uplinks.set(server, uplink);
      server.serializeAttachment(uplink);
      server.send(challenge);
    }
    this.#arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  #acceptClient(request: Request): Response {
    const url = new URL(request.url);
    const source = request.headers.get(UpgradeHeader.source) ?? "unknown";
    const prover = request.headers.get(UpgradeHeader.prover);
    const slot = url.searchParams.get("pair") ?? undefined;
    const attachment: Client = {
      role: "client",
      at: Date.now(),
      source,
      group: prover === null ? `source:${source}` : `key:${prover}`,
      credit: url.searchParams.get("credit") === "1",
      ...(slot === undefined ? {} : { slot }),
      active: false,
      sent: 0,
      acked: 0,
      ackForwarded: 0,
      unackedOnUplink: 0,
      forwarded: 0,
      credited: 0,
      creditPending: 0,
    };
    const refusal = this.#refusal(attachment);
    if (refusal !== undefined) return refuse(refusal, "refused");
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    this.#clients.set(server, attachment);
    this.#admit(server, attachment);
    this.#arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  #nextSerial(): number {
    return Math.max(0, ...[...this.#uplinks.values()].map((uplink) => uplink.serial)) + 1;
  }

  async #freshNonce(nonce: string): Promise<boolean> {
    const key = `nonce:${nonce}`;
    const seen = await this.ctx.storage.get<number>(key);
    const now = Date.now();
    if (seen !== undefined && seen > now) return false;
    await this.ctx.storage.put(key, now + NONCE_MS);
    return true;
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#serial(() => this.#message(ws, message));
  }

  override webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.#serial(() => this.#closed(ws, code));
  }

  override webSocketError(ws: WebSocket): Promise<void> {
    return this.#serial(() => this.#closed(ws, 1006));
  }

  override alarm(): Promise<void> {
    return this.#serial(() => this.#reap());
  }

  async #message(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const uplink = this.#uplinks.get(ws);
    if (uplink !== undefined) return this.#fromHost(ws, uplink, message);
    const client = this.#clients.get(ws);
    if (client !== undefined) this.#fromClient(ws, client, message);
  }

  #currentUplink(): Uplink | undefined {
    return this.#current === undefined ? undefined : this.#uplinks.get(this.#current);
  }

  async #fromHost(ws: WebSocket, uplink: Uplink, message: string | ArrayBuffer): Promise<void> {
    if (!uplink.authed) return this.#authenticate(ws, uplink, message);
    if (ws !== this.#current) return;
    if (typeof message === "string") {
      const total = readAck(message);
      if (total === undefined) return this.#dropUplink(ws, message.startsWith("a:") ? CloseCode.RelayProtocolError : CloseCode.UnsupportedData);
      return this.#uplinkAck(ws, uplink, total);
    }
    const bytes = new Uint8Array(message);
    if (bytes.byteLength > RELAY_MESSAGE_CAP) return this.#dropUplink(ws, CloseCode.MessageTooBig);
    const mux = readMux(bytes);
    if (mux === undefined) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    switch (mux.type) {
      case MuxType.Data:
        return this.#hostData(mux.sessionId, mux.payload);
      case MuxType.Close: {
        if (mux.payload.byteLength !== 2) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
        const code = new DataView(mux.payload.buffer, mux.payload.byteOffset, 2).getUint16(0, true);
        const target = this.#sessions.get(mux.sessionId);
        const client = target === undefined ? undefined : this.#clients.get(target);
        if (target !== undefined && client !== undefined) this.#dropClient(target, code, false);
        return;
      }
      case MuxType.Credit:
        return this.#hostCredit(ws, uplink, mux.sessionId, mux.payload);
      case MuxType.PairSlot:
        if (mux.sessionId !== 0) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
        return this.#pairSlot(ws, uplink, mux.payload);
      case MuxType.Pass:
        if (!uplink.wantsPass || uplink.passServedAt === undefined || mux.payload.byteLength !== 0 || mux.sessionId !== 0)
          return this.#dropUplink(ws, CloseCode.RelayProtocolError);
        if (Date.now() - uplink.passServedAt >= numberVar(this.env.PASS_REQUEST_S, DEFAULT_PASS_REQUEST_S, true) * 1000)
          await this.#sendPass(ws, uplink);
        return;
      default:
        return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    }
  }

  async #authenticate(ws: WebSocket, uplink: Uplink, message: string | ArrayBuffer): Promise<void> {
    const answer = typeof message === "string" ? undefined : new Uint8Array(message);
    const signPub = answer?.slice(0, 32);
    const valid =
      answer !== undefined &&
      signPub !== undefined &&
      answer.byteLength === AUTH_ANSWER_BYTES &&
      (await hostIdOf(signPub)) === this.#hostId &&
      (await verifyEd25519(
        signPub,
        answer.subarray(32),
        concat(ascii(`doriface-relay-v1${uplink.origin}${this.#hostId}`), fromBase64Url(uplink.challenge) ?? new Uint8Array()),
      ));
    if (!valid || signPub === undefined) {
      this.#uplinks.delete(ws);
      this.#close(ws, CloseCode.RelayAuthFailed);
      this.#uplinkGone(uplink.serial);
      return;
    }
    uplink.authed = true;
    uplink.signPub = toBase64Url(signPub);
    const replaced = this.#current;
    if (replaced !== undefined) {
      this.#uplinks.delete(replaced);
      this.#close(replaced, CloseCode.UplinkReplaced);
      this.#dropAllClients(CloseCode.HostOffline);
    }
    this.#current = ws;
    this.#unacked = [{ sessionId: 0, bytes: CHALLENGE_BYTES }];
    ws.serializeAttachment(uplink);
    if (uplink.wantsPass) await this.#sendPass(ws, uplink);
    const woken = this.#waiters.filter((waiter) => waiter.serials.has(uplink.serial));
    this.#waiters = this.#waiters.filter((waiter) => !waiter.serials.has(uplink.serial));
    for (const waiter of woken) waiter.resolve(true);
    this.#arm();
  }

  async #sendPass(ws: WebSocket, uplink: Uplink): Promise<void> {
    const passes = await passKeys(this.env);
    if (passes.state === "off" || passes.state === "misconfigured") return;
    const now = Date.now();
    const signPub = uplink.signPub === undefined ? undefined : fromBase64Url(uplink.signPub);
    const pass =
      passes.state === "unavailable" || signPub === undefined
        ? new Uint8Array()
        : await issuePass(passes.keys, uplink.origin, signPub, now, numberVar(this.env.PASS_TTL_S, DEFAULT_PASS_TTL_S, true));
    uplink.passServedAt = now;
    this.#sendControl(ws, uplink, frame(MuxType.Pass, 0, concat(u64(now), pass)));
    ws.serializeAttachment(uplink);
  }

  #uplinkAck(ws: WebSocket, uplink: Uplink, total: number): void {
    if (total < uplink.acked || total > uplink.sent) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    let released = total - uplink.acked;
    uplink.acked = total;
    while (released > 0) {
      const head = this.#unacked[0];
      if (head === undefined) break;
      const take = Math.min(head.bytes, released);
      head.bytes -= take;
      released -= take;
      if (head.sessionId !== 0) {
        const target = this.#sessions.get(head.sessionId);
        const client = target === undefined ? undefined : this.#clients.get(target);
        if (target !== undefined && client !== undefined) {
          client.unackedOnUplink = Math.max(0, client.unackedOnUplink - take);
          target.serializeAttachment(client);
        }
      }
      if (head.bytes === 0) this.#unacked.shift();
    }
    ws.serializeAttachment(uplink);
  }

  /** A relay frame on the uplink: it may use the 64 KiB above the DATA window; past that the uplink is closed. */
  #sendControl(ws: WebSocket, uplink: Uplink, bytes: Uint8Array): boolean {
    if (uplink.sent - uplink.acked + bytes.byteLength > MAX_UNACKED_BYTES + CONTROL_RESERVE_BYTES) {
      this.#dropUplink(ws, CloseCode.IdleTimeout);
      return false;
    }
    uplink.sent += bytes.byteLength;
    this.#unacked.push({ sessionId: 0, bytes: bytes.byteLength });
    ws.send(bytes);
    ws.serializeAttachment(uplink);
    return true;
  }

  #hostData(sessionId: number, payload: Uint8Array): void {
    const target = this.#sessions.get(sessionId);
    const client = target === undefined ? undefined : this.#clients.get(target);
    if (target === undefined || client === undefined) return;
    if (!client.active) {
      const active = [...this.#clients.values()].filter((other) => other.active).length;
      if (active >= MAX_ACTIVE_SESSIONS) return this.#dropClient(target, CloseCode.RateLimited, true);
      client.active = true;
      if (client.slot !== undefined) this.#chargeSlot(client.slot);
      this.#arm();
    }
    if (client.sent - client.acked + payload.byteLength > MAX_UNACKED_BYTES)
      return this.#dropClient(target, CloseCode.IdleTimeout, true);
    client.sent += payload.byteLength;
    target.send(payload.slice());
    target.serializeAttachment(client);
  }

  #hostCredit(ws: WebSocket, uplink: Uplink, sessionId: number, payload: Uint8Array): void {
    if (!uplink.credit || payload.byteLength !== 4) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    const bytes = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
    const target = this.#sessions.get(sessionId);
    const client = target === undefined ? undefined : this.#clients.get(target);
    if (target === undefined || client === undefined) return;
    if (client.credited + bytes > client.forwarded) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    client.credited += bytes;
    if (client.credit) {
      client.creditPending += bytes;
      if (client.creditPending >= CREDIT_STEP_BYTES || client.credited === client.forwarded) {
        target.send(`c:${client.creditPending}`);
        client.creditPending = 0;
      }
    }
    target.serializeAttachment(client);
  }

  async #pairSlot(ws: WebSocket, uplink: Uplink, payload: Uint8Array): Promise<void> {
    if (payload.byteLength === 0) {
      const held = this.#slot;
      if (held === undefined) return;
      await this.#releaseSlot(held.slot);
      this.#sendControl(ws, uplink, pairSlotAckFrame(held.slot, PairSlotAckStatus.Registered));
      return;
    }
    const slot = slotOf(payload);
    if (slot === undefined) return this.#dropUplink(ws, CloseCode.RelayProtocolError);
    const request = readPairSlot(payload);
    if (request === undefined || uplink.signPub === undefined) {
      this.#sendControl(ws, uplink, pairSlotAckFrame(slot, PairSlotAckStatus.Malformed));
      return;
    }
    if (this.#slot !== undefined && this.#slot.slot !== slot) await this.#releaseSlot(this.#slot.slot);
    const record: SlotRecord = {
      hostId: this.#hostId,
      noiseStaticPub: toBase64Url(request.noiseStaticPub),
      signPub: uplink.signPub,
      ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      ...(request.slotSig === undefined ? {} : { slotSig: toBase64Url(request.slotSig) }),
    };
    const now = Date.now();
    const result = await this.env.SLOTS.get(this.env.SLOTS.idFromName(slot)).claim(record, now);
    if (result === "registered") {
      this.#slot = { slot, until: request.expiresAt ?? now + PAIR_WINDOW_MS };
      await this.ctx.storage.put("slot", this.#slot);
    }
    if (this.#current === ws)
      this.#sendControl(ws, uplink, pairSlotAckFrame(slot, result === "registered" ? PairSlotAckStatus.Registered : PairSlotAckStatus.Taken));
  }

  async #releaseSlot(slot: string): Promise<void> {
    await this.env.SLOTS.get(this.env.SLOTS.idFromName(slot)).release(this.#hostId);
    if (this.#slot?.slot === slot) {
      this.#slot = undefined;
      await this.ctx.storage.delete("slot");
    }
  }

  #budget(slot: string, now: number): PairBudget {
    const recent = (times: readonly number[]): number[] => times.filter((time) => now - time < PAIR_WINDOW_MS);
    const stored = this.#budgets[slot];
    const budget: PairBudget = {
      answered: recent(stored?.answered ?? []),
      bySource: Object.fromEntries(
        Object.entries(stored?.bySource ?? {})
          .map(([source, times]) => [source, recent(times)] as const)
          .filter(([, times]) => times.length > 0),
      ),
    };
    this.#budgets = Object.fromEntries(
      Object.entries({ ...this.#budgets, [slot]: budget }).filter(
        ([, entry]) => entry.answered.some((time) => now - time < PAIR_WINDOW_MS) || Object.keys(entry.bySource).length > 0,
      ),
    );
    this.#budgets[slot] = budget;
    return budget;
  }

  #chargeSlot(slot: string): void {
    const now = Date.now();
    this.#budget(slot, now).answered.push(now);
    void this.ctx.storage.put("budgets", this.#budgets);
  }

  /** Why a client may not open a session now, if it may not; an admitted pairing session is charged to its source. */
  #refusal(client: Client): number | undefined {
    if (this.#currentUplink() === undefined) return CloseCode.HostOffline;
    const now = Date.now();
    if ([...this.#clients.values()].filter((other) => other.active).length >= MAX_ACTIVE_SESSIONS)
      return CloseCode.RateLimited;
    if (client.slot === undefined) return undefined;
    const held = this.#slot;
    if (!PAIR_SLOT_PATTERN.test(client.slot) || held === undefined || held.slot !== client.slot || held.until <= now)
      return CloseCode.PairSlotUnknown;
    const budget = this.#budget(client.slot, now);
    const fromSource = budget.bySource[client.source] ?? [];
    if (fromSource.length >= PAIR_SESSIONS_PER_SOURCE || budget.answered.length >= PAIR_SESSIONS_PER_SLOT)
      return CloseCode.RateLimited;
    budget.bySource[client.source] = [...fromSource, now];
    void this.ctx.storage.put("budgets", this.#budgets);
    return undefined;
  }

  /** Opens an admitted client's session: a full pending queue evicts first, then the host gets its OPEN. */
  #admit(ws: WebSocket, client: Client): void {
    const current = this.#current;
    const uplink = this.#currentUplink();
    if (current === undefined || uplink === undefined) return;
    const sessions = [...this.#clients].filter(([other, attachment]) => other !== ws && attachment.sessionId !== undefined);
    const pending = sessions.filter(([, attachment]) => !attachment.active);
    if (pending.length >= MAX_PENDING_SESSIONS) {
      const counts = new Map<string, number>();
      for (const [, attachment] of pending) counts.set(attachment.group, (counts.get(attachment.group) ?? 0) + 1);
      const most = Math.max(...counts.values());
      const evicted = pending
        .filter(([, attachment]) => counts.get(attachment.group) === most)
        .reduce((oldest, entry) => (entry[1].at < oldest[1].at ? entry : oldest));
      this.#dropClient(evicted[0], CloseCode.RateLimited, true);
    }
    const sessionId = uplink.nextSession;
    uplink.nextSession += 1;
    client.sessionId = sessionId;
    this.#sessions.set(sessionId, ws);
    ws.serializeAttachment(client);
    if (!this.#sendControl(current, uplink, openFrame(sessionId, client.slot))) return;
    if (uplink.credit) {
      if (!this.#sendControl(current, uplink, creditFrame(sessionId, 0))) return;
      if (client.credit) ws.send("c:0");
    }
  }

  #fromClient(ws: WebSocket, client: Client, message: string | ArrayBuffer): void {
    if (typeof message === "string") {
      const total = readAck(message);
      if (total === undefined)
        return this.#dropClient(ws, message.startsWith("a:") ? CloseCode.RelayProtocolError : CloseCode.UnsupportedData, true);
      return this.#clientAck(ws, client, total);
    }
    const current = this.#current;
    const uplink = this.#currentUplink();
    const sessionId = client.sessionId;
    if (current === undefined || uplink === undefined || sessionId === undefined) return;
    const bytes = message.byteLength;
    if (bytes > MAX_SESSION_SEND_BYTES) return this.#dropClient(ws, CloseCode.MessageTooBig, true);
    if (!client.active && client.forwarded + bytes > PENDING_SEND_BYTES)
      return this.#dropClient(ws, CloseCode.IdleTimeout, true);
    const inFlight = client.forwarded - client.credited;
    if (uplink.credit && client.credit && inFlight >= CREDIT_STEP_BYTES && inFlight + bytes > SESSION_WINDOW_BYTES)
      return this.#dropClient(ws, CloseCode.IdleTimeout, true);
    const size = MUX_HEADER_BYTES + bytes;
    const light = client.unackedOnUplink + size <= LIGHT_SESSION_BYTES;
    const others = this.#sessions.size - 1;
    const edge = light ? MAX_UNACKED_BYTES : MAX_UNACKED_BYTES - LIGHT_SESSION_BYTES * Math.max(1, others);
    if (uplink.sent - uplink.acked + size > edge) return this.#dropClient(ws, CloseCode.IdleTimeout, true);
    uplink.sent += size;
    this.#unacked.push({ sessionId, bytes: size });
    client.unackedOnUplink += size;
    client.forwarded += bytes;
    current.send(frame(MuxType.Data, sessionId, new Uint8Array(message)));
    current.serializeAttachment(uplink);
    ws.serializeAttachment(client);
  }

  #clientAck(ws: WebSocket, client: Client, total: number): void {
    if (total < client.acked || total > client.sent) return this.#dropClient(ws, CloseCode.RelayProtocolError, true);
    client.acked = total;
    const current = this.#current;
    const uplink = this.#currentUplink();
    if (current !== undefined && uplink?.credit === true && client.sessionId !== undefined) {
      const owed = total - client.ackForwarded;
      if (owed > 0 && (owed >= CREDIT_STEP_BYTES || total === client.sent)) {
        client.ackForwarded = total;
        if (!this.#sendControl(current, uplink, creditFrame(client.sessionId, owed))) return;
      }
    }
    ws.serializeAttachment(client);
  }

  #close(ws: WebSocket, code: number, reason = ""): void {
    try {
      ws.close(sendableCloseCode(code), reason);
    } catch {
      // The peer closed it first; there is nothing left to close.
    }
  }

  /** Ends a client socket; with `tellHost` the host gets its session's CLOSE with `code`. */
  #dropClient(ws: WebSocket, code: number, tellHost: boolean): void {
    const client = this.#clients.get(ws);
    this.#clients.delete(ws);
    this.#close(ws, code);
    if (client?.sessionId === undefined) return;
    this.#sessions.delete(client.sessionId);
    const current = this.#current;
    const uplink = this.#currentUplink();
    if (tellHost && current !== undefined && uplink !== undefined)
      this.#sendControl(current, uplink, closeFrame(client.sessionId, code));
  }

  #dropAllClients(code: number): void {
    for (const ws of [...this.#clients.keys()]) this.#dropClient(ws, code, false);
    this.#sessions.clear();
  }

  #dropUplink(ws: WebSocket, code: number): void {
    const uplink = this.#uplinks.get(ws);
    this.#uplinks.delete(ws);
    this.#close(ws, code);
    if (ws === this.#current) {
      this.#current = undefined;
      this.#unacked = [];
      this.#dropAllClients(CloseCode.HostOffline);
    }
    if (uplink !== undefined && !uplink.authed) this.#uplinkGone(uplink.serial);
  }

  /** An uplink that never authenticated is gone: a client that waited only for it is answered now. */
  #uplinkGone(serial: number): void {
    for (const waiter of this.#waiters) waiter.serials.delete(serial);
    const answered = this.#waiters.filter((waiter) => waiter.serials.size === 0);
    this.#waiters = this.#waiters.filter((waiter) => waiter.serials.size > 0);
    for (const waiter of answered) waiter.resolve(this.#current !== undefined);
  }

  #closed(ws: WebSocket, code: number): void {
    if (this.#uplinks.has(ws)) {
      this.#dropUplink(ws, code);
      return;
    }
    const client = this.#clients.get(ws);
    if (client === undefined) return;
    this.#clients.delete(ws);
    this.#close(ws, code);
    if (client.sessionId === undefined) return;
    this.#sessions.delete(client.sessionId);
    const current = this.#current;
    const uplink = this.#currentUplink();
    if (current !== undefined && uplink !== undefined) this.#sendControl(current, uplink, closeFrame(client.sessionId, code));
  }

  #lastSeen(ws: WebSocket, at: number): number {
    return Math.max(at, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
  }

  #deadlines(): number[] {
    const deadlines: number[] = [];
    for (const [ws, uplink] of this.#uplinks) {
      deadlines.push(this.#lastSeen(ws, uplink.at) + this.#idleTimeout());
      if (!uplink.authed) deadlines.push(uplink.at + this.#authTimeout());
    }
    for (const [ws, client] of this.#clients) {
      deadlines.push(this.#lastSeen(ws, client.at) + this.#idleTimeout());
      if (!client.active && client.sessionId !== undefined) deadlines.push(client.at + this.#pendingTimeout());
    }
    return deadlines;
  }

  #arm(): void {
    const next = Math.min(...this.#deadlines());
    if (!Number.isFinite(next)) return;
    if (this.#alarmAt !== undefined && this.#alarmAt <= next && this.#alarmAt > Date.now()) return;
    this.#alarmAt = next;
    void this.ctx.storage.setAlarm(next);
  }

  async #reap(): Promise<void> {
    this.#alarmAt = undefined;
    const now = Date.now();
    for (const [ws, uplink] of [...this.#uplinks]) {
      if (!uplink.authed && now - uplink.at >= this.#authTimeout()) {
        this.#uplinks.delete(ws);
        this.#close(ws, CloseCode.RelayAuthFailed);
        this.#uplinkGone(uplink.serial);
      } else if (now - this.#lastSeen(ws, uplink.at) >= this.#idleTimeout()) this.#dropUplink(ws, CloseCode.IdleTimeout);
    }
    for (const [ws, client] of [...this.#clients]) {
      if (!this.#clients.has(ws)) continue;
      if (now - this.#lastSeen(ws, client.at) >= this.#idleTimeout()) this.#dropClient(ws, CloseCode.IdleTimeout, true);
      else if (!client.active && client.sessionId !== undefined && now - client.at >= this.#pendingTimeout())
        this.#dropClient(ws, CloseCode.IdleTimeout, true);
    }
    const nonces = await this.ctx.storage.list<number>({ prefix: "nonce:" });
    const expired = [...nonces].filter(([, until]) => until <= now).map(([key]) => key);
    if (expired.length > 0) await this.ctx.storage.delete(expired);
    this.#arm();
    if (this.#alarmAt === undefined && nonces.size > expired.length) {
      const next = Math.min(...[...nonces].filter(([, until]) => until > now).map(([, until]) => until));
      this.#alarmAt = next;
      await this.ctx.storage.setAlarm(next);
    }
  }
}
