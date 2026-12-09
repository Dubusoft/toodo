import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { LaneWatch } from "@/components/lane-watch";
import type { LaneTerminalEvent, LaneTerminalOpen } from "@/lib/api";
import { FakeTerminal } from "@/test/fake-xterm";
import { LaneTerminalSession, openLaneWatch, streamLaneTerminal } from "@/web/lane-terminal";

let measured: LaneTerminalOpen;
vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { proposeDimensions() { return measured; } } }));
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("@/test/fake-xterm")).FakeWebglAddon }));
vi.mock("@/web/lane-terminal", async (original) => ({
  ...await original<typeof import("@/web/lane-terminal")>(), openLaneWatch: vi.fn(), streamLaneTerminal: vi.fn(),
}));

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** Fakes the rooms, the leases and their streams; `rooms` settles each mounted watch's room, `streams` feeds its events. */
function setup() {
  vi.useFakeTimers();
  const resize = vi.spyOn(LaneTerminalSession.prototype, "resize").mockImplementation(() => {});
  vi.spyOn(LaneTerminalSession.prototype, "close").mockResolvedValue();
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  const rooms: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(settle: () => void) { rooms.push(settle); } observe() {} disconnect() {} });
  const streams: ((event: LaneTerminalEvent) => void)[] = [];
  vi.mocked(streamLaneTerminal).mockImplementation(async (_key, _lease, signal, send) => {
    streams.push(send);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  });
  const mount = (cols: number) => {
    measured = { cols, rows: 25 };
    render(<LaneWatch label="Live" laneKey="lane" onReady={() => {}} onEnd={() => {}} />);
    return FakeTerminal.last;
  };
  return { resize, rooms, streams, mount };
}

it("fits each watch at 12px and sends only its own settled room changes, including one during attach", async () => {
  const { resize, rooms, streams, mount } = setup();
  const style = document.createElement("style");
  style.textContent = ".text-xs { font-size: 12px }";
  document.head.append(style);
  vi.mocked(openLaneWatch).mockResolvedValue({ id: "desktop", ticket: "ticket", expiresAt: 1 }).mockResolvedValueOnce({ id: "phone", ticket: "ticket2", expiresAt: 1 });
  try {
    const phone = mount(45), desktop = mount(90);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(openLaneWatch).mock.calls).toEqual([["lane", { cols: 45, rows: 25 }], ["lane", { cols: 90, rows: 25 }]]);
    measured = { cols: 50, rows: 30 };
    rooms[0]?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(resize).not.toHaveBeenCalled();
    streams.forEach((send) => send({ type: "ready" }));
    measured = { cols: 100, rows: 40 };
    rooms[1]?.(); rooms[1]?.();
    await vi.advanceTimersByTimeAsync(100);
    expect([phone?.cols, desktop?.cols]).toEqual([50, 100]);
    expect([phone?.options.fontSize, desktop?.options.fontSize]).toEqual([12, 12]);
    expect(resize.mock.calls).toEqual([[50, 30], [100, 40]]);
    expect(resize.mock.contexts.map((session) => session instanceof LaneTerminalSession ? session.lease : undefined)).toEqual(["phone", "desktop"]);
  } finally { style.remove(); }
});

it("adopts a size another client gave the pane without sending it back, and fits the pane again when its room changes", async () => {
  const { resize, rooms, streams, mount } = setup();
  vi.mocked(openLaneWatch).mockResolvedValue({ id: "watch", ticket: "ticket", expiresAt: 1 });
  const terminal = mount(90);
  await vi.advanceTimersByTimeAsync(0);
  streams[0]?.({ type: "ready" });
  streams[0]?.({ type: "size", cols: 120, rows: 30 });
  expect([terminal?.cols, terminal?.rows]).toEqual([120, 30]);
  expect(resize).not.toHaveBeenCalled();
  measured = { cols: 70, rows: 20 };
  rooms[0]?.();
  await vi.advanceTimersByTimeAsync(100);
  expect([terminal?.cols, terminal?.rows]).toEqual([70, 20]);
  expect(resize.mock.calls).toEqual([[70, 20]]);
});

