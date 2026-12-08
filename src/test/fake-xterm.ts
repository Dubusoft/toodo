/**
 * Stand-ins for xterm.js and its fit addon: jsdom lays nothing out, so xterm.js can neither measure nor draw there. A
 * test file showing a lane's live terminal mocks both packages with them:
 *
 *   vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
 *   vi.mock("@xterm/addon-fit", async () => ({ FitAddon: (await import("@/test/fake-xterm")).FakeFitAddon }));
 *
 * The terminal keeps what was written to it and lets a test type into it and resize it, set what its history holds
 * (`buffer.active`) and see the lines it was scrolled by (`scrolled`); the addon proposes no size.
 */
export class FakeTerminal {
  static last: FakeTerminal | undefined;
  cols = 80;
  rows = 24;
  readonly options: Record<string, unknown>;
  readonly written: string[] = [];
  readonly scrolled: number[] = [];
  readonly buffer = { active: { viewportY: 0, baseY: 0 } };
  readonly modes = { mouseTrackingMode: "none" };
  disposed = false;
  #typed: (data: string) => void = () => {};
  #resized: (size: { cols: number; rows: number }) => void = () => {};
  #scrolled: () => void = () => {};
  #writeParsed: () => void = () => {};
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    FakeTerminal.last = this;
  }
  loadAddon() {}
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
  }
  type(data: string) {
    this.#typed(data);
  }
}

export class FakeFitAddon {
  proposeDimensions() {
    return undefined;
  }
}
