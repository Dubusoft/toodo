/**
 * The web app's client of lanes' terminals: the manual lanes the owner starts from the web app, whose agent waits for
 * them, the owner's control of such a lane's terminal, and the watch-only view of any working lane's terminal. Start
 * asks the server to open a manual lane for a planned task (`POST /api/tasks/:id/manual-start`), Open lane one to work
 * in a workspace without a task (`POST /api/workspaces/:id/lanes`), and End lane to close
 * one for good (`POST /api/lanes/:key/end`): its agent stops and its task pauses, its work kept. Taking control
 * reserves the terminal's one writer (`POST /api/lanes/:key/terminal`), and watching opens a viewer that never types
 * (`POST /api/lanes/:key/terminal/watch`); either lease's single-use ticket opens the terminal's output as server-sent
 * events (`GET`, the ticket in a header, never in the address); input, resizes, credit for rendered output and the
 * close go to the lease's action route (`POST /api/lanes/:key/terminal/:lease/actions`), a watch taking only resizes
 * (ignored while a writer holds the lane), credit, scrolls of the agent's own history on the alternate screen, and the
 * close. Every request is signed in (`apiRequest`), and a refused one throws with the server's reason.
 */
import {
  LANE_TERMINAL_INPUT_MAX_BYTES,
  LANE_TERMINAL_TICKET_HEADER,
  LANE_TERMINAL_WINDOW_BYTES,
  LANE_WATCH_SCROLL_MAX_LINES,
  type LaneEndReply,
  type LaneTerminalAction,
  type LaneTerminalEvent,
  type LaneTerminalLease,
  type LaneTerminalOpen,
  type ManualLaneStartReply,
  type ManualLaneStartRequest,
  type TaskId,
  type WorkspaceId,
  type WorkspaceLaneMachines,
  type WorkspaceLaneStartReply,
  type WorkspaceLaneStartRequest,
} from "@/lib/api";
import { clientHeader } from "@/web/client-id";
import { readServerSentEvents } from "@/web/event";
import { ApiFailure, apiRequest } from "@/web/session";

/** How long credit for a little rendered output waits for more; a quarter of the window is credited at once. */
const CREDIT_BATCH_MS = 100;
const CREDIT_STEP = LANE_TERMINAL_WINDOW_BYTES / 4;

const STREAM_EVENTS: ReadonlySet<string> = new Set<LaneTerminalEvent["type"]>(["ready", "size", "data", "closed"]);

const lanePath = (key: string) => `/api/lanes/${encodeURIComponent(key)}`;
const terminalPath = (key: string) => `${lanePath(key)}/terminal`;

function post(path: string, body: unknown): Promise<Response> {
  return apiRequest(path, { method: "POST", headers: { ...clientHeader, "content-type": "application/json" }, body: JSON.stringify(body) });
}

/** Opens a lane for planned task `task` with its agent waiting for the owner; `requestId` names the attempt. */
export async function startManualLane(task: TaskId, requestId: string): Promise<ManualLaneStartReply> {
  const body: ManualLaneStartRequest = { requestId };
  return (await (await post(`/api/tasks/${task}/manual-start`, body)).json()) as ManualLaneStartReply;
}

/**
 * Opens a lane in workspace `workspace`, without a task, with its agent waiting for the owner: on `machine` alone, or
 * where Dori places it with `null`.
 */
export async function openWorkspaceLane(workspace: WorkspaceId, machine: string | null, requestId: string): Promise<WorkspaceLaneStartReply> {
  const body: WorkspaceLaneStartRequest = { requestId, ...(machine === null ? {} : { machine }) };
  return (await (await post(`/api/workspaces/${workspace}/lanes`, body)).json()) as WorkspaceLaneStartReply;
}

/** Where a lane without a task opens in each workspace, and which machines cannot open one. */
export async function readLaneMachines(): Promise<WorkspaceLaneMachines[]> {
  return (await (await apiRequest("/api/lane-machines")).json()) as WorkspaceLaneMachines[];
}

/**
 * Ends lane `laneKey`: its agent stops, its task pauses, and its worktree, branch and pull request stay. `ended` once the
 * lane is closed, now or before; otherwise why it may not be. Only a server that ends no lane but web-manual ones reads
 * `task`, the lane's task.
 */
