import {
  LANE_TERMINAL_DATA_MAX_BYTES, LANE_TERMINAL_INPUT_MAX_BYTES, LANE_TERMINAL_MAX_SIZE, LANE_TERMINAL_MIN_SIZE,
  LANE_TERMINAL_WINDOW_BYTES, type LaneTerminalCloseReason, type LaneTerminalOutput, type LaneTerminalRefusal,
  type LaneTerminalReply, type LaneTerminalRequest,
} from "../../../../../src/lib/api.ts";
import { runnerOf, type LaneOps } from "./lane-ops.ts";
import { statusOf, type Lane, type Registry } from "./registry.ts";
import type { WebTerminalAttestation } from "./runner/protocol.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { HC_INITIAL_CREDIT, type HcAttachment, type HcTerminalConnection } from "./runtime/hc-terminal.ts";

export type WebTerminalDeps = {
  readonly registry: Registry;
  readonly ops: LaneOps;
  readonly hcMachine: (runner: string) => string | undefined;
  readonly connect: (machine: string | undefined) => Promise<HcTerminalConnection>;
  readonly post: (output: LaneTerminalOutput) => void;
  readonly now: () => number;
};

type Route = { readonly lane: Lane; readonly machine: string | undefined };
type Attached = {
  readonly channel: HcAttachment;
  readonly attested: WebTerminalAttestation;
  readonly buffer: Uint8Array;
  used: number;
  sent: number;
  through: number;
  seq: number;
  start?: ReturnType<typeof setTimeout>;
  flush?: ReturnType<typeof setTimeout>;
  recheck?: ReturnType<typeof setTimeout>;
};
type Lease = {
  readonly id: string;
  readonly route: Route;
  readonly expires: number;
  pending?: ReturnType<typeof setTimeout>;
  hc?: HcTerminalConnection;
  attached?: Attached;
};

const PAINT_BATCH_MS = 50;
const RECHECK_MS = 5000;
// A timed-out host request must not acquire a writer after the caller has left.
const ATTACH_TIMEOUT_MS = 18_000;
const OK = { ok: true } as const;
const refuse = (code: LaneTerminalRefusal, detail: string): LaneTerminalReply => ({ ok: false, code, detail });
const unavailable = () => refuse("unavailable", "The terminal could not be verified or reached");
const stale = () => refuse("stale", "The lane or terminal lease changed");
const validSize = (value: number): boolean =>
  Number.isInteger(value) && value >= LANE_TERMINAL_MIN_SIZE && value <= LANE_TERMINAL_MAX_SIZE;
const sameTerminal = (a: WebTerminalAttestation, b: WebTerminalAttestation): boolean =>
  a.gen === b.gen && a.pane === b.pane && a.terminalId === b.terminalId;

export class WebTerminals {
  private readonly byLane = new Map<string, Lease>();
  private readonly byId = new Map<string, Lease>();
  private closed = false;

  constructor(private readonly deps: WebTerminalDeps) {}

  async handle(request: LaneTerminalRequest): Promise<LaneTerminalReply> {
    if (this.closed) return unavailable();
    if (request.op === "attach" || request.op === "check") {
      try { return await this.open(request); } catch { return unavailable(); }
    }
    const lease = this.byId.get(request.lease);
    if (!lease) return stale();
    if (request.op === "close") {
      this.end(lease, "closed");
      return OK;
    }
    const attached = lease.attached;
    if (!attached) return stale();
    try {
      if (!await this.current(lease.route)) {
        this.end(lease, "lane");
        return stale();
      }
      if (!this.active(lease)) return stale();
      if (request.op === "credit") {
        if (!Number.isSafeInteger(request.through) || request.through < 0 || request.through > attached.sent)
          return refuse("sequence", "Credit exceeds sent output");
        if (request.through > attached.through) {
          // hc starts with more credit than the browser window. Spend that
          // first; never grant fresh credit for unacknowledged output.
          const credit = (through: number) => Math.max(0, through + LANE_TERMINAL_WINDOW_BYTES - HC_INITIAL_CREDIT);
          const delta = credit(request.through) - credit(attached.through);
          if (delta) attached.channel.credit(delta);
          attached.through = request.through;
        }
        return OK;
      }
      if (request.seq === attached.seq && attached.seq > 0) return OK;
      if (!Number.isSafeInteger(request.seq) || request.seq !== attached.seq + 1) {
        this.end(lease, "closed");
        return refuse("sequence", "Terminal action is out of sequence");
      }
      if (request.op === "input") {
        if (!(request.bytes instanceof Uint8Array) || request.bytes.length > LANE_TERMINAL_INPUT_MAX_BYTES) return unavailable();
        attached.channel.write(request.bytes);
      } else {
        if (!validSize(request.cols) || !validSize(request.rows)) return unavailable();
        attached.channel.resize(request.cols, request.rows);
      }
      attached.seq = request.seq;
      return OK;
    } catch {
      this.end(lease, "lost");
      return unavailable();
    }
  }

