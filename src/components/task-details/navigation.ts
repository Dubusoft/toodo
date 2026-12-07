import type { TaskId } from "@/lib/bindings";

/** Lets the details sheet select another task; `canOpen` is false for tasks it does not know, such as deleted ones. */
export type SheetNavigation = { open: (id: TaskId) => void; canOpen: (id: TaskId) => boolean };
