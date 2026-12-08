/**
 * The server's own update from Settings > General > Version: `GET /api/server-update` tells where it stands and `POST
 * /api/server-update` starts it. The supervisor runs it outside the server, which restarts on the way: a read that gets
 * no answer then, or a 503 while the supervisor starts again, means the update goes on out of sight, so it is read
 * again until the server answers, with the last answer kept meanwhile.
 */
import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ServerUpdateStatus } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { appInfoKey, updateCheckKey } from "@/lib/queries/keys";
import type { Messages } from "@/locales/en";
import { checkForNewBuild } from "@/web/build";
import { isGatewayFailure, serverFetch } from "@/web/connection";
import { credentials, forgetRejected, rejectedByServer } from "@/web/session";

const SERVER_UPDATE_PATH = "/api/server-update";
const serverUpdateKey = ["server-update"] as const;
/** How often a running update is read. */
const POLL_MS = 1_000;
/** How often it is read while the server does not answer, as while it restarts. */
const RECONNECT_MS = 3_000;

type Texts = Messages["settings"]["serverUpdate"];

/** The server gave no answer, or its supervisor none yet: it is likely restarting. */
export class ServerUpdateUnreachable extends Error {}

/** A server from before this route cannot update itself from the app. */
const UNSUPPORTED: ServerUpdateStatus = {
  supported: false, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "",
};

/**
 * Reads the update (`GET`) or starts it (`POST`). A start that starts nothing answers the update as it stands too: the
 * one that runs already, or that this server cannot update itself.
 */
async function call(t: Texts, method: "GET" | "POST"): Promise<ServerUpdateStatus> {
  const signedIn = credentials();
  if (signedIn === null) throw new Error(t.noToken);
  let response: Response;
  try {
    response = await serverFetch(
      SERVER_UPDATE_PATH,
      method === "GET"
        ? { headers: signedIn }
        : { method, headers: { ...signedIn, "content-type": "application/json" }, body: "{}" },
    );
  } catch (error) {
    // `fetch` throws a TypeError when the server does not answer.
    if (error instanceof TypeError) throw new ServerUpdateUnreachable(t.unreachable, { cause: error });
    throw error;
  }
  if (await rejectedByServer(response)) forgetRejected(signedIn);
  if (response.status === 404) return UNSUPPORTED;
  if (response.status === 503 || isGatewayFailure(response)) throw new ServerUpdateUnreachable(t.unreachable);
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === "object" && body !== null && "update" in body) return body.update as ServerUpdateStatus;
  const message = typeof body === "object" && body !== null && "message" in body && typeof body.message === "string" ? `: ${body.message}` : "";
  throw new Error(t.requestFailed(response.status, message));
}

/**
 * The server's update: read once mounted and again whenever it is shown (`active`), every second while it runs, and
 * every 3 seconds while the server does not answer during it, or, shown, before it ever answered. When an update seen
 * running ends, the server's version and update check are read again, and the app checks for the build the server now
 * serves, which the update banner then offers.
 */
export function useServerUpdate(active: boolean) {
  const t = useMessages().settings.serverUpdate;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: serverUpdateKey,
    queryFn: () => call(t, "GET"),
    retry: false,
    refetchInterval: ({ state: { data, error } }) =>
      error instanceof ServerUpdateUnreachable
        ? data?.state === "running" || (data === undefined && active) ? RECONNECT_MS : false
        : error === null && data?.state === "running" ? POLL_MS : false,
  });
  const { refetch } = query;
  useEffect(() => {
    if (active) void refetch({ cancelRefetch: false });
  }, [active, refetch]);
  const state = query.data?.state;
  const last = useRef(state);
  useEffect(() => {
    const ended = last.current === "running" && state !== undefined && state !== "running";
    last.current = state;
    if (!ended) return;
    void queryClient.invalidateQueries({ queryKey: appInfoKey });
    void queryClient.invalidateQueries({ queryKey: updateCheckKey });
    void checkForNewBuild();
  }, [state, queryClient]);
  return query;
}

/**
 * Starts the update. Its answer, the update as it then stands, replaces the one read, and a read still on its way is
 * dropped, so it cannot bring back the state from before the start; after a failed start the update is read again, as
 * the start may have reached the server.
 */
export function useStartServerUpdate() {
  const t = useMessages().settings.serverUpdate;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => call(t, "POST"),
    onMutate: () => queryClient.cancelQueries({ queryKey: serverUpdateKey }),
    onSuccess: (update) => queryClient.setQueryData(serverUpdateKey, update),
    onError: () => queryClient.invalidateQueries({ queryKey: serverUpdateKey }),
  });
}