  private async eligible(key: string): Promise<Lane | undefined> {
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) return undefined;
    const lane = await this.deps.registry.read(key);
    return lane?.key === key && lane.webManual === true && statusOf(lane) !== "closed" &&
      !lane.recoveryPending && !lane.launchUnconfirmed && typeof lane.task === "number" && Number.isSafeInteger(lane.task) &&
      lane.task > 0 ? lane : undefined;
  }

  private async current(route: Route): Promise<Lane | undefined> {
    const { lane, machine } = route;
    const fresh = await this.eligible(lane.key);
    return fresh && runnerOf(fresh) === runnerOf(lane) && this.machine(fresh) === machine &&
      fresh.task === lane.task && fresh.manualRequest === lane.manualRequest && fresh.openedAt === lane.openedAt &&
      fresh.pane === lane.pane ? fresh : undefined;
  }

  private machine(lane: Lane): string | undefined {
    const runner = runnerOf(lane);
    return runner === LOCAL_RUNNER ? undefined : this.deps.hcMachine(runner);
  }

  private async open(request: Extract<LaneTerminalRequest, { op: "attach" | "check" }>): Promise<LaneTerminalReply> {
    const lane = await this.eligible(request.laneKey);
    if (!lane) return refuse("not-eligible", "The lane is not open for manual control");
    const machine = this.machine(lane);
    if (runnerOf(lane) !== LOCAL_RUNNER && (!machine || !/^[\w.-]+$/.test(machine) || machine === "." || machine === ".."))
      return unavailable();
    if (this.closed) return unavailable();
    if (this.byLane.has(lane.key)) return refuse("busy", "The lane already has a terminal writer");
    const route = { lane, machine };
    if (request.op === "check") {
      const attested = await this.deps.ops.webTerminal(lane);
      const hc = await this.connectVerified(route, attested);
      hc.connection.close();
      if (this.closed) return unavailable();
      if (this.byLane.has(lane.key)) return refuse("busy", "The lane already has a terminal writer");
      return { ok: true, gen: attested.gen };
    }
    if (!validSize(request.cols) || !validSize(request.rows)) return unavailable();
    if (this.byId.has(request.lease)) return refuse("busy", "The terminal lease is already in use");
    // Reserve before querying or connecting so two attaches cannot fork writers.
    const lease: Lease = { id: request.lease, route, expires: this.deps.now() + ATTACH_TIMEOUT_MS };
    this.byLane.set(lane.key, lease);
    this.byId.set(lease.id, lease);
    lease.pending = setTimeout(() => this.end(lease, "lost"), ATTACH_TIMEOUT_MS);
    try {
      const attested = await this.deps.ops.webTerminal(lane);
      if (attested.gen !== request.gen) return stale();
      if (!this.opening(lease)) return unavailable();
      const { connection, target } = await this.connectVerified(route, attested);
      if (!this.opening(lease)) {
        connection.close();
        return unavailable();
      }
      lease.hc = connection;
      connection.onEnd(() => this.end(lease, "lost"));
      if (!this.opening(lease)) return unavailable();
      const channel = await connection.attach(target, { cols: request.cols, rows: request.rows });
      if (!this.opening(lease)) return unavailable();
      if (!await this.current(route) || !this.opening(lease)) {
        channel.detach();
        return stale();
      }
      channel.resize(request.cols, request.rows);
      const attached: Attached = {
        channel, attested, buffer: new Uint8Array(LANE_TERMINAL_DATA_MAX_BYTES), used: 0, sent: 0, through: 0, seq: 0,
      };
      clearTimeout(lease.pending);
      lease.attached = attached;
      channel.onClose(() => this.end(lease, "lost"));
      // Let the correlated attach reply reach the host before any initial paint.
      attached.start = setTimeout(() => { channel.onData((bytes) => this.receive(lease, attached, bytes)); }, 0);
      this.watch(lease, attached);
      return OK;
    } finally {
      if (!lease.attached) this.end(lease, "lost");
    }
  }

  private async connectVerified(route: Route, identity: WebTerminalAttestation):
      Promise<{ readonly connection: HcTerminalConnection; readonly target: string }> {
    const pane = /^hc:(t\d+)$/.exec(identity.pane)?.[1];
    if (!pane || !await this.current(route)) throw new Error("Lane has no current hc terminal");
    const target = route.machine ? `${route.machine}/${pane}` : pane;
    const hc = await this.deps.connect(route.machine);
    try {
      if (this.closed || !await hc.verify(target, { terminalId: identity.terminalId, laneKey: route.lane.key }) ||
          !await this.current(route)) throw new Error("Could not verify hc terminal");
      return { connection: hc, target };
    } catch (e) {
      hc.close();
      throw e;
    }
  }

  private active(lease: Lease): boolean {
    return this.byId.get(lease.id) === lease;
  }

  private opening(lease: Lease): boolean {
    return this.active(lease) && this.deps.now() < lease.expires;
  }

  private receive(lease: Lease, attached: Attached, bytes: Uint8Array): void {
    if (!this.active(lease)) return;
    if (attached.sent + attached.used + bytes.length - attached.through > LANE_TERMINAL_WINDOW_BYTES) {
      this.end(lease, "overflow");
      return;
    }
    for (let offset = 0; offset < bytes.length;) {
      const count = Math.min(bytes.length - offset, attached.buffer.length - attached.used);
      attached.buffer.set(bytes.subarray(offset, offset + count), attached.used);
      attached.used += count;
      offset += count;
      if (attached.used === attached.buffer.length) this.flush(lease, attached);
    }
    if (attached.used && attached.flush === undefined)
      attached.flush = setTimeout(() => this.flush(lease, attached), PAINT_BATCH_MS);
  }

  private flush(lease: Lease, attached: Attached): void {
    clearTimeout(attached.flush);
    attached.flush = undefined;
    if (!this.active(lease) || !attached.used) return;
    const offset = attached.sent;
    const bytes = attached.buffer.slice(0, attached.used);
    attached.sent += attached.used;
    attached.used = 0;
    this.deps.post({ type: "data", lease: lease.id, offset, bytes });
  }

  private watch(lease: Lease, attached: Attached): void {
    const check = async (): Promise<void> => {
      const lane = await this.current(lease.route);
      if (!this.active(lease)) return;
      if (!lane || !sameTerminal(attached.attested, await this.deps.ops.webTerminal(lane)) || !await this.current(lease.route))
        this.end(lease, "lane");
      else if (this.active(lease)) this.watch(lease, attached);
    };
    attached.recheck = setTimeout(() => { void check().catch(() => this.end(lease, "lane")); }, RECHECK_MS);
  }

  private end(lease: Lease, reason: LaneTerminalCloseReason): void {
    if (!this.active(lease)) return;
    this.byLane.delete(lease.route.lane.key);
    this.byId.delete(lease.id);
    clearTimeout(lease.pending);
    const attached = lease.attached;
    if (attached) {
      clearTimeout(attached.start);
      clearTimeout(attached.flush);
      clearTimeout(attached.recheck);
      try { attached.channel.detach(); } catch { /* hc already lost the channel */ }
    }
    lease.hc?.close();
    if (attached) this.deps.post({ type: "end", lease: lease.id, reason });
  }

  closeAll(): void {
    this.closed = true;
    for (const lease of this.byId.values()) this.end(lease, "lost");
  }
}
