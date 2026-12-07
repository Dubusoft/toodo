import {
  LANE_TERMINAL_DATA_MAX_BYTES, LANE_TERMINAL_INPUT_MAX_BYTES, LANE_TERMINAL_MAX_SIZE, LANE_TERMINAL_MIN_SIZE,
  LANE_TERMINAL_SCROLLBACK_LINES, LANE_TERMINAL_WINDOW_BYTES, LANE_WATCH_MAX, LANE_WATCH_MAX_PER_LANE,
  type LaneTerminalCloseReason, type LaneTerminalOutput, type LaneTerminalRefusal,
  type LaneTerminalReply, type LaneTerminalRequest,
} from "../../../../../src/lib/api.ts";
import { runnerOf, type LaneOps, webTerminalGone } from "./lane-ops.ts";
import { statusOf, type Lane, type Registry } from "./registry.ts";
import { watchRunnerScreen } from "./runner-screen-watch.ts";
import type { WebTerminalAttestation } from "./runner/protocol.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { HC_INITIAL_CREDIT, type HcAttachment, type HcObserver, type HcTerminalConnection } from "./runtime/hc-terminal.ts";

export type WebTerminalDeps = {
  readonly registry: Registry;
  readonly ops: LaneOps;
  readonly hcMachine: (runner: string) => string | undefined;
  readonly connect: (machine: string | undefined) => Promise<HcTerminalConnection>;
  readonly post: (output: LaneTerminalOutput) => void;
  readonly laneEnded: (laneKey: string, task: number) => Promise<boolean>;
  readonly now: () => number;
  // How often a watch of a runner without an hc machine mapping reads its screen.
  readonly screenPollMs?: number;
};

type Mode = "writer" | "watch";
type Size = { readonly cols: number; readonly rows: number };
type Route = { readonly lane: Lane; readonly machine: string | undefined; readonly mode: Mode };
type Terminal =
  | { readonly mode: "writer"; readonly channel: HcAttachment; readonly attested: WebTerminalAttestation }
  | { readonly mode: "watch"; readonly channel: HcObserver };
type Attached = {
  readonly terminal: Terminal;
  readonly buffer: Uint8Array;
  // hc output, in order, that the browser's window has no room for yet.
  readonly backlog: (Uint8Array | Size)[];
  received: number;
  used: number;
  sent: number;
  posted: number;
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
  checkingEnd?: true;
};

// A lease posts at most ~60 data events per second: the first output after an idle gap goes out at once.
const FRAME_MS = 16;
const RECHECK_MS = 5000;
// A timed-out host request must not acquire a lease after the caller has left.
const ATTACH_TIMEOUT_MS = 18_000;
const OK = { ok: true } as const;
const refuse = (code: LaneTerminalRefusal, detail: string): LaneTerminalReply => ({ ok: false, code, detail });
const unavailable = () => refuse("unavailable", "The terminal could not be verified or reached");
const stale = () => refuse("stale", "The lane or terminal lease changed");
const validSize = (value: number): boolean =>
  Number.isInteger(value) && value >= LANE_TERMINAL_MIN_SIZE && value <= LANE_TERMINAL_MAX_SIZE;
const sameTerminal = (a: WebTerminalAttestation, b: WebTerminalAttestation): boolean =>
  a.gen === b.gen && a.pane === b.pane && a.terminalId === b.terminalId;
const hcPane = (pane: string | undefined): string | undefined => /^hc:(t[0-9a-z]+)$/.exec(pane ?? "")?.[1];
// hc starts with more credit than the browser window and is granted only
// what the browser confirmed, so it may send this much before `through`.
const hcAllowance = (through: number): number => Math.max(HC_INITIAL_CREDIT, through + LANE_TERMINAL_WINDOW_BYTES);

export class WebTerminals {
  private readonly byLane = new Map<string, Lease>();
  private readonly byId = new Map<string, Lease>();
  private readonly watchers = new Map<string, Lease>();
  private readonly checkingLanes = new Map<string, Promise<boolean>>();
  private closed = false;

  constructor(private readonly deps: WebTerminalDeps) {}

