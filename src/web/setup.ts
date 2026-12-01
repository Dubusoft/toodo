/**
 * First-run setup of `toodo-server`. A server opened directly before anyone set it up (no server password, no device
 * ever signed in, remote access off) lets the browser that opens it choose how it is run: self-hosted, where that
 * browser sets the server password and signs in with it, or hosted, where the owner signs in on toodo.dev and approves
 * this machine for remote access through the relay. A request the relay forwards never sees setup.
 */
import { DEFAULT_REMOTE_SERVICE } from "@/lib/remote-access";
import { DEFAULT_ACCESS, type DeviceAccess } from "@/web/devices";
import { activeServer } from "@/web/server";
import { failureMessage } from "@/web/session";

/**
 * What `GET /api/setup` says: whether the server still waits to be set up (`needed`), whether it takes its password
 * from this browser (`password`: over HTTPS, on its own machine, or from a private network, as for a password
 * sign-in), whether it can start the hosted setup from here (`hosted`), and whether this browser, on another device
 * than the server, must send the setup code that `toodo init` and the server's log print on its machine (`code`).
 */
export type SetupState = { readonly needed: boolean; readonly password: boolean; readonly hosted: boolean; readonly code: boolean };

/** The fewest characters the server takes as its password (`passwordProblem` on the server). */
export const MIN_PASSWORD_LENGTH = 12;

/** toodo.dev's sign-in, where the hosted setup goes when this server cannot start it from here. */
const ACCOUNT_SIGN_IN_URL = `${DEFAULT_REMOTE_SERVICE}/account/?mode=signin`;

/** Whether the server waits to be set up. A server from before setup cannot say, and fails this. */
export async function setupState(): Promise<SetupState> {
  const response = await activeServer.fetch("/api/setup");
  if (!response.ok) throw new Error(await failureMessage(response));
  const { needed, password, hosted, code } = (await response.json()) as Partial<Record<keyof SetupState, unknown>>;
  return { needed: needed === true, password: password === true, hosted: hosted === true, code: code === true };
}

/** How a setup went on: this browser signed in with its device token, or another browser claimed the server first. */
export type PasswordSetup = { readonly kind: "signedIn"; readonly token: string } | { readonly kind: "claimed" };

/** Sets the server password and signs this browser in with it as a device named `label` with `access`, as a sign-in with
 * that password would; `setupCode` is the server's setup code, which a browser on another device sends. */
export async function setUpWithPassword(
  password: string,
  label: string,
  access: DeviceAccess = DEFAULT_ACCESS,
  setupCode?: string,
): Promise<PasswordSetup> {
  const response = await activeServer.fetch("/api/setup/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      password,
      label,
      scope: access.scope,
      expiresInDays: access.expiresInDays,
      ...(setupCode === undefined ? {} : { setupCode }),
    }),
  });
  if (response.status === 409) return { kind: "claimed" };
  if (!response.ok) throw new Error(await failureMessage(response));
  return { kind: "signedIn", token: ((await response.json()) as { token: string }).token };
}

/** Where the hosted setup goes on: the toodo.dev page to open, or nowhere once another browser claimed the server. */
export type HostedSetup = { readonly kind: "open"; readonly url: string } | { readonly kind: "claimed" };

/**
 * Starts the hosted setup of a server in `state`: the server starts signing this machine in to toodo.dev and names the
 * page where the owner signs in and approves it. A server that cannot start it, such as one run without remote access,
 * sends the owner to toodo.dev's sign-in instead. `setupCode` is the server's setup code, which a browser on another
 * device sends.
 */
export async function startHostedSetup(state: SetupState, setupCode?: string): Promise<HostedSetup> {
  if (!state.hosted) return { kind: "open", url: ACCOUNT_SIGN_IN_URL };
  const response = await activeServer.fetch(
    "/api/setup/hosted",
    setupCode === undefined
      ? { method: "POST" }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ setupCode }) },
  );
  if (response.status === 404) return { kind: "open", url: ACCOUNT_SIGN_IN_URL };
  if (response.status === 409) return { kind: "claimed" };
  if (!response.ok) throw new Error(await failureMessage(response));
  return { kind: "open", url: ((await response.json()) as { signInUrl: string }).signInUrl };
}
