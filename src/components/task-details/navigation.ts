import type { TaskId } from "@/lib/bindings";

/** Lets the details sheet select another task on the timeline; `canOpen` is false for tasks the filters hide. */
export type SheetNavigation = { open: (id: TaskId) => void; canOpen: (id: TaskId) => boolean };
