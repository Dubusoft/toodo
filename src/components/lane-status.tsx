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

export function LaneStatusBadge({ lane, className }: { lane: SupervisorLane; className?: string }) {
  const t = useMessages().app.machines;
  const status = laneStatus(lane);
  // The badge shows a short label and its title the full meaning. Badge's props omit `title` and a
  // string label becomes the badge's own title, which would cover the wrapper's on hover, so the
  // label goes in as an element and the wrapper, the flex item, carries the title.
  return (
    <span title={t.laneStatusHint[status]} className={className}>
      <Badge data-lane-status={status} variant={toneBadges[laneTones[status]]} label={<>{t.laneStatus[status]}</>} />
    </span>
  );
}
