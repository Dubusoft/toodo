/**
 * Follows the Dori status panel's stream (`GET /api/supervisor/status`) while a panel is
 * shown: the server sends the supervisor's latest snapshot first and then each new one. The
 * supervisor reads lane screens and the quota only while some panel follows the stream, so
 * the stream is open only while `active`, and a view that shows neither follows it without
 * `watch`, which keeps it out of that count. A dropped stream reconnects after a growing delay.
 *
 * The newest snapshot any stream received is kept while at least one view follows the status, so a view that starts
 * following (a page opened beside the navigation's quiet stream) shows it at once instead of waiting for its own first
 * event; the kept snapshot is dropped when the last follower stops, so nothing stale outlives every stream.
 */
import { useEffect, useState } from "react";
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

/** The working lanes of a snapshot; one from an older supervisor holds only those. */
export function workingLanes(snapshot: SupervisorStatusSnapshot): SupervisorLane[] {
  return snapshot.lanes.filter((lane) => lane.status === undefined || lane.status === "working");
}

/** The open lanes of a snapshot, each until it closes; one without a status, from an older supervisor, is working. */
export function openLanes(snapshot: SupervisorStatusSnapshot): SupervisorLane[] {
  return snapshot.lanes.filter((lane) => lane.status !== "closed");
}

/** The newest snapshot received by any open stream; `null` while no view follows the status. */
let kept: SupervisorStatusSnapshot | null = null;
let followers = 0;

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

export function useSupervisorStatus(active: boolean, { watch = true }: { watch?: boolean } = {}): SupervisorStatusState {
  const m = useMessages();
  const [state, setState] = useState<Omit<SupervisorStatusState, "error"> & { error: unknown }>(() => ({
    snapshot: active ? kept : null,
    error: null,
  }));
  useEffect(() => {
    if (!active) return;
    followers += 1;
    const controller = new AbortController();
    void followWithRetry(
      controller.signal,
      (received) =>
        follow(controller.signal, watch, (snapshot) => {
          received();
          if (kept === null || snapshot.at >= kept.at) kept = snapshot;
          setState({ snapshot, error: null });
        }),
      (error) => setState((previous) => ({ ...previous, error })),
    );
    return () => {
      controller.abort();
      followers -= 1;
      if (followers === 0) kept = null;
    };
  }, [active, watch]);
  const { error, snapshot } = state;
  return { snapshot, error: error instanceof StatusStreamError ? error.display(m) : error instanceof Error ? error.message : error === null ? null : String(error) };
}
