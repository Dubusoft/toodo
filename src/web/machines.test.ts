import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MACHINE_JOB_EVENT, type MachineJob } from "@/lib/machines";
import { serverFetch } from "@/web/connection";
import { useMachineJobs } from "@/web/machines";

vi.mock("@/web/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/connection")>()),
  serverFetch: vi.fn(),
}));
vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  credentials: () => ({ Authorization: "Bearer test-token" }),
  rejectedByServer: async () => false,
  forgetRejected: () => {},
}));

// The values of FIRST_RETRY_MS and MAX_RETRY_MS in src/web/machines.ts.
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

const fetchMock = vi.mocked(serverFetch);

function job(id: string, state: MachineJob["state"], startedAt: number): MachineJob {
  return {
    id,
    kind: "install",
    tool: null,
    provider: null,
    machine: "local",
    state,
    command: "install",
    startedAt,
    endedAt: state === "running" ? null : startedAt + 1,
    log: "",
    exitCode: null,
    version: null,
  } as MachineJob;
}

/** One connection of the job stream, whose frames and end the test controls. */
function openStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body } as unknown as Response);
  return {
    send: (sent: MachineJob) =>
      controller.enqueue(encoder.encode(`event: ${MACHINE_JOB_EVENT}\ndata: ${JSON.stringify(sent)}\n\n`)),
    end: () => controller.close(),
  };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function mount(active: boolean, listed: readonly MachineJob[] = []) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return renderHook((props: { active: boolean; listed: readonly MachineJob[] }) => useMachineJobs(props.active, props.listed), {
    wrapper,
    initialProps: { active, listed },
  });
}

