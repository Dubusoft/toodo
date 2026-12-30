import { Badge } from "@astryxdesign/core/Badge";
import { toneBadges } from "@/components/task-common";
import { useMessages } from "@/lib/i18n";
import type { Tone } from "@/lib/status-styles";
import type { SupervisorLane, SupervisorLaneStatus } from "@/lib/supervisor-status";

export const laneTones: Record<SupervisorLaneStatus, Tone> = {
  working: "info",
  paused: "attention",
  "done-claimed": "review",
  "verified-done": "success",
  "not-done": "danger",
  closed: "neutral",
};

/** The status a snapshot gives a lane; one from an older supervisor names working lanes only. */
export const laneStatus = (lane: SupervisorLane): SupervisorLaneStatus => lane.status ?? "working";

/** Whether the lane works: open and under way, and not stopped by a failed model call. */
export const laneRuns = (lane: SupervisorLane): boolean => laneStatus(lane) === "working" && lane.modelStop === undefined;

/** Whether the lane was paused but the turn it was running has not stopped, so it works on until Dori stops it. */
export const laneStillWorks = (lane: SupervisorLane): boolean => laneStatus(lane) === "paused" && lane.stillWorking === true;

/** Whether the lane's work is done and it only stays open for the owner's next message, until `closesAt`. */
export const laneWaits = (lane: SupervisorLane): lane is SupervisorLane & { readonly closesAt: number } =>
  laneStatus(lane) === "done-claimed" && lane.closesAt !== undefined;

export function LaneStatusBadge({ lane, className }: { lane: SupervisorLane; className?: string }) {
  const t = useMessages().app.machines;
  const status = laneStatus(lane);
  const stop = status === "working" ? lane.modelStop : undefined;
  const [tone, label, hint] =
    laneWaits(lane)
      ? ["success", t.laneWaits, t.laneWaitsHint] as const
      : laneStillWorks(lane)
      ? [laneTones.working, t.laneStillWorks, t.laneStillWorksHint] as const
      : stop === undefined
      ? [laneTones[status], t.laneStatus[status], t.laneStatusHint[status]] as const
      : ["danger", t.modelStop[stop], t.modelStopHint[stop]] as const;
  // The badge shows a short label and its title the full meaning. Badge's props omit `title` and a
  // string label becomes the badge's own title, which would cover the wrapper's on hover, so the
  // label goes in as an element and the wrapper, the flex item, carries the title.
  return (
    <span title={hint} className={className}>
      <Badge data-lane-status={status} data-lane-waits={laneWaits(lane) || undefined} data-lane-still-works={laneStillWorks(lane) || undefined} data-model-stop={stop} variant={toneBadges[tone]} label={<>{label}</>} />
    </span>
  );
}