  async handle(request: LaneTerminalRequest): Promise<LaneTerminalReply> {
    if (this.closed) return unavailable();
    if (request.op === "attach" || request.op === "check" || request.op === "watch") {
      try { return await this.open(request); } catch { return unavailable(); }
    }
    const lease = this.byId.get(request.lease) ?? this.watchers.get(request.lease);
    if (!lease) return stale();
    if (request.op === "close") {
      this.end(lease, "closed");
      return OK;
    }
    const attached = lease.attached;
    if (!attached || lease.checkingEnd) return stale();
    const { terminal } = attached;
    if (terminal.mode === "watch" && request.op !== "credit") return stale();
    try {
      if (!await this.current(lease.route)) {
        this.end(lease, "lane");
        return stale();
      }
      if (!this.active(lease) || lease.checkingEnd) return stale();
      if (request.op === "credit") {
        if (!Number.isSafeInteger(request.through) || request.through < 0 || request.through > attached.sent)
          return refuse("sequence", "Credit exceeds sent output");
        if (request.through > attached.through) {
          // Spend hc's initial credit first; never grant fresh credit for unacknowledged output.
          const delta = hcAllowance(request.through) - hcAllowance(attached.through);
          if (delta) terminal.channel.credit(delta);
          attached.through = request.through;
          this.pump(lease, attached);
        }
        return OK;
      }
      if (terminal.mode !== "writer") return stale();
      if (request.seq === attached.seq && attached.seq > 0) return OK;
      if (!Number.isSafeInteger(request.seq) || request.seq !== attached.seq + 1) {
        this.end(lease, "closed");
        return refuse("sequence", "Terminal action is out of sequence");
      }
      if (request.op === "input") {
        if (!(request.bytes instanceof Uint8Array) || request.bytes.length > LANE_TERMINAL_INPUT_MAX_BYTES) return unavailable();
        terminal.channel.write(request.bytes);
      } else {
        if (!validSize(request.cols) || !validSize(request.rows)) return unavailable();
        terminal.channel.resize(request.cols, request.rows);
      }
      attached.seq = request.seq;
      return OK;
    } catch {
      await this.channelEnded(lease);
      return unavailable();
    }
  }