it("shrinks the font until a reported size fits the room both ways, and draws one that fits at the base font", async () => {
  const { resize, rooms, streams, mount } = setup();
  const style = document.createElement("style");
  style.textContent = ".text-xs { font-size: 12px }";
  document.head.append(style);
  vi.mocked(openLaneWatch).mockResolvedValue({ id: "watch", ticket: "ticket", expiresAt: 1 });
  try {
    const terminal = mount(90);
    // A cell 0.6 of the font wide and 1.2 high, in a 640x400 room.
    const grid = document.createElement("div");
    grid.className = "xterm-screen";
    grid.getBoundingClientRect = () => {
      const font = Number(terminal?.options.fontSize);
      return { width: (terminal?.cols ?? 0) * font * 0.6, height: (terminal?.rows ?? 0) * font * 1.2 } as DOMRect;
    };
    screen.getByRole("group", { name: "Live" }).append(grid);
    await vi.advanceTimersByTimeAsync(0);
    streams[0]?.({ type: "ready" });
    streams[0]?.({ type: "size", cols: 120, rows: 40 });
    expect(terminal?.options.fontSize).toBe(8.25);
    streams[0]?.({ type: "size", cols: 80, rows: 24 });
    expect(terminal?.options.fontSize).toBe(12);
    streams[0]?.({ type: "size", cols: 120, rows: 40 });
    measured = { cols: 70, rows: 20 };
    rooms[0]?.();
    await vi.advanceTimersByTimeAsync(100);
    expect([terminal?.cols, terminal?.rows, terminal?.options.fontSize]).toEqual([70, 20, 12]);
    expect(resize.mock.calls).toEqual([[70, 20]]);
  } finally { style.remove(); }
});

it("keeps a screen that overflows the room at the floor scrolled to its last rows until it is scrolled up, and wheels the room first", async () => {
  const { streams, mount } = setup();
  const style = document.createElement("style");
  style.textContent = ".text-xs { font-size: 12px }";
  document.head.append(style);
  onTestFinished(() => style.remove());
  vi.spyOn(LaneTerminalSession.prototype, "rendered").mockImplementation(() => {});
  vi.mocked(openLaneWatch).mockResolvedValue({ id: "watch", ticket: "ticket", expiresAt: 1 });
  const terminal = mount(90);
  const room = screen.getByRole("group", { name: "Live" });
  // A cell 0.6 of the font wide and 1.2 high; the room scrolls over the screen's height, 400px of it at a time.
  const gridHeight = () => (terminal?.rows ?? 0) * Number(terminal?.options.fontSize) * 1.2;
  const grid = document.createElement("div");
  grid.className = "xterm-screen";
  grid.getBoundingClientRect = () => ({ width: (terminal?.cols ?? 0) * Number(terminal?.options.fontSize) * 0.6, height: gridHeight() }) as DOMRect;
  room.append(grid);
  let scrollTop = 0;
  Object.defineProperties(room, {
    scrollTop: {
      get: () => scrollTop,
      set: (top: number) => {
        scrollTop = Math.max(0, Math.min(top, room.scrollHeight - 400));
        room.dispatchEvent(new Event("scroll"));
      },
    },
    scrollHeight: { get: () => Math.max(400, gridHeight()) },
    clientHeight: { get: () => 400 },
  });
  const output = () => streams[0]?.({ type: "data", offset: 0, bytesB64: btoa("x") });
  await vi.advanceTimersByTimeAsync(0);
  streams[0]?.({ type: "ready" });
  streams[0]?.({ type: "size", cols: 200, rows: 120 });
  expect([terminal?.options.fontSize, scrollTop]).toEqual([7, 608]);
  scrollTop = 0;
  output();
  expect(scrollTop).toBe(608);
  room.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, cancelable: true }));
  expect([scrollTop, terminal?.scrolled]).toEqual([508, []]);
  output();
  streams[0]?.({ type: "size", cols: 200, rows: 150 });
  expect(scrollTop).toBe(508);
  room.scrollTop = 860;
  streams[0]?.({ type: "size", cols: 200, rows: 120 });
  scrollTop = 0;
  output();
  expect(scrollTop).toBe(608);
});
