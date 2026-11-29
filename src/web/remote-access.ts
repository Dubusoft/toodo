/**
 * Remote access in Settings > Machines & accounts: `GET /api/remote` reads what the host's remote
 * access is doing (404 on a server without the host) and `POST /api/remote` turns it on or off.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RemoteAccessView, RemoteOp } from "@/lib/remote-access";
import { serverFetch } from "@/web/connection";
import { apiRequest, credentials, failureMessage } from "@/web/session";

const REMOTE_PATH = "/api/remote";
const remoteKey = ["remote-access"] as const;
const WAITING_REFRESH_MS = 2_000;

async function readRemoteAccess(): Promise<RemoteAccessView | null> {
  const signedIn = credentials();
  if (signedIn === null) return null;
  const response = await serverFetch(REMOTE_PATH, { headers: signedIn });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(await failureMessage(response));
  return (await response.json()) as RemoteAccessView;
}

/** The host's remote access while `active`, or `null` when this server has none. */
export function useRemoteAccess(active: boolean) {
  return useQuery({
    queryKey: remoteKey,
    queryFn: readRemoteAccess,
    enabled: active,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return active && (state === "connecting" || state === "starting") ? WAITING_REFRESH_MS : false;
    },
    // The approval page opens in another tab, which hides this one: keep asking so the online address is shown on return.
    refetchIntervalInBackground: true,
  });
}

export function useRemoteAccessChange() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (op: RemoteOp) =>
      (await (
        await apiRequest(REMOTE_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op }) })
      ).json()) as RemoteAccessView,
    onSuccess: (view) => { queryClient.setQueryData(remoteKey, view); },
  });
}
