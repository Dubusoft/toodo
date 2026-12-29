import { CLIENT_HEADER } from "@/lib/api";
import { randomId } from "@/lib/random-id";

/** Names this open app to the server while it runs, so that it knows its own changes among the events (`TasksChanged`). */
export const clientId = randomId();

/** The header that names this app in the requests that change tasks. */
export const clientHeader = { [CLIENT_HEADER]: clientId };
