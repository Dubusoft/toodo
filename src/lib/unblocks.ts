// What finishing a task frees: the unfinished tasks that wait on it, and the nearest due date
// among them. The web app's Ready list and MCP's list_tasks order ready tasks by it, so this
// module imports nothing and the server reads it as it is.

/** The fields of a task the dependency graph needs; the app's and the server's tasks both fit. */
export type GraphTask = {
  id: number;
  status: string;
  dependsOn: Iterable<number>;
  /** `YYYY-MM-DD`, or null. */
  dueDate: string | null;
};

export type Unblocks = {
  /** Unfinished tasks that depend on the task, directly or through other unfinished tasks. */
  count: number;
  /** The earliest due date among them; null when none has one. */
  due: string | null;
  /** The task with that due date, the lowest ID on a tie; null with `due`. */
  dueTask: number | null;
};

/**
 * What each task among `tasks` unblocks, as a function of its ID. The dependents are indexed
 * once, so asking for many tasks costs a walk of each one's downstream only. Done tasks are
 * neither counted nor walked through; a task missing from `tasks` unblocks nothing.
 */
export function unblocksOf(tasks: Iterable<GraphTask>): (id: number) => Unblocks {
  const byId = new Map<number, GraphTask>();
  const dependents = new Map<number, number[]>();
  for (const task of tasks) {
    byId.set(task.id, task);
    if (task.status === "done") continue;
    for (const prerequisite of new Set(task.dependsOn)) {
      const waiting = dependents.get(prerequisite);
      if (waiting === undefined) dependents.set(prerequisite, [task.id]);
      else waiting.push(task.id);
    }
  }
  return (id) => {
    const reached = new Set<number>();
    const pending = [id];
    let due: string | null = null;
    let dueTask: number | null = null;
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      for (const other of dependents.get(current) ?? []) {
        if (other === id || reached.has(other)) continue;
        reached.add(other);
        pending.push(other);
        const date = byId.get(other)?.dueDate ?? null;
        if (date !== null && (due === null || date < due || (date === due && other < dueTask!))) {
          due = date;
          dueTask = other;
        }
      }
    }
    return { count: reached.size, due, dueTask };
  };
}

const shared = new WeakMap<readonly GraphTask[], (id: number) => Unblocks>();

/**
 * `unblocksOf(tasks)`, indexed once per array, so the Ready list's order and each of its rows
 * share one index instead of each building their own. The array must not change once asked
 * about, as the web app's loaded tasks do not: a change arrives as a new array.
 */
export function sharedUnblocksOf(tasks: readonly GraphTask[]): (id: number) => Unblocks {
  let unblocks = shared.get(tasks);
  if (unblocks === undefined) {
    const calculate = unblocksOf(tasks);
    const results = new Map<number, Unblocks>();
    unblocks = (id) => {
      const cached = results.get(id);
      if (cached !== undefined) return cached;
      const result = calculate(id);
      results.set(id, result);
      return result;
    };
    shared.set(tasks, unblocks);
  }
  return unblocks;
}

/**
 * The order of "what to start next": tasks freeing work with the nearest due date first, then
 * those freeing the most tasks, then by ascending ID.
 */
export function compareUnblocks(a: { id: number; unblocks: Unblocks }, b: { id: number; unblocks: Unblocks }): number {
  const dueA = a.unblocks.due;
  const dueB = b.unblocks.due;
  if (dueA !== dueB) {
    if (dueA === null) return 1;
    if (dueB === null) return -1;
    return dueA < dueB ? -1 : 1;
  }
  return b.unblocks.count - a.unblocks.count || a.id - b.id;
}
