import {
  LANE_TERMINAL_DATA_MAX_BYTES, LANE_TERMINAL_INPUT_MAX_BYTES, LANE_TERMINAL_MAX_SIZE, LANE_TERMINAL_MIN_SIZE,
  LANE_TERMINAL_SCROLLBACK_LINES, LANE_TERMINAL_WINDOW_BYTES, LANE_WATCH_MAX, LANE_WATCH_MAX_PER_LANE,
  LANE_WATCH_SCROLL_MAX_LINES,
  type LaneTerminalCloseReason, type LaneTerminalOutput, type LaneTerminalRefusal,
  type LaneTerminalReply, type LaneTerminalRequest,
} from "../../../../../src/lib/api.ts";
import { runnerOf, type LaneOps, webTerminalGone } from "./lane-ops.ts";
import { statusOf, takeoverReleased, type Lane, type Registry } from "./registry.ts";
import { watchRunnerScreen } from "./runner-screen-watch.ts";
import type { WebTerminalAttestation } from "./runner/protocol.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import {
  HC_INITIAL_CREDIT, type HcAttachment, type HcObserver, type HcTerminalConnection, type HcWatchControl,
} from "./runtime/hc-terminal.ts";

export type WebTerminalDeps = {
  readonly registry: Registry;
  readonly ops: LaneOps;
  readonly hcMachine: (runner: string) => string | undefined;
  readonly connect: (machine: string | undefined) => Promise<HcTerminalConnection>;
  readonly post: (output: LaneTerminalOutput) => void;
  readonly laneEnded: (laneKey: string, task: number) => Promise<boolean>;
  readonly now: () => number;
  // Where the takeover start and release lines go (the supervisor log by default).
  readonly log?: (line: string) => void;
  // How often a watch of a runner without an hc machine mapping reads its screen.
  readonly screenPollMs?: number;
};

type Mode = "writer" | "watch";
type Size = { readonly cols: number; readonly rows: number };
type Route = { readonly lane: Lane; readonly machine: string | undefined; readonly mode: Mode };
type Terminal =
  | { readonly mode: "writer"; readonly channel: HcAttachment; readonly attested: WebTerminalAttestation }
  | { readonly mode: "watch"; readonly channel: HcObserver };
// What an hc watch knows of the pane from its output: whether it shows the alternate screen (`tail` holds the end of
// the output seen so far, so a switch split across chunks still counts) and its size, from hc's size notifications.
type Screen = { alternate: boolean; tail: string; size?: Size };
// The channel per lane that sizes the pane to its watches' latest room and turns the wheel for them while the lane has
// no writer, at `size`, the size it last gave the pane. It is opened by a watch's first fit, or kept from a writer that
// let go while the lane was watched, so the pane does not fall back to hc's headless size once the writer detaches.
type Control = { route: Route; size: Size; hc: HcTerminalConnection; channel: HcWatchControl };
// The size the lane's watch `lease` last asked for: the pane is fitted to the latest room only.
type Room = { lease: Lease; size: Size };
type Attached = {
  readonly terminal: Terminal;
  size: Size;
  // Set for watches attached over hc; runner-polled watches cannot scroll.
  readonly screen?: Screen;
  readonly buffer: Uint8Array;
  // hc output, in order, that the browser's window has no room for yet.
  readonly backlog: (Uint8Array | Size)[];
  received: number;
  used: number;
  sent: number;
  posted: number;
  // When the writer last wrote input.
  input: number;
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
  // A writer on a lane that is not web-manual: the write of its Lane.ownerTakeover, which its release waits behind.
  takeover?: Promise<unknown>;
};

