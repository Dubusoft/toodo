// Browser notifications about task status changes.
export const alerts = {
  /** A done task by its resolution where an alert tells them apart; other statuses are `tasks.statuses`. */
  statuses: {
    done: "Done",
    completed: "Completed",
  },
  started: "Task started",
  awaitingCompletion: "Task awaiting completion",
  concluded: "Task concluded without merging",
  done: "Task done",
  paused: "Task paused",
  changed: "Task status changed",
};
