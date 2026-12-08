import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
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