/** Asserts that a reconnect comes exactly `delay` ms after the last one, and not before. */
async function expectReconnectAfter(delay: number) {
  const calls = fetchMock.mock.calls.length;
  await advance(delay - 1);
  expect(fetchMock).toHaveBeenCalledTimes(calls);
  await advance(1);
  expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useMachineJobs", () => {
  it("opens the job stream with the credentials and an abort signal while active, and not while inactive", async () => {
    openStream();
    const hook = mount(false);
    await advance(MAX_RETRY_MS);
    expect(fetchMock).not.toHaveBeenCalled();

    hook.rerender({ active: true, listed: [] });
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/machines/jobs", {
      headers: { Authorization: "Bearer test-token" },
      signal: expect.any(AbortSignal),
    });
  });

  describe.each([
    ["the stream ends", () => openStream().end()],
    ["serverFetch rejects", () => fetchMock.mockRejectedValueOnce(new Error("offline"))],
    ["the server answers an error", () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, body: null } as unknown as Response)],
  ])("when %s", (_name, drop) => {
    it("reconnects exactly once, and only after FIRST_RETRY_MS", async () => {
      drop();
      mount(true);
      await advance(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      openStream();
      await advance(FIRST_RETRY_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // The second stream stays open, so nothing else is scheduled.
      await advance(MAX_RETRY_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("doubles the delay on every consecutive failure and caps it at MAX_RETRY_MS", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    mount(true);
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const delays = [FIRST_RETRY_MS, 2 * FIRST_RETRY_MS, 4 * FIRST_RETRY_MS, 8 * FIRST_RETRY_MS, 16 * FIRST_RETRY_MS];
    for (const delay of delays) await expectReconnectAfter(delay);
    // 32 s is over the cap.
    await expectReconnectAfter(MAX_RETRY_MS);
    await expectReconnectAfter(MAX_RETRY_MS);
    await expectReconnectAfter(MAX_RETRY_MS);
  });

  it("counts a stream that ends without any frame as a failure, so its delay grows too", async () => {
    openStream().end();
    mount(true);
    await advance(0);
    openStream().end();
    await expectReconnectAfter(FIRST_RETRY_MS);
    openStream().end();
    await expectReconnectAfter(2 * FIRST_RETRY_MS);
    await expectReconnectAfter(4 * FIRST_RETRY_MS);
  });

  it("resets the delay to FIRST_RETRY_MS once a frame arrives on a connection", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    mount(true);
    await advance(0);
    await expectReconnectAfter(FIRST_RETRY_MS);
    await expectReconnectAfter(2 * FIRST_RETRY_MS);
    // The third retry (4 s) connects, delivers a frame and drops.
    const stream = openStream();
    await advance(4 * FIRST_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    stream.send(job("a", "running", 1));
    stream.end();
    await advance(0);

    // Without the reset the next delay would be 8 s.
    await expectReconnectAfter(FIRST_RETRY_MS);
    // And it doubles again from there.
    await expectReconnectAfter(2 * FIRST_RETRY_MS);
  });

  it("aborts the signal and stops reconnecting once inactive", async () => {
    const stream = openStream();
    const hook = mount(true);
    await advance(0);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    stream.end();
    await advance(0);

    hook.rerender({ active: false, listed: [] });
    expect(signal.aborted).toBe(true);
    await advance(10 * MAX_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the signal of an open stream on unmount and makes no further requests", async () => {
    openStream();
    const hook = mount(true);
    await advance(0);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;

    hook.unmount();
    expect(signal.aborted).toBe(true);
    await advance(10 * MAX_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops retrying when it unmounts after failures, even partway through the backoff", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const hook = mount(true);
    await advance(0);
    await expectReconnectAfter(FIRST_RETRY_MS);
    await advance(2 * FIRST_RETRY_MS - 1);
    hook.unmount();
    await advance(10 * MAX_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("restarts from FIRST_RETRY_MS when it becomes active again", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const hook = mount(true);
    await advance(0);
    await expectReconnectAfter(FIRST_RETRY_MS);
    await expectReconnectAfter(2 * FIRST_RETRY_MS);
    hook.rerender({ active: false, listed: [] });
    const calls = fetchMock.mock.calls.length;

    hook.rerender({ active: true, listed: [] });
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    await expectReconnectAfter(FIRST_RETRY_MS);
  });

  describe("the jobs it returns", () => {
    it("shows the listed jobs, newest first, before any frame", async () => {
      openStream();
      const hook = mount(true, [job("old", "succeeded", 1), job("new", "failed", 5)]);
      await advance(0);
      expect(hook.result.current.map((j) => j.id)).toEqual(["new", "old"]);
    });

    it("merges streamed jobs over the listed ones and keeps them while it reconnects", async () => {
      const first = openStream();
      const hook = mount(true, [job("a", "running", 1)]);
      await advance(0);
      first.send(job("a", "succeeded", 1));
      first.send(job("b", "running", 2));
      await advance(0);
      expect(hook.result.current.map((j) => `${j.id}:${j.state}`)).toEqual(["b:running", "a:succeeded"]);

      // The stream drops: what it sent stays, during the whole delay.
      first.end();
      await advance(FIRST_RETRY_MS - 1);
      expect(hook.result.current.map((j) => `${j.id}:${j.state}`)).toEqual(["b:running", "a:succeeded"]);

      // The reconnected stream sends a newer state of b; a is untouched.
      const second = openStream();
      await advance(1);
      second.send(job("b", "failed", 2));
      await advance(0);
      expect(hook.result.current.map((j) => `${j.id}:${j.state}`)).toEqual(["b:failed", "a:succeeded"]);
    });

    it("keeps the streamed jobs after serverFetch fails and when it goes inactive", async () => {
      const first = openStream();
      const hook = mount(true);
      await advance(0);
      first.send(job("a", "running", 1));
      await advance(0);
      fetchMock.mockRejectedValue(new Error("offline"));
      first.end();
      await advance(10 * MAX_RETRY_MS);
      expect(hook.result.current.map((j) => j.id)).toEqual(["a"]);

      hook.rerender({ active: false, listed: [] });
      expect(hook.result.current.map((j) => j.id)).toEqual(["a"]);
    });

    it("prefers a listed job that already ended over a streamed state that is still running", async () => {
      const first = openStream();
      const hook = mount(true, [job("a", "running", 1)]);
      await advance(0);
      first.send(job("a", "running", 1));
      first.end();
      await advance(0);
      expect(hook.result.current[0]?.state).toBe("running");

      // The list refetched while the stream was down and knows the job ended.
      hook.rerender({ active: true, listed: [job("a", "succeeded", 1)] });
      expect(hook.result.current[0]?.state).toBe("succeeded");

      // A streamed state that is no longer running wins over the listed one.
      const second = openStream();
      await advance(FIRST_RETRY_MS);
      second.send(job("a", "failed", 1));
      await advance(0);
      expect(hook.result.current[0]?.state).toBe("failed");
    });
  });
});