  private async eligible(key: string, mode: Mode): Promise<Lane | undefined> {
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) return undefined;
    const lane = await this.deps.registry.read(key);
    if (lane?.key !== key || statusOf(lane) === "closed" || lane.recoveryPending || lane.launchUnconfirmed)
      return undefined;
    if (mode === "watch") return hcPane(lane.pane) ? lane : undefined;
    return lane.webManual === true && typeof lane.task === "number" && Number.isSafeInteger(lane.task) &&
      lane.task > 0 ? lane : undefined;
  }

  private async current(route: Route): Promise<Lane | undefined> {
    const { lane, machine, mode } = route;
    const fresh = await this.eligible(lane.key, mode);
    if (!fresh || runnerOf(fresh) !== runnerOf(lane) || this.machine(fresh) !== machine || fresh.pane !== lane.pane)
      return undefined;
    return mode === "watch" || (fresh.task === lane.task && fresh.manualRequest === lane.manualRequest &&
      fresh.openedAt === lane.openedAt) ? fresh : undefined;
  }

  private machine(lane: Lane): string | undefined {
    const runner = runnerOf(lane);
    return runner === LOCAL_RUNNER ? undefined : this.deps.hcMachine(runner);
  }

  private async open(request: Extract<LaneTerminalRequest, { op: "attach" | "check" | "watch" }>): Promise<LaneTerminalReply> {
    const mode = request.op === "watch" ? "watch" : "writer";
    const lane = await this.eligible(request.laneKey, mode);
    if (!lane) return refuse("not-eligible", mode === "watch" ? "The lane has no open hc terminal" : "The lane is not open for manual control");
    const machine = this.machine(lane);
    // A runner not added to this host's hc (no hc-machines.ts entry) cannot be attached over hc: it is watched through
    // its runner's screen reads instead.
    const polled = mode === "watch" && runnerOf(lane) !== LOCAL_RUNNER && machine === undefined;
    if (runnerOf(lane) !== LOCAL_RUNNER && !polled && (!machine || !/^[\w.-]+$/.test(machine) || machine === "." || machine === ".."))
      return unavailable();
    if (this.closed) return unavailable();
    if (mode === "writer" && this.byLane.has(lane.key)) return refuse("busy", "The lane already has a terminal writer");
    const route: Route = { lane, machine, mode };
    if (request.op === "check") {
      const attested = await this.deps.ops.webTerminal(lane);
      const hc = await this.connectVerified(route, attested);
      hc.connection.close();
      if (this.closed) return unavailable();
      if (this.byLane.has(lane.key)) return refuse("busy", "The lane already has a terminal writer");
      return { ok: true, gen: attested.gen };
    }
    if (!validSize(request.cols) || !validSize(request.rows)) return unavailable();
    if (this.byId.has(request.lease) || this.watchers.has(request.lease))
      return refuse("busy", "The terminal lease is already in use");
    if (mode === "watch" && (this.watchers.size >= LANE_WATCH_MAX ||
        [...this.watchers.values()].filter((lease) => lease.route.lane.key === lane.key).length >= LANE_WATCH_MAX_PER_LANE))
      return refuse("busy", "Too many terminal watchers");
    // Reserve before querying or connecting so concurrent opens count against their respective limits.
    const lease: Lease = { id: request.lease, route, expires: this.deps.now() + ATTACH_TIMEOUT_MS };
    if (mode === "watch") this.watchers.set(lease.id, lease);
    else {
      this.byLane.set(lane.key, lease);
      this.byId.set(lease.id, lease);
    }
    lease.pending = setTimeout(() => this.end(lease, "lost"), ATTACH_TIMEOUT_MS);
    try {
      const size = { cols: request.cols, rows: request.rows };
      let terminal: Terminal;
      if (polled) {
        terminal = { mode: "watch", channel: await watchRunnerScreen(this.deps.ops, lane, size, this.deps.screenPollMs) };
      } else {
        const attested = request.op === "attach" ? await this.deps.ops.webTerminal(lane) : undefined;
        if (request.op === "attach" && attested?.gen !== request.gen) return stale();
        if (!this.opening(lease)) return unavailable();
        const { connection, target } = await this.connectVerified(route, attested);
        if (!this.opening(lease)) {
          connection.close();
          return unavailable();
        }
        lease.hc = connection;
        connection.onEnd(() => { void this.channelEnded(lease); });
        if (!this.opening(lease)) return unavailable();
        const history = LANE_TERMINAL_SCROLLBACK_LINES;
        terminal = attested
          ? { mode: "writer", attested, channel: await connection.attach(target, size, { history }) }
          : { mode: "watch", channel: await connection.attach(target, size, { history, observe: true }) };
      }
      const { channel } = terminal;
      if (!this.opening(lease)) {
        channel.detach();
        return unavailable();
      }
      if (!await this.current(route) || !this.opening(lease)) {
        channel.detach();
        return stale();
      }
      if (terminal.mode === "writer") terminal.channel.resize(request.cols, request.rows);
      const attached: Attached = {
        terminal, buffer: new Uint8Array(LANE_TERMINAL_DATA_MAX_BYTES), backlog: [], received: 0, used: 0, sent: 0,
        posted: -Infinity, through: 0, seq: 0,
      };
      clearTimeout(lease.pending);
      lease.attached = attached;
      channel.onClose(() => { void this.channelEnded(lease); });
      // Let the correlated attach reply reach the host before any initial paint.
      attached.start = setTimeout(() => {
        if (terminal.mode === "watch") {
          // A size waits behind the backlogged output it follows.
          const postSize = (size: Size): void => {
            attached.backlog.push(size);
            this.pump(lease, attached);
          };
          if (terminal.channel.size) postSize(terminal.channel.size);
          terminal.channel.onResize(postSize);
        }
        if (this.active(lease)) channel.onData((bytes) => this.receive(lease, attached, bytes));
      }, 0);
      this.recheck(lease, attached);
      return OK;
    } finally {
      if (!lease.attached && !lease.checkingEnd) this.end(lease, "lost");
    }
  }

  private async connectVerified(route: Route, identity?: WebTerminalAttestation):
      Promise<{ readonly connection: HcTerminalConnection; readonly target: string }> {
    const pane = hcPane(identity ? identity.pane : route.lane.pane);
    if (!pane || !await this.current(route)) throw new Error("Lane has no current hc terminal");
    const target = route.machine ? `${route.machine}/${pane}` : pane;
    const hc = await this.deps.connect(route.machine);
    try {
      if (this.closed) throw new Error("Web terminals are closed");
      const laneKey = route.lane.key;
      const verified = identity ? await hc.verify(target, { terminalId: identity.terminalId, laneKey })
        : await hc.verifyLabel(target, laneKey);
      if (!verified || !await this.current(route)) throw new Error("Could not verify hc terminal");
      return { connection: hc, target };
    } catch (e) {
      hc.close();
      throw e;
    }
  }

  private active(lease: Lease): boolean {
    return (lease.route.mode === "watch" ? this.watchers : this.byId).get(lease.id) === lease;
  }

  private opening(lease: Lease): boolean {
    return this.active(lease) && !lease.checkingEnd && this.deps.now() < lease.expires;
  }

  private receive(lease: Lease, attached: Attached, bytes: Uint8Array): void {
    if (!this.active(lease)) return;
    // Only output beyond what hc was allowed to send ends the lease; the rest
    // (a first paint with history can exceed the browser window) waits here.
    if (attached.received + bytes.length > hcAllowance(attached.through)) {
      this.end(lease, "overflow");
      return;
    }
    attached.received += bytes.length;
    attached.backlog.push(Uint8Array.from(bytes));
    this.pump(lease, attached);
  }

  // Moves backlogged output into the browser's window, in order, posting full
  // chunks at once and the rest at most once a frame.
  private pump(lease: Lease, attached: Attached): void {
    const { backlog, buffer } = attached;
    for (let item = backlog[0]; item && this.active(lease); item = backlog[0]) {
      if (!(item instanceof Uint8Array)) {
        // Bytes for the old dimensions must not be batched with the replacement paint.
        this.flush(lease, attached);
        backlog.shift();
        if (this.active(lease)) this.deps.post({ type: "size", lease: lease.id, cols: item.cols, rows: item.rows });
        continue;
      }
      const room = attached.through + LANE_TERMINAL_WINDOW_BYTES - attached.sent - attached.used;
      if (room <= 0) break;
      const count = Math.min(item.length, room, buffer.length - attached.used);
      buffer.set(item.subarray(0, count), attached.used);
      attached.used += count;
      if (count === item.length) backlog.shift();
      else backlog[0] = item.subarray(count);
      if (attached.used === buffer.length) this.flush(lease, attached);
    }
    if (!this.active(lease) || !attached.used || attached.flush !== undefined) return;
    const wait = attached.posted + FRAME_MS - this.deps.now();
    if (wait <= 0) this.flush(lease, attached);
    else attached.flush = setTimeout(() => this.flush(lease, attached), wait);
  }

  private flush(lease: Lease, attached: Attached): void {
    clearTimeout(attached.flush);
    attached.flush = undefined;
    if (!this.active(lease) || !attached.used) return;
    const offset = attached.sent;
    const bytes = attached.buffer.slice(0, attached.used);
    attached.sent += attached.used;
    attached.used = 0;
    attached.posted = this.deps.now();
    this.deps.post({ type: "data", lease: lease.id, offset, bytes });
  }

  private recheck(lease: Lease, attached: Attached): void {
    const check = async (): Promise<void> => {
      const lane = await this.current(lease.route);
      if (!this.active(lease) || lease.checkingEnd) return;
      const { terminal } = attached;
      const current = lane && (terminal.mode === "watch" ||
        (sameTerminal(terminal.attested, await this.deps.ops.webTerminal(lane)) && await this.current(lease.route)));
      if (!this.active(lease) || lease.checkingEnd) return;
      if (!current)
        this.end(lease, "lane");
      else if (this.active(lease)) this.recheck(lease, attached);
    };
    attached.recheck = setTimeout(() => { void check().catch((e: unknown) => {
      if (webTerminalGone(e, lease.route.lane.key)) return this.channelEnded(lease, "lane");
      if (!lease.checkingEnd) this.end(lease, "lane");
    }); }, RECHECK_MS);
  }

  private async channelEnded(lease: Lease, fallback: "lost" | "lane" = "lost"): Promise<void> {
    if (!this.active(lease) || lease.checkingEnd) return;
    const { key, task, webManual, pane } = lease.route.lane;
    if (!webManual || task === undefined || !pane) {
      this.end(lease, fallback);
      return;
    }
    lease.checkingEnd = true;
    let checking = this.checkingLanes.get(key);
    if (!checking) {
      checking = (async () => {
        const lane = await this.current(lease.route);
        if (!lane) return false;
        try { await this.deps.ops.webTerminal(lane, pane); }
        catch (e) { if (webTerminalGone(e, key)) return this.deps.laneEnded(key, task); }
        return false;
      })().catch(() => false).finally(() => this.checkingLanes.delete(key));
      this.checkingLanes.set(key, checking);
    }
    if (await checking) this.endLane(key);
    else this.end(lease, fallback);
  }

  endLane(key: string): void {
    const writer = this.byLane.get(key);
    if (writer) this.end(writer, "ended");
    for (const watcher of this.watchers.values()) if (watcher.route.lane.key === key) this.end(watcher, "ended");
  }

  private end(lease: Lease, reason: LaneTerminalCloseReason): void {
    if (!this.active(lease)) return;
    if (lease.route.mode === "watch") this.watchers.delete(lease.id);
    else {
      this.byLane.delete(lease.route.lane.key);
      this.byId.delete(lease.id);
    }
    clearTimeout(lease.pending);
    const attached = lease.attached;
    if (attached) {
      clearTimeout(attached.start);
      clearTimeout(attached.flush);
      clearTimeout(attached.recheck);
      try { attached.terminal.channel.detach(); } catch { /* hc already lost the channel */ }
    }
    lease.hc?.close();
    if (attached) this.deps.post({ type: "end", lease: lease.id, reason });
  }

  closeAll(): void {
    this.closed = true;
    for (const lease of this.byId.values()) this.end(lease, "lost");
    for (const lease of this.watchers.values()) this.end(lease, "lost");
  }
}
