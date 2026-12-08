/**
 * Stand-ins for xterm.js and its fit and WebGL addons: jsdom lays nothing out, so xterm.js can neither measure nor draw
 * there. A test file showing a lane's live terminal mocks the three packages with them:
 *
 *   vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
 *   vi.mock("@xterm/addon-fit", async () => ({ FitAddon: (await import("@/test/fake-xterm")).FakeFitAddon }));
 *   vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("@/test/fake-xterm")).FakeWebglAddon }));
 *
 * The terminal keeps what was written to it and lets a test type into it and resize it, set what its history holds
 * (`buffer.active`), switch it to the alternate screen and back (`switchBuffer`) and see the lines it was scrolled by (`scrolled`) and the addons it loaded (`addons`), which it
 * disposes of with itself; the fit addon proposes no size, and a test can lose the WebGL addon's context.
 */
type FakeBuffer = { viewportY: number; baseY: number; type: "normal" | "alternate" };

export class FakeTerminal {
  static last: FakeTerminal | undefined;
  cols = 80;
  rows = 24;
  readonly options: Record<string, unknown>;
  readonly written: string[] = [];
  readonly scrolled: number[] = [];
  readonly buffer: {
    readonly active: FakeBuffer;
    readonly onBufferChange: (listener: (active: FakeBuffer) => void) => { dispose: () => void };
  } = {
    active: { viewportY: 0, baseY: 0, type: "normal" },
    onBufferChange: (listener) => {
      this.#bufferChanged = listener;
      return { dispose: () => { this.#bufferChanged = () => {}; } };
    },
  };
  readonly modes = { mouseTrackingMode: "none" };
  readonly addons: { dispose?: () => void }[] = [];
  disposed = false;
  #typed: (data: string) => void = () => {};
  #resized: (size: { cols: number; rows: number }) => void = () => {};
  #scrolled: () => void = () => {};
  #writeParsed: () => void = () => {};
  #bufferChanged: (active: FakeBuffer) => void = () => {};
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    FakeTerminal.last = this;
  }
  loadAddon(addon: { dispose?: () => void }) {
    this.addons.push(addon);
  }
  open() {}
  focus() {}
  onBinary() {}
  onData(listener: (data: string) => void) {
    this.#typed = listener;
  }
  onResize(listener: (size: { cols: number; rows: number }) => void) {
    this.#resized = listener;
  }
  onScroll(listener: () => void) {
    this.#scrolled = listener;
    return { dispose: () => { this.#scrolled = () => {}; } };
  }
  onWriteParsed(listener: () => void) {
    this.#writeParsed = listener;
    return { dispose: () => { this.#writeParsed = () => {}; } };
  }
  write(bytes: Uint8Array, rendered: () => void) {
    this.written.push(new TextDecoder().decode(bytes));
    rendered();
    this.#writeParsed();
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.#resized({ cols, rows });
  }
  scrollLines(lines: number) {
    this.scrolled.push(lines);
  }
  scrollToLine(line: number) {
    this.buffer.active.viewportY = line;
    this.#scrolled();
  }
  dispose() {
    this.disposed = true;
    for (const addon of this.addons) addon.dispose?.();
  }
  type(data: string) {
    this.#typed(data);
  }
  switchBuffer(type: "normal" | "alternate") {
    this.buffer.active.type = type;
    this.#bufferChanged(this.buffer.active);
  }
}

export class FakeFitAddon {
  proposeDimensions() {
    return undefined;
  }
}

export class FakeWebglAddon {
  disposed = false;
  #contextLost: () => void = () => {};
  onContextLoss(listener: () => void) {
    this.#contextLost = listener;
    return { dispose: () => { this.#contextLost = () => {}; } };
  }
  dispose() {
    this.disposed = true;
  }
  loseContext() {
    this.#contextLost();
  }
}
