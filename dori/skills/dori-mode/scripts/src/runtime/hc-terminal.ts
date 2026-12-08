// One framed hc connection per lease (or per lane watch control): the verified target, attach channel and
// pending paint all die together. Nothing from the browser is an hc RPC, and a scroll from the browser
// reaches hc only as fixed mouse wheel reports, never as bytes the browser chose.
import type { ReadableStreamDefaultReader } from "node:stream/web";

const Kind = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3 } as const;
const HEADER_BYTES = 9;
const MAX_FRAME_BYTES = 1024 * 1024;
const RPC_TIMEOUT_MS = 3000;
export const HC_INITIAL_CREDIT = 256 * 1024;
const MAX_EARLY_BYTES = HC_INITIAL_CREDIT * 2;

type Frame = { readonly channel: number; readonly kind: number; readonly bytes: Uint8Array };
type Size = { readonly cols: number; readonly rows: number };
type Identity = { readonly terminalId: string; readonly laneKey: string };

// SGR mouse wheel reports at the pane's first cell; fullscreen agents scroll their transcript a line per report.
const WHEEL = { up: "\x1b[<64;1;1M", down: "\x1b[<65;1;1M" } as const;
export type WheelDirection = keyof typeof WHEEL;

type HcWheel = {
  // Writes `count` wheel reports toward older (`up`) or newer (`down`) output.
  wheel(direction: WheelDirection, count: number): void;
};

const wheelBytes = (direction: WheelDirection, count: number): Uint8Array => {
  if (!Number.isSafeInteger(count) || count <= 0) throw new HcTerminalError("Invalid wheel count");
  return new TextEncoder().encode(WHEEL[direction].repeat(count));
};

type HcViewer = {
  credit(bytes: number): void;
  detach(): void;
  onData(fn: (bytes: Uint8Array) => void): void;
  onClose(fn: () => void): void;
};

export type HcAttachment = HcViewer & HcWheel & {
  write(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
};

export type HcObserver = HcViewer & {
  readonly size?: Size;
  onResize(fn: (size: Size) => void): void;
};

// A writer attachment of a label-verified terminal that can resize the pane and turn the mouse wheel, and write nothing
// else. The pane's output it receives is discarded and credited back so hc never waits on it.
export type HcWatchControl = HcWheel & {
  resize(cols: number, rows: number): void;
  detach(): void;
  onClose(fn: () => void): void;
};

const sizeBytes = (cols: number, rows: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, cols, true);
  view.setUint16(2, rows, true);
  return bytes;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value } : undefined;

const message = (bytes: Uint8Array) => record(JSON.parse(new TextDecoder().decode(bytes)));

const spawnHc = (hcPath: string, env: Record<string, string | undefined>) =>
  Bun.spawn([hcPath, "connect"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });

const encode = (channel: number, kind: number, bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(HEADER_BYTES + bytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, channel, true);
  view.setUint8(4, kind);
  view.setUint32(5, bytes.length, true);
  out.set(bytes, HEADER_BYTES);
  return out;
};

class HcTerminalError extends Error {}

export class HcTerminalConnection {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;
  private readonly ended = Promise.withResolvers<void>();
  private readonly endHandlers = new Set<() => void>();
  private closed = false;
  private nextId = 1;
  private pending?: { readonly id: number; readonly reply: PromiseWithResolvers<unknown> };
  private verified?: { readonly target: string; readonly laneKey: string; readonly terminalId?: string };
  private attaching = false;
  private channel?: number;
  private early: Frame[] = [];
  private earlyBytes = 0;
  private onFrame?: (frame: Frame) => void;

  private constructor(private readonly proc: ReturnType<typeof spawnHc>) {
    this.reader = proc.stdout.getReader();
  }

  static async open(opts: { hcPath: string; env: Record<string, string | undefined> }): Promise<HcTerminalConnection> {
    const hc = new HcTerminalConnection(spawnHc(opts.hcPath, opts.env));
    try {
      await hc.deadline(hc.hello());
      return hc;
    } catch (e) {
      hc.close();
      throw e;
    }
  }

