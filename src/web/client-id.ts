import { CLIENT_HEADER } from "@/lib/api";
import { randomId } from "@/lib/random-id";

/**
 * Names this open app to the server while it runs, so that it knows its own changes among the events (`TasksChanged`,
 * `WorkspacesChanged`).
 */
export const clientId = randomId();

/** The header that names this app in the requests that change tasks or workspaces. */
export const clientHeader = { [CLIENT_HEADER]: clientId };
