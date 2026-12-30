/** The name the supervisor saves a closed lane's last workflow under on the lane's task, `lane-dag-<key>.json`. */
const SAVED_DAG_NAME = /^lane-dag-(.+)\.json$/;

/** The key of the closed lane whose workflow the task's file `name` saves, or `null` for any other file. */
export function savedDagLane(name: string): string | null {
  return SAVED_DAG_NAME.exec(name)?.[1] ?? null;
}