// A lease posts at most ~60 data events per second: the first output after an idle gap goes out at once.
const FRAME_MS = 16;
// For ECHO_WINDOW_MS after the writer's last input, partial output waits at most ECHO_FRAME_MS after the previous post
// instead of FRAME_MS, so an echo is not held behind streaming output; at most ~ECHO_WINDOW_MS/ECHO_FRAME_MS extra
// posts follow a key.
const ECHO_WINDOW_MS = 32;
const ECHO_FRAME_MS = 1;
const WATCH_RESIZE_SETTLE_MS = 50;
const RECHECK_MS = 5000;
const SCREEN_TAIL_CHARS = 64;
// Alternate screen switches (DECSET/DECRST 1049, 1047 and 47) and a full reset, which leaves it.
const SCREEN_SWITCH = /\x1b(?:\[\?([0-9;]*)([hl])|c)/g;
const latin1 = new TextDecoder("latin1");
// A timed-out host request must not acquire a lease after the caller has left.
const ATTACH_TIMEOUT_MS = 18_000;
const OK = { ok: true } as const;
const refuse = (code: LaneTerminalRefusal, detail: string): LaneTerminalReply => ({ ok: false, code, detail });
const unavailable = () => refuse("unavailable", "The terminal could not be verified or reached");
const stale = () => refuse("stale", "The lane or terminal lease changed");
const validSize = (value: number): boolean =>
  Number.isInteger(value) && value >= LANE_TERMINAL_MIN_SIZE && value <= LANE_TERMINAL_MAX_SIZE;
const sameSize = (a: Size, b: Size): boolean => a.cols === b.cols && a.rows === b.rows;
const trackScreen = (screen: Screen, bytes: Uint8Array): void => {
  const text = screen.tail + latin1.decode(bytes);
  // The tail only repeats switches already applied, in order, so the last match is always the latest switch.
  for (const [, params, set] of text.matchAll(SCREEN_SWITCH)) {
    if (params === undefined) screen.alternate = false;
    else if (params.split(";").some((param) => param === "1049" || param === "1047" || param === "47"))
      screen.alternate = set === "h";
  }
  screen.tail = text.slice(-SCREEN_TAIL_CHARS);
};
const sameTerminal = (a: WebTerminalAttestation, b: WebTerminalAttestation): boolean =>
  a.gen === b.gen && a.pane === b.pane && a.terminalId === b.terminalId;
const hcPane = (pane: string | undefined): string | undefined => /^hc:(t[0-9a-z]+)$/.exec(pane ?? "")?.[1];
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

/**
 * Clears every Lane.ownerTakeover left in the registry: no web terminal lease survives a supervisor worker restart, so
 * each one is stale when the worker starts. Returns the keys released.
 */
export const clearOwnerTakeovers = async (registry: Registry, now: number): Promise<string[]> => {
  const released: string[] = [];
  for (const lane of await registry.open()) {
    if (!lane.ownerTakeover) continue;
    await registry.patch(lane.key, (fresh) => (fresh.ownerTakeover ? takeoverReleased(fresh, now) : undefined));
    released.push(lane.key);
  }
  return released;
};

// hc starts with more credit than the browser window and is granted only
// what the browser confirmed, so it may send this much before `through`.
const hcAllowance = (through: number): number => Math.max(HC_INITIAL_CREDIT, through + LANE_TERMINAL_WINDOW_BYTES);

export class WebTerminals {
  private readonly byLane = new Map<string, Lease>();
  private readonly byId = new Map<string, Lease>();
  private readonly watchers = new Map<string, Lease>();
  private readonly checkingLanes = new Map<string, Promise<boolean>>();
  private readonly controls = new Map<string, Control>();
  private readonly openingControls = new Map<string, Promise<void>>();
  private readonly rooms = new Map<string, Room>();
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
    // Only a writer types and only a watch scrolls; both resize, a watch only while the lane has no writer.
    if ((request.op === "input" && terminal.mode !== "writer") ||
        (request.op === "scroll" && terminal.mode !== "watch"))
      return stale();
    // A watch's resize in sequence becomes the lane's latest room at once, before the lane is checked, so a room that
    // changed earlier and is still being fitted no longer wins.
    const room = request.op === "resize" && terminal.mode === "watch" && attached.screen &&
      request.seq === attached.seq + 1 && validSize(request.cols) && validSize(request.rows)
      ? this.roomChange(lease, request) : undefined;
    try {
      if (!await this.current(lease.route)) {
        this.end(lease, "lane");
        return stale();
      }
      if (!this.active(lease) || lease.checkingEnd) return stale();
      if (request.op === "scroll") return await this.scroll(lease, attached, request.lines);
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
      if (request.seq === attached.seq && attached.seq > 0) return OK;
      if (!Number.isSafeInteger(request.seq) || request.seq !== attached.seq + 1) {
        this.end(lease, "closed");
        return refuse("sequence", "Terminal action is out of sequence");
      }
      if (request.op === "input") {
        if (!(request.bytes instanceof Uint8Array) || request.bytes.length > LANE_TERMINAL_INPUT_MAX_BYTES) return unavailable();
        if (terminal.mode !== "writer") return stale();
        terminal.channel.write(request.bytes);
        attached.input = this.deps.now();
        if (attached.used && attached.flush !== undefined) {
          clearTimeout(attached.flush);
          attached.flush = undefined;
          this.pump(lease, attached);
        }
      } else {
        if (!validSize(request.cols) || !validSize(request.rows)) return unavailable();
        if (terminal.mode === "watch") {
          attached.seq = request.seq;
          if (room) await this.fit(room);
          return OK;
        }
        attached.size = { cols: request.cols, rows: request.rows };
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
    // Any other lane with an hc terminal can be taken over by the owner (Lane.ownerTakeover); never a review lane.
    if (lane.webManual !== true) return !lane.review && hcPane(lane.pane) ? lane : undefined;
    return typeof lane.task === "number" && Number.isSafeInteger(lane.task) && lane.task > 0 ? lane : undefined;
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
    if (!lane) {
      return refuse("not-eligible", mode === "watch" ? "The lane has no open hc terminal; watch it again once it shows a terminal"
        : "The lane is not open for manual control (closed, a review lane, recovering, or without an hc terminal); try again once it shows a terminal");
    }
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
      this.rooms.delete(lane.key);
      this.byLane.set(lane.key, lease);
      this.byId.set(lease.id, lease);
    }
    lease.pending = setTimeout(() => this.end(lease, "lost"), ATTACH_TIMEOUT_MS);
    try {
      const size = { cols: request.cols, rows: request.rows };
      const room = mode === "watch" && !polled ? this.roomChange(lease, size) : undefined;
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
        if (attested) await this.openingControls.get(lane.key)?.catch(() => undefined);
        if (!this.opening(lease)) return unavailable();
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
      // The owner's writer on a lane that is not web-manual takes it over: recorded before any input is accepted, so
      // every automatic input path leaves the lane alone from here on.
      if (terminal.mode === "writer" && !lane.webManual) {
        await this.takeover(lease);
        if (!this.opening(lease)) {
          channel.detach();
          return unavailable();
        }
      }
      if (terminal.mode === "writer") {
        terminal.channel.resize(request.cols, request.rows);
        this.closeControl(lane.key);
      } else if (room) {
        await this.fit(room);
        if (!this.opening(lease)) return stale();
      }
      const attached: Attached = {
        terminal, size, buffer: new Uint8Array(LANE_TERMINAL_DATA_MAX_BYTES), backlog: [], received: 0, used: 0, sent: 0,
        posted: -Infinity, input: -Infinity, through: 0, seq: 0,
        ...(terminal.mode === "watch" && !polled ? { screen: { alternate: false, tail: "", size: terminal.channel.size } } : {}),
      };
      clearTimeout(lease.pending);
      lease.attached = attached;
      channel.onClose(() => { void this.channelEnded(lease); });
      // Let the correlated attach reply reach the host before any initial paint.
      attached.start = setTimeout(() => {
        if (terminal.mode === "watch") {
          // A size waits behind the backlogged output it follows.
          const postSize = (size: Size): void => {
            if (attached.screen) attached.screen.size = size;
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

  private takeover(lease: Lease): Promise<unknown> {
    const key = lease.route.lane.key;
    const ownerTakeover = { since: new Date(this.deps.now()).toISOString(), lease: lease.id };
    const write = this.deps.registry.patch(key, (fresh) => (statusOf(fresh) === "closed" ? undefined : { ownerTakeover }));
    lease.takeover = write.then(() => this.log(`LANE_OWNER_TAKEOVER ${key} lease=${lease.id}: the owner writes in its web terminal; automatic input waits until the owner releases it`));
    return lease.takeover;
  }

  // Clears the lane's takeover once its write settled, only while it is still this lease's.
  private release(lease: Lease, reason: LaneTerminalCloseReason): void {
    const written = lease.takeover;
    if (!written) return;
    lease.takeover = undefined;
    const key = lease.route.lane.key;
    void written.catch(() => undefined)
      .then(() => this.deps.registry.patch(key, (fresh) => (fresh.ownerTakeover?.lease === lease.id ? takeoverReleased(fresh, this.deps.now()) : undefined)))
      .then(
        () => this.log(`LANE_OWNER_RELEASED ${key} lease=${lease.id} (${reason}): automatic input resumes`),
        (e: unknown) => this.log(`LANE_OWNER_RELEASE_FAILED ${key} lease=${lease.id}: ${errorText(e)}; restart the supervisor to clear the takeover`),
      );
  }

  private log(line: string): void {
    (this.deps.log ?? ((text: string) => { console.error(text); }))(line);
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
    if (attached.screen) trackScreen(attached.screen, bytes);
    attached.backlog.push(Uint8Array.from(bytes));
    this.pump(lease, attached);
  }

  // Makes `size` the latest room of `lease`'s lane and returns it, unless a writer holds the lane, which keeps the
  // pane at its own size: the watch's resize is then ignored, not kept for later.
  private roomChange(lease: Lease, size: Size): Room | undefined {
    const key = lease.route.lane.key;
    if (this.byLane.has(key)) return;
    const room = { lease, size: { cols: size.cols, rows: size.rows } };
    this.rooms.set(key, room);
    return room;
  }

  // Fits the lane's pane to `room` once rooms stopped changing for a moment, through the lane's control, which the
  // first fit opens (after the one already opening). A room that a later one replaced, or whose watch ended, stops at
  // each wait, so it never wins over a slow verify or attach, and a writer reserved meanwhile cancels the resize.
  private async fit(room: Room): Promise<void> {
    const { lease, size } = room, key = lease.route.lane.key;
    const latest = () => this.rooms.get(key) === room && this.active(lease);
    await new Promise<void>((resolve) => setTimeout(resolve, WATCH_RESIZE_SETTLE_MS));
    if (!latest()) return;
    await this.openingControls.get(key);
    if (!latest()) return;
    const control = this.controls.get(key);
    if (control && this.samePane(control.route, lease.route)) {
      if (!sameSize(control.size, size)) control.channel.resize(size.cols, size.rows);
      control.size = size;
      return;
    }
    this.closeControl(key);
    const open = async () => {
      const { connection, target } = await this.connectVerified(lease.route);
      try {
        if (!latest()) return;
        const channel = await connection.attachWatchControl(target, size);
        if (!this.active(lease) || this.closed) return;
        this.keepControl({ route: lease.route, size, hc: connection, channel });
      } finally {
        if (this.controls.get(key)?.hc !== connection) connection.close();
      }
    };
    const opening = open();
    this.openingControls.set(key, opening);
    try { await opening; } finally { this.openingControls.delete(key); }
  }

  // Whether two routes reach the same hc pane: the same pane on the same runner and machine.
  private samePane(a: Route, b: Route): boolean {
    return a.lane.pane === b.lane.pane && runnerOf(a.lane) === runnerOf(b.lane) && a.machine === b.machine;
  }

  // Makes `control` its lane's control until it is closed, its channel closes, or its connection ends.
  private keepControl(control: Control): void {
    const key = control.route.lane.key;
    this.controls.set(key, control);
    const closed = () => { if (this.controls.get(key) === control) this.closeControl(key); };
    control.channel.onClose(closed);
    control.hc.onEnd(closed);
  }

  // Closes the lane's control, if it has one, with its connection.
  private closeControl(key: string): void {
    const control = this.controls.get(key);
    if (!control) return;
    this.controls.delete(key);
    control.hc.close();
  }

  // Turns the wheel `|lines|` steps for an hc watch whose pane shows the alternate screen, where fullscreen agents
  // scroll their transcript. A lane's manual writer, when attached, writes the wheel reports; otherwise the lane's
  // control does, and a scroll before a fit opened it is refused as busy. Failures are answered here: they say nothing
  // about the watch's own channel.
  private async scroll(lease: Lease, attached: Attached, lines: number): Promise<LaneTerminalReply> {
    if (!Number.isSafeInteger(lines) || lines === 0 || Math.abs(lines) > LANE_WATCH_SCROLL_MAX_LINES) return unavailable();
    const { screen } = attached;
    if (!screen) return refuse("not-eligible", "The watch has no hc terminal");
    if (!screen.alternate) return refuse("not-eligible", "The terminal is not on the alternate screen");
    const size = screen.size;
    if (!size) return refuse("not-eligible", "The terminal size is unknown");
    const direction = lines < 0 ? "up" : "down";
    const count = Math.abs(lines);
    const key = lease.route.lane.key;
    const writer = this.byLane.get(key);
    const writerTerminal = writer?.checkingEnd ? undefined : writer?.attached?.terminal;
    if (writerTerminal?.mode === "writer") {
      try { writerTerminal.channel.wheel(direction, count); } catch { return unavailable(); }
      return OK;
    }
    const control = this.controls.get(key);
    if (writer || !control || !this.samePane(control.route, lease.route)) return refuse("busy", "The watch control is not ready");
    try { control.channel.wheel(direction, count); } catch { return unavailable(); }
    return OK;
  }

  // Moves backlogged output into the browser's window, in order, posting full
  // chunks at once and the rest at most once a frame (ECHO_FRAME_MS shortly after the writer's input).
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
    const frame = this.deps.now() - attached.input < ECHO_WINDOW_MS ? ECHO_FRAME_MS : FRAME_MS;
    const wait = attached.posted + frame - this.deps.now();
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
    this.closeControl(key);
  }

  private end(lease: Lease, reason: LaneTerminalCloseReason): void {
    if (!this.active(lease)) return;
    if (lease.route.mode === "watch") {
      this.watchers.delete(lease.id);
      if (this.rooms.get(lease.route.lane.key)?.lease === lease) this.rooms.delete(lease.route.lane.key);
      const key = lease.route.lane.key;
      if (![...this.watchers.values()].some((watcher) => watcher.route.lane.key === key)) this.closeControl(key);
    } else {
      this.byLane.delete(lease.route.lane.key);
      this.byId.delete(lease.id);
    }
    clearTimeout(lease.pending);
    const attached = lease.attached;
    if (attached) {
      clearTimeout(attached.start);
      clearTimeout(attached.flush);
      clearTimeout(attached.recheck);
      const { terminal } = attached;
      // A writer that lets go of a watched pane stays attached as the lane's control, crediting the output it no longer
      // forwards, so the pane keeps the writer's size rather than falling back to an older one or hc's headless size.
      const watched = [...this.watchers.values()].some((watcher) =>
        watcher.route.lane.key === lease.route.lane.key && this.samePane(watcher.route, lease.route));
      if (terminal.mode === "writer" && lease.hc && reason === "closed" && !this.closed && watched) {
        const { channel } = terminal;
        channel.onData(bytes => channel.credit(bytes.length));
        if (attached.received > attached.through) channel.credit(attached.received - attached.through);
        const { wheel, resize, detach, onClose } = channel;
        this.keepControl({ route: lease.route, size: attached.size, hc: lease.hc, channel: { wheel, resize, detach, onClose } });
        lease.hc = undefined;
        lease.attached = undefined;
      } else try { attached.terminal.channel.detach(); } catch { /* hc already lost the channel */ }
    }
    lease.hc?.close();
    this.release(lease, reason);
    if (attached) this.deps.post({ type: "end", lease: lease.id, reason });
  }

  closeAll(): void {
    this.closed = true;
    for (const lease of this.byId.values()) this.end(lease, "lost");
    for (const lease of this.watchers.values()) this.end(lease, "lost");
    for (const key of [...this.controls.keys()]) this.closeControl(key);
  }
}
