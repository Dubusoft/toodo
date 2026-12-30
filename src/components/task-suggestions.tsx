import { StatusBadge } from "@/components/task-common";
import type { Task, TaskId } from "@/lib/bindings";

/** How many tasks a list of suggestions holds at most. */
const suggestedTaskCount = 10;

/**
 * The tasks suggested for `query`, what is typed to find a task, newest first: for digits, those
 * whose number starts with them, that number itself first; otherwise those whose title holds the
 * text, so an empty query lists the latest tasks. Tasks `accepts` turns down are left out.
 */
export function suggestedTasks(tasks: readonly Task[], query: string, accepts: (task: Task) => boolean = () => true): Task[] {
  const newestFirst = [...tasks].sort((a, b) => b.id - a.id);
  let matching: Task[];
  if (/^\d+$/.test(query)) {
    const numbered = newestFirst.filter((task) => String(task.id).startsWith(query));
    const exact = numbered.filter((task) => String(task.id) === query);
    matching = [...exact, ...numbered.filter((task) => String(task.id) !== query)];
  } else {
    const text = query.toLocaleLowerCase();
    matching = newestFirst.filter((task) => task.title.toLocaleLowerCase().includes(text));
  }
  const suggested: Task[] = [];
  for (const task of matching) {
    if (suggested.length === suggestedTaskCount) break;
    // Asked only until the list is full: a check may walk the whole task graph.
    if (accepts(task)) suggested.push(task);
  }
  return suggested;
}

/** The whole task number `query` spells when `loaded` does not hold it, such as a task finished long ago, for the server to find. */
export function unloadedNumber(query: string, loaded: readonly Task[]): TaskId | null {
  return /^[1-9]\d*$/.test(query) && !loaded.some((task) => String(task.id) === query) ? Number(query) : null;
}

/** A suggested task as a row: its number, after `workspace` when given, its title, and its status. */
export function TaskSuggestion({ task, byId, workspace }: { task: Task; byId: ReadonlyMap<TaskId, Task>; workspace?: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {workspace !== undefined && <span className="max-w-24 shrink-0 truncate text-muted-foreground">{workspace}</span>}
      <span className="shrink-0 tabular-nums text-muted-foreground">#{task.id}</span>
      <span className="min-w-0 flex-1 truncate">{task.title}</span>
      <StatusBadge task={task} byId={byId} />
    </span>
  );
}