  private async deadline<T>(operation: Promise<T>): Promise<T> {
    const timer = setTimeout(() => this.close(), RPC_TIMEOUT_MS);
    try {
      return await Promise.race([operation, this.ended.promise.then(() => { throw new HcTerminalError("hc connection ended"); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private send(bytes: Uint8Array | string): void {
    if (this.closed) throw new HcTerminalError("hc connection ended");
    try {
      this.proc.stdin.write(bytes);
      const flushed = this.proc.stdin.flush();
      if (typeof flushed !== "number") void flushed.catch(() => this.close());
    } catch {
      this.close();
      throw new HcTerminalError("hc write failed");
    }
  }

  private async hello(): Promise<void> {
    this.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: 1, framed: true } }) + "\n");
    let head = Buffer.alloc(0);
    for (;;) {
      const { done, value } = await this.reader.read();
      if (done) throw new HcTerminalError("hc closed before hello");
      head = Buffer.concat([head, value]);
      const nl = head.indexOf(10);
      if ((nl < 0 ? head.length : nl) > MAX_FRAME_BYTES) throw new HcTerminalError("Oversize hc hello");
      if (nl < 0) continue;
      const reply = message(head.subarray(0, nl));
      if (reply?.id !== 0 || record(reply.result)?.framed !== true) throw new HcTerminalError("hc did not negotiate framing");
      void this.pump(head.subarray(nl + 1)).then(() => this.close(), () => this.close());
      return;
    }
  }

  private async pump(initial: Uint8Array): Promise<void> {
    let buf = Buffer.from(initial);
    while (!this.closed) {
      let offset = 0;
      while (!this.closed && buf.length - offset >= HEADER_BYTES) {
        const length = buf.readUInt32LE(offset + 5);
        if (length > MAX_FRAME_BYTES) throw new HcTerminalError("Oversize hc frame");
        const end = offset + HEADER_BYTES + length;
        if (end > buf.length) break;
        this.receive({
          channel: buf.readUInt32LE(offset), kind: buf.readUInt8(offset + 4),
          bytes: buf.subarray(offset + HEADER_BYTES, end),
        });
        offset = end;
      }
      if (this.closed) break;
      const { done, value } = await this.reader.read();
      if (done) return;
      buf = Buffer.concat([buf.subarray(offset), value]);
    }
  }

  private receive(frame: Frame): void {
    if (frame.channel === 0) {
      if (frame.kind !== Kind.DATA) throw new HcTerminalError("Invalid hc RPC frame");
      const reply = message(frame.bytes);
      if (this.pending && reply?.id === this.pending.id) {
        if (reply.error || !Object.hasOwn(reply, "result")) this.pending.reply.reject(new HcTerminalError("hc RPC refused"));
        else this.pending.reply.resolve(reply.result);
      }
    } else if (this.channel === frame.channel && this.onFrame) {
      this.onFrame(frame);
    } else if (this.attaching && (frame.kind === Kind.DATA || frame.kind === Kind.CLOSE || frame.kind === Kind.RESIZE)) {
      // The reply and paint can share a read, or paint may appear first.
      this.earlyBytes += HEADER_BYTES + frame.bytes.length;
      if (this.earlyBytes > MAX_EARLY_BYTES) throw new HcTerminalError("Oversize hc opening paint");
      this.early.push({ ...frame, bytes: Uint8Array.from(frame.bytes) });
    }
  }

  private async call(method: "terminal.get" | "terminal.attach", params: Record<string, unknown>): Promise<unknown> {
    if (this.pending) throw new HcTerminalError("An hc RPC is already pending");
    const id = this.nextId++;
    const reply = Promise.withResolvers<unknown>();
    this.pending = { id, reply };
    try {
      this.send(encode(0, Kind.DATA, new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }))));
      return await this.deadline(reply.promise);
    } finally {
      this.pending = undefined;
    }
  }

  private matches(value: unknown, target: string, laneKey: string, terminalId?: string): boolean {
    const terminal = record(value);
    if (!terminal || terminal.address !== target || terminal.state !== "live" ||
        record(terminal.labels)?.["dori.lane"] !== laneKey) return false;
    if (terminalId === undefined) return true;
    if (typeof terminal.created_ms !== "number" || !Number.isSafeInteger(terminal.created_ms) || terminal.created_ms <= 0)
      return false;
    const pane = target.slice(target.lastIndexOf("/") + 1);
    return `hc:${pane}@${terminal.created_ms}` === terminalId;
  }

  private async verifyTarget(target: string, laneKey: string, terminalId?: string): Promise<boolean> {
    this.verified = undefined;
    if (!this.matches(await this.call("terminal.get", { terminal: target }), target, laneKey, terminalId)) return false;
    this.verified = { target, laneKey, terminalId };
    return true;
  }

  verify(target: string, identity: Identity): Promise<boolean> {
    return this.verifyTarget(target, identity.laneKey, identity.terminalId);
  }

  verifyLabel(target: string, laneKey: string): Promise<boolean> {
    return this.verifyTarget(target, laneKey);
  }

  // Opens the connection's one channel on its verified target. Only a label-verified target (no terminalId) may be
  // attached `labelOnly`, and only such a target may be: an identity-verified one is for the lane's writer.
  private async openChannel(target: string, size: Size, labelOnly: boolean, params: Record<string, unknown>):
      Promise<{ readonly channel: number; readonly result?: Record<string, unknown>; readonly send: (kind: number, bytes?: Uint8Array) => void }> {
    if (this.attaching || this.channel !== undefined || this.verified?.target !== target ||
        labelOnly !== (this.verified.terminalId === undefined))
      throw new HcTerminalError("hc attach needs a verified target");
    const { laneKey, terminalId } = this.verified;
    this.attaching = true;
    const result = record(await this.call("terminal.attach", { terminal: target, ...size, resumed: true, ...params }));
    const channel = result?.channel;
    if (typeof channel !== "number" || !Number.isInteger(channel) || channel <= 0 || channel > 0xffffffff)
      throw new HcTerminalError("Invalid hc attach channel");
    this.channel = channel;
    const send = (kind: number, bytes: Uint8Array = new Uint8Array()): void => this.send(encode(channel, kind, bytes));
    if (!this.matches(result?.terminal, target, laneKey, terminalId)) {
      send(Kind.CLOSE);
      throw new HcTerminalError("hc terminal changed during attach");
    }
    return { channel, result, send };
  }

  // `history` scrollback lines (main screen only) are painted before the screen.
  attach(target: string, size: Size, opts: { readonly history: number }): Promise<HcAttachment>;
  attach(target: string, size: Size, opts: { readonly history: number; readonly observe: true }): Promise<HcObserver>;
  async attach(target: string, size: Size, opts: { readonly history: number; readonly observe?: true }):
      Promise<HcAttachment | HcObserver> {
    const observe = opts.observe === true;
    const { channel, result, send } = await this.openChannel(target, size, observe, {
      observe, history: opts.history, ...(observe ? { resize_notifications: true } : {}),
    });
    let data: ((bytes: Uint8Array) => void) | undefined;
    let resize: ((size: Size) => void) | undefined;
    let end: (() => void) | undefined;
    let channelClosed = false;
    const onFrame = (frame: Frame): void => {
      if (frame.kind === Kind.CLOSE && !channelClosed) {
        channelClosed = true;
        end?.();
      } else if (frame.kind === Kind.DATA && !channelClosed) data?.(frame.bytes);
      else if (observe && frame.kind === Kind.RESIZE && !channelClosed && frame.bytes.length === 4) {
        const view = new DataView(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength);
        const cols = view.getUint16(0, true), rows = view.getUint16(2, true);
        if (cols && rows) resize?.({ cols, rows });
      }
    };
    const viewer: HcViewer = {
      credit: (count) => {
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setUint32(0, count, true);
        send(Kind.CREDIT, bytes);
      },
      detach: () => { if (!this.closed && !channelClosed) send(Kind.CLOSE); },
      onClose: (fn) => { end = fn; if (channelClosed) fn(); },
      onData: (fn) => {
        data = fn;
        this.onFrame = onFrame;
        this.attaching = false;
        const early = this.early;
        this.early = [];
        for (const frame of early) if (!this.closed && frame.channel === channel) onFrame(frame);
      },
    };
    if (observe) {
      const terminalSize = record(record(result?.terminal)?.size);
      const cols = terminalSize?.cols, rows = terminalSize?.rows;
      const dimension = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 0xffff;
      return {
        ...viewer, size: dimension(cols) && dimension(rows) ? { cols, rows } : undefined,
        onResize: (fn) => { resize = fn; },
      };
    }
    return {
      ...viewer,
      write: (bytes) => send(Kind.DATA, Uint8Array.from(bytes)),
      wheel: (direction, count) => send(Kind.DATA, wheelBytes(direction, count)),
      resize: (cols, rows) => send(Kind.RESIZE, sizeBytes(cols, rows)),
    };
  }

  // Attaches a label-verified target, at `size`, as a writer that only resizes the pane and turns the wheel: hc ignores
  // an observer's resizes, so this is how watches size the pane. hc resizes the pane to an attaching writer's size.
  async attachWatchControl(target: string, size: Size): Promise<HcWatchControl> {
    const { channel, send } = await this.openChannel(target, size, true, { observe: false, history: 0 });
    let end: (() => void) | undefined;
    let channelClosed = false;
    const onFrame = (frame: Frame): void => {
      if (channelClosed) return;
      if (frame.kind === Kind.CLOSE) {
        channelClosed = true;
        end?.();
      } else if (frame.kind === Kind.DATA && frame.bytes.length) {
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setUint32(0, frame.bytes.length, true);
        send(Kind.CREDIT, bytes);
      }
    };
    this.onFrame = onFrame;
    this.attaching = false;
    const early = this.early;
    this.early = [];
    for (const frame of early) if (!this.closed && frame.channel === channel) onFrame(frame);
    return {
      resize: (cols, rows) => send(Kind.RESIZE, sizeBytes(cols, rows)),
      wheel: (direction, count) => {
        if (channelClosed) throw new HcTerminalError("hc channel closed");
        send(Kind.DATA, wheelBytes(direction, count));
      },
      detach: () => { if (!this.closed && !channelClosed) send(Kind.CLOSE); },
      onClose: (fn) => { end = fn; if (channelClosed) fn(); },
    };
  }

  onEnd(fn: () => void): void {
    if (this.closed) fn();
    else this.endHandlers.add(fn);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ended.resolve();
    this.early = [];
    void this.reader.cancel().catch(() => undefined);
    this.proc.kill();
    for (const fn of this.endHandlers) fn();
    this.endHandlers.clear();
  }
}