export async function endLane(laneKey: string, task: number | null): Promise<LaneEndReply> {
  return (await (await post(`${lanePath(laneKey)}/end`, { task })).json()) as LaneEndReply;
}

/** Reserves the one writer of lane `key`'s terminal at `size`; the lease's ticket opens its stream, once and soon. */
export async function openLaneTerminal(key: string, size: LaneTerminalOpen): Promise<LaneTerminalLease> {
  return (await (await post(terminalPath(key), size)).json()) as LaneTerminalLease;
}

/**
 * Opens a watch-only viewer of lane `key`'s terminal for a view of `size`, which the terminal is fitted to unless a
 * writer holds the lane; the stream reports the terminal's size. The lease's ticket opens its stream as a writer's
 * does.
 */
export async function openLaneWatch(key: string, size: LaneTerminalOpen): Promise<LaneTerminalLease> {
  return (await (await post(`${terminalPath(key)}/watch`, size)).json()) as LaneTerminalLease;
}

/**
 * Opens `lease`'s stream with its ticket and calls `on` with each of its events in order, until the stream ends: after
 * its `closed` event, or when the connection ends without one (then it resolves, or throws as the read does). Aborting
 * `signal` ends it too.
 */
export async function streamLaneTerminal(
  key: string,
  lease: LaneTerminalLease,
  signal: AbortSignal,
  on: (event: LaneTerminalEvent) => void,
): Promise<void> {
  const response = await apiRequest(terminalPath(key), { headers: { [LANE_TERMINAL_TICKET_HEADER]: lease.ticket }, signal });
  if (response.body === null) return;
  await readServerSentEvents(response.body, ({ event, data }) => {
    if (!STREAM_EVENTS.has(event)) return;
    const sent = JSON.parse(data) as LaneTerminalEvent;
    on(sent);
    return sent.type === "closed";
  });
}

