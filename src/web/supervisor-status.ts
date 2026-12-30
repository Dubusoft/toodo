/**
 * Follows the Dori status panel's stream (`GET /api/supervisor/status`) while a panel is
 * shown: the server sends the supervisor's latest snapshot first and then each new one. The
 * supervisor reads lane screens and the quota only while some panel follows the stream, so
 * the stream is open only while `active`, and a view that shows neither follows it without
 * `watch`, which keeps it out of that count. A dropped stream reconnects after a growing delay.
 *
 * All the followers on a page share one stream, since over HTTP/1.1 a browser opens only a few connections to a
 * server. It is opened with `watch` while any follower asks for it and reopened as the other kind when that need
 * changes. The latest snapshot and error reach every follower, one that joins included, so a page opened beside the
 * navigation's quiet stream shows them at once; both are dropped when the last follower stops, so nothing stale
 * outlives the stream.
 */
import { useEffect, useRef, useState } from "react";
import { useMessages } from "@/lib/i18n";
import type { Messages } from "@/locales/en";
import { SUPERVISOR_STATUS_EVENT, type SupervisorLane, type SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { followWithRetry, openSignedStream, readServerSentEvents } from "@/web/event";

export type SupervisorStatusState = {
  /** The latest snapshot, kept while the stream reconnects; `null` before the first. */
  snapshot: SupervisorStatusSnapshot | null;
  /** Why the stream is down, while it is; `null` while it is open or opening. */
  error: string | null;
};

class StatusStreamError extends Error {
  constructor(readonly display: (m: Messages) => string) { super(); }
}

/** The working lanes of a snapshot, with a paused one whose turn has not stopped; an older supervisor sends no others. */
export function workingLanes(snapshot: SupervisorStatusSnapshot): SupervisorLane[] {
  return snapshot.lanes.filter((lane) => lane.status === undefined || lane.status === "working" || lane.stillWorking === true);
}

/** The open lanes of a snapshot, each until it closes; one without a status, from an older supervisor, is working. */
export function openLanes(snapshot: SupervisorStatusSnapshot): SupervisorLane[] {
  return snapshot.lanes.filter((lane) => lane.status !== "closed");
}

type Shared = { snapshot: SupervisorStatusSnapshot | null; error: unknown };

type Follower = { watch: boolean; update: (next: Shared) => void };

const NOTHING: Shared = { snapshot: null, error: null };

const followers = new Set<Follower>();
/** What the shared stream last told; `NOTHING` before it tells anything and while no view follows the status. */
let shared = NOTHING;
let stream: { watch: boolean; controller: AbortController } | null = null;

async function follow(
  signal: AbortSignal,
  watch: boolean,
  onSnapshot: (snapshot: SupervisorStatusSnapshot) => void,
): Promise<void> {
  const body = await openSignedStream(`/api/supervisor/status${watch ? "" : "?watch=0"}`, signal, {
    noToken: () => new StatusStreamError((m) => m.settings.schedules.noToken),
    failed: (status) => new StatusStreamError((m) => m.settings.supervisorPanel.streamFailed(status)),
  });
  await readServerSentEvents(body, (event) => {
    if (event.event === SUPERVISOR_STATUS_EVENT) onSnapshot(JSON.parse(event.data) as SupervisorStatusSnapshot);
  });
  throw new StatusStreamError((m) => m.settings.supervisorPanel.streamEnded);
}

function publish(next: Shared): void {
  shared = next;
  for (const follower of followers) follower.update(next);
}

/** Makes the open stream the one the followers need, if any; `reopen` replaces it even when it already is. */
function sync(reopen = false): void {
  const watch = [...followers].some((follower) => follower.watch);
  if (!reopen && followers.size > 0 && stream?.watch === watch) return;
  stream?.controller.abort();
  stream = null;
  if (followers.size === 0) {
    shared = NOTHING;
    return;
  }
  const controller = new AbortController();
  stream = { watch, controller };
  void followWithRetry(
    controller.signal,
    (received) =>
      follow(controller.signal, watch, (snapshot) => {
        // An aborted stream can still hold frames it had read.
        if (controller.signal.aborted) return;
        received();
        publish({ snapshot, error: null });
      }),
    (error) => publish({ ...shared, error }),
  );
}

/** Reopens the shared stream now instead of after its retry delay; nothing to do while no view follows the status. */
export function reopenSupervisorStatus(): void {
  sync(true);
}

export function useSupervisorStatus(active: boolean, { watch = true }: { watch?: boolean } = {}): SupervisorStatusState {
  const m = useMessages();
  const [state, setState] = useState<Shared>(() => (active ? shared : NOTHING));
  const follower = useRef<Follower>({
    watch,
    // A stream that has no snapshot yet leaves the one this view last showed.
    update: (next) => setState((previous) => ({ snapshot: next.snapshot ?? previous.snapshot, error: next.error })),
  });
  // Apart from joining and leaving, so a change of `watch` alone does not leave and drop the shared snapshot.
  useEffect(() => {
    follower.current.watch = watch;
    sync();
  }, [watch]);
  useEffect(() => {
    if (!active) return;
    const self = follower.current;
    followers.add(self);
    sync();
    if (shared !== NOTHING) self.update(shared);
    return () => {
      followers.delete(self);
      sync();
    };
  }, [active]);
  const { error, snapshot } = state;
  return { snapshot, error: error instanceof StatusStreamError ? error.display(m) : error instanceof Error ? error.message : error === null ? null : String(error) };
}
