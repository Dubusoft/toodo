import type { TaskEvent, TaskMilestones } from "@/lib/api";

/** The milestones of a status history, oldest event first, as the server derives them (docs/architecture.md). */
export function milestonesOf(timeline: readonly TaskEvent[]): TaskMilestones {
  const milestones: TaskMilestones = {
    plannedAt: null,
    startedAt: null,
    reviewAt: null,
    completedAt: null,
    reopenedAt: null,
    pausedAt: null,
    lastReviewAt: null,
    activeSeconds: 0,
    pauseCount: 0,
  };
  let activeSince: number | null = null;
  for (const event of timeline) {
    if (activeSince !== null) milestones.activeSeconds += event.at - activeSince;
    activeSince = event.status === "in_progress" || event.status === "in_review" ? event.at : null;
    switch (event.status) {
      case "planned":
        milestones.plannedAt ??= event.at;
        if (event.reopened) {
          milestones.reopenedAt = event.at;
          milestones.completedAt = null;
        } else if (milestones.startedAt !== null) {
          milestones.pausedAt = event.at;
          milestones.pauseCount += 1;
        }
        break;
      case "in_progress":
        milestones.startedAt ??= event.at;
        milestones.pausedAt = null;
        break;
      case "in_review":
        milestones.reviewAt ??= event.at;
        milestones.lastReviewAt = event.at;
        milestones.pausedAt = null;
        break;
      case "done":
        milestones.completedAt = event.at;
        break;
    }
  }
  return milestones;
}