async function sendLaneTerminalAction(key: string, lease: string, action: LaneTerminalAction): Promise<void> {
  await post(`${terminalPath(key)}/${encodeURIComponent(lease)}/actions`, action);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function joined(first: Uint8Array, second: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(first.length + second.length);
  bytes.set(first);
  bytes.set(second, first.length);
  return bytes;
}

type Queued = { type: "input"; bytes: Uint8Array } | { type: "resize"; cols: number; rows: number };

/**
 * The actions of one attached lease, sent in the order the terminal needs them. Input and resizes share one sequence
 * from 1 and one request in flight at a time, so nothing overtakes what came before it: input and resizes go out at
 * once when no request is out, what is typed while one is out goes in one `input` of at most
 * `LANE_TERMINAL_INPUT_MAX_BYTES` once it returns, and a resize replaces one not sent yet. Credit for rendered output
 * goes on its own, one request at a time with the newest offset. A send that fails is not retried, since the server
 * may have applied it: the session stops and `onFailure` is told, once, and control has to be taken afresh. A watch
 * lease uses only `resize`, `rendered`, `scroll` and `close`.
 */
export class LaneTerminalSession {
  readonly #queue: Queued[] = [];
  #seq = 0;
  #sending = false;
  /** The offset just past the output rendered, and past the output credited. */
  #rendered = 0;
  #credited = 0;
  #crediting = false;
  #creditTimer: ReturnType<typeof setTimeout> | undefined;
  /** The wheel steps waiting for the scroll in flight, if one is. */
  #scrollQueued = 0;
  #scrolling = false;
  #scrollRefused = false;
  #stopped = false;

  constructor(
    readonly laneKey: string,
    readonly lease: string,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  input(bytes: Uint8Array): void {
    if (this.#stopped) return;
    for (let at = 0; at < bytes.length; ) {
      const last = this.#queue.at(-1);
      if (last?.type === "input" && last.bytes.length < LANE_TERMINAL_INPUT_MAX_BYTES) {
        const more = bytes.subarray(at, at + LANE_TERMINAL_INPUT_MAX_BYTES - last.bytes.length);
        last.bytes = joined(last.bytes, more);
        at += more.length;
      } else {
        const more = bytes.slice(at, at + LANE_TERMINAL_INPUT_MAX_BYTES);
        this.#queue.push({ type: "input", bytes: more });
        at += more.length;
      }
    }
    if (!this.#sending) void this.#sendQueued();
  }

  resize(cols: number, rows: number): void {
    if (this.#stopped) return;
    if (this.#queue.at(-1)?.type === "resize") this.#queue.pop();
    this.#queue.push({ type: "resize", cols, rows });
    if (!this.#sending) void this.#sendQueued();
  }

  /** Notes that the output before offset `through` is rendered, and credits it. */
  rendered(through: number): void {
    if (this.#stopped || through <= this.#rendered) return;
    this.#rendered = through;
    if (this.#crediting) return;
    if (through - this.#credited >= CREDIT_STEP) {
      clearTimeout(this.#creditTimer);
      this.#creditTimer = undefined;
      void this.#sendCredit();
    } else if (this.#creditTimer === undefined) {
      this.#creditTimer = setTimeout(() => {
        this.#creditTimer = undefined;
        void this.#sendCredit();
      }, CREDIT_BATCH_MS);
    }
  }

  /** Whether `scroll` still sends: the lease has not ended and its server has not refused a scroll as unknown. */
  get scrollable(): boolean {
    return !this.#stopped && !this.#scrollRefused;
  }

  /**
   * Scrolls the agent's history of a watch lease by `lines` whole wheel steps, negative toward older output. One scroll
   * is in flight at a time; steps arriving meanwhile gather into the next, at most `LANE_WATCH_SCROLL_MAX_LINES` either
   * way, and a turn the other way drops the steps still queued the first way. A refused scroll is dropped without
   * ending the session: the screen may have left the alternate one, or the watch be busy. A server that does not know
   * scrolls (400) gets none again (`scrollable`). A send that does not reach the server fails the session as any other.
   */
  scroll(lines: number): void {
    if (!this.scrollable || lines === 0) return;
    const queued = Math.sign(this.#scrollQueued) === -Math.sign(lines) ? 0 : this.#scrollQueued;
    this.#scrollQueued = Math.max(-LANE_WATCH_SCROLL_MAX_LINES, Math.min(LANE_WATCH_SCROLL_MAX_LINES, queued + lines));
    if (!this.#scrolling) void this.#sendScroll();
  }

  /** Releases control: drops what is queued and closes the lease. */
  close(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.stop();
    return sendLaneTerminalAction(this.laneKey, this.lease, { type: "close" });
  }

  /** Stops sending, once the lease ended. */
  stop(): void {
    this.#stopped = true;
    this.#queue.length = 0;
    this.#scrollQueued = 0;
    clearTimeout(this.#creditTimer);
  }

  async #sendQueued(): Promise<void> {
    this.#sending = true;
    try {
      for (let next = this.#queue.shift(); next !== undefined && !this.#stopped; next = this.#queue.shift()) {
        this.#seq += 1;
        const action: LaneTerminalAction =
          next.type === "input"
            ? { type: "input", seq: this.#seq, bytesB64: toBase64(next.bytes) }
            : { type: "resize", seq: this.#seq, cols: next.cols, rows: next.rows };
        await sendLaneTerminalAction(this.laneKey, this.lease, action);
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#sending = false;
    }
  }

  async #sendCredit(): Promise<void> {
    this.#crediting = true;
    try {
      while (!this.#stopped && this.#rendered > this.#credited) {
        const through = this.#rendered;
        await sendLaneTerminalAction(this.laneKey, this.lease, { type: "credit", through });
        this.#credited = through;
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#crediting = false;
    }
  }

  async #sendScroll(): Promise<void> {
    this.#scrolling = true;
    try {
      while (this.scrollable && this.#scrollQueued !== 0) {
        const lines = this.#scrollQueued;
        this.#scrollQueued = 0;
        try {
          await sendLaneTerminalAction(this.laneKey, this.lease, { type: "scroll", lines });
        } catch (error) {
          if (!(error instanceof ApiFailure)) throw error;
          if (error.status === 400) {
            this.#scrollRefused = true;
            this.#scrollQueued = 0;
          }
        }
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#scrolling = false;
    }
  }

  #fail(error: unknown): void {
    if (this.#stopped) return;
    this.stop();
    this.onFailure(error);
  }
}
