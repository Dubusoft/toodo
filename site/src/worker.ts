import { HOST_ID_PATTERN } from "../../src/lib/relay/wire.ts";
import { isRelayApp, MACHINE_ROLES, SIGN_IN_PROVIDERS } from "../../src/lib/remote-access.ts";
import type { AccountSessionReply, ConnectApproveReply, MachineRole, RelayMachinesReply, SignInProvider } from "../../src/lib/remote-access.ts";
import { githubSetupPath, grantLink, issueLinkCode, nativeNoMachine, nativeOpenPath, nativeServerOffline, redeemGrant, takeLinkCode } from "./account-links.ts";
import { account, deleteAccount, disconnect, expireDeletedAccounts, linkedMachine, logout, renew, session, signedIn } from "./accounts.ts";
import type { MachineRow } from "./accounts.ts";
import type { RevokeApple, User } from "./accounts.ts";
import { equalDigest, hash } from "./crypto.ts";
import { approve, deny, details, parseUserCode, poll, start } from "./devices.ts";
import { downloads, downloadTarget } from "./downloads.ts";
import { accountGitHub, ackEvents, bindInstallation, expireGitHubEvents, pullEvents, receiveWebhook, serverGitHub,
  unbindInstallation }
  from "./github.ts";
import type { GitHubWebhookConfig } from "./github.ts";
import { installationAccount, redeliverFailed } from "./github-app.ts";
import { issueInstallationToken } from "./github-tokens.ts";
import type { GitHubAppConfig, Send } from "./github-app.ts";
import { adminView, assign, checkMachine, handleName, Handles, machineHandle, owned, ownedMachine } from "./handles.ts";
import { ApiError, bearer, body, emptyBody, json, ok, origin, text } from "./http.ts";
import { begin, finish, providers, revokeApple } from "./oauth.ts";
import type { OAuthConfig } from "./oauth.ts";
import { endUplinks } from "./relay.ts";
import type { RelayHosts } from "./relay.ts";
import { status, Store } from "./store.ts";
import type { D1, HandleRow } from "./store.ts";

type Env = OAuthConfig & GitHubWebhookConfig & GitHubAppConfig & {
  readonly DB: D1;
  readonly HOSTS: RelayHosts;
  readonly REMOTE_SUFFIX: string;
  readonly ADMIN_TOKEN?: string;
};

/**
 * `GET /api/v1/account/open?host=<hostId>`, a link the app's sign-in screen follows: the account's machine at that host
 * id, opened with a grant that signs the browser in there. Without `host`, the header's Open Toodo, it lands where a
 * sign-in does: the primary machine while the handle is online, else the account page. A browser not signed in goes to
 * sign in first, which opens the primary machine the same way; a host id the account does not hold goes to the account
 * page.
 *
 * With `native=1`, the desktop app's sign-in in the system browser, the machine opens in the app instead: the answer
 * is its deep link `toodo://open#host=<hostId>&grant=<grant>`, the relay link's hash under the app's scheme. A browser
 * not signed in carries the request through the sign-in as the account page's `next`, so the sign-in comes back here
 * and ends at the same deep link. A `host` the account does not hold, one the app kept from before a logout or a
 * re-link, or another account's, opens the account's primary machine as a request without `host` does: the app only
 * asks for its account's machine, and the grant is still for a host of the signed-in account. When the account has no
 * machine online, the app is still where the sign-in ends: `toodo://open#error=machine` brings it back to say so, with
 * `&server=offline` when the account has a server that is not online, so the app offers to install one only to an
 * account without a server. The web keeps its account page fallbacks.
 *
 * With `native=1&prompt=select_account`, which the apps' own sign-in sends, a browser that is still signed in gets
 * no grant: it goes to the account page's chooser (`choose=1`) with the same `next`, which continues as this account or
 * signs out to sign in with another, so logging out of the app never leaves the browser's account the only one it can
 * sign in to. Signed out, or with an invalid host, the request goes on as without `prompt`.
 */
async function openHost(store: Store, handles: Handles, request: Request, env: Env): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const host = query.get("host");
  const native = query.get("native") === "1";
  let user: User;
  try {
    user = await session(store, request);
  } catch (error) { // no-excuse-ok: catch (a browser without a session signs in first)
    if (!(error instanceof ApiError && error.code === "unauthorized")) throw error;
    const next = native ? nativeOpenPath(host) : null;
    return seeOther(`${env.SERVICE_ORIGIN}/account/?mode=signin${next === null ? "" : `&next=${encodeURIComponent(next)}`}`);
  }
  const choose = native && query.get("prompt") === "select_account" ? nativeOpenPath(host) : null;
  if (choose !== null) {
    return seeOther(`${env.SERVICE_ORIGIN}/account/?mode=signin&choose=1&next=${encodeURIComponent(choose)}`, await renew(store, request));
  }
  const named = host === null ? null : await grantLink(store, user.id, host, native);
  const opened = named ?? (host === null || native ? await handles.home(user.id, native) : null);
  const missing = async () => native
    ? await handles.hasServer(user.id) ? nativeServerOffline : nativeNoMachine
    : host === null ? `${env.SERVICE_ORIGIN}/account/` : `${env.SERVICE_ORIGIN}/account/?error=machine`;
  const link = opened ?? await missing();
  return seeOther(link, await renew(store, request));
}

/**
 * `GET /api/v1/github/setup`, the GitHub App's Setup URL: GitHub sends the browser here after an installation with an
 * OAuth `code`. The installation is bound to the signed-in account only when that user can see it on GitHub, so one
 * account cannot claim another's installation. A browser without a session signs in first and, when the request has
 * a `code` to bind with, comes back here through the sign-in's `next`; `setup_action=request` (an organization still
 * has to approve) binds nothing, and neither does an installation another account bound. Every outcome is a redirect
 * to the account page or the sign-in.
 */
async function githubSetup(store: Store, request: Request, env: Env, send: Send): Promise<Response> {
  const query = new URL(request.url).searchParams;
  let user: User;
  try {
    user = await session(store, request);
  } catch (error) { // no-excuse-ok: catch (a browser without a session signs in first)
    if (!(error instanceof ApiError && error.code === "unauthorized")) throw error;
    const next = githubSetupPath(query);
    return seeOther(`${env.SERVICE_ORIGIN}/account/?mode=signin${next === null ? "" : `&next=${encodeURIComponent(next)}`}`);
  }
  const back = async (result: string) => seeOther(`${env.SERVICE_ORIGIN}/account/?github=${result}`, await renew(store, request));
  if (query.get("setup_action") === "request") return await back("requested");
  const code = query.get("code");
  const installation = Number(query.get("installation_id"));
  if (!code || !Number.isSafeInteger(installation) || installation <= 0 || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return await back("error");
  }
  let login: string | null;
  try {
    login = await installationAccount(env, send, code, installation);
  } catch (error) { // no-excuse-ok: catch (GitHub failing ends the browser's setup on the account page)
    if (!(error instanceof ApiError && error.code === "upstream")) throw error;
    login = null;
  }
  if (login === null || !await bindInstallation(store, user.id, installation, login)) return await back("error");
  return await back("connected");
}

/**
 * `POST /api/v1/account/logout`: ends the browser's session, signed in or not. The apps at `RELAY_APPS` call it too, with
 * the cookie they share as toodo.dev sites, so that logging out there leaves no account session for toodo.dev to sign
 * the browser back in with; its answer lets that origin read it.
 */
async function accountLogout(store: Store, request: Request, env: Env): Promise<Response> {
  const app = request.headers.get("Origin");
  if (!isRelayApp(app)) origin(request, env.SERVICE_ORIGIN);
  await emptyBody(request);
  const reply = await logout(store, request);
  if (isRelayApp(app)) {
    reply.headers.set("Access-Control-Allow-Origin", app);
    reply.headers.set("Access-Control-Allow-Credentials", "true");
    reply.headers.set("Vary", "Origin");
  }
  return reply;
}

function seeOther(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 303, headers });
}

function signInProvider(name: string): SignInProvider | null {
  return SIGN_IN_PROVIDERS.find(provider => provider === name) ?? null;
}

/** The role a `POST /connect` names, null for a machine from before it was sent. */
function machineRole(input: Record<string, unknown>): MachineRole | null {
  const role = input["role"];
  if (role === undefined) return null;
  const known = MACHINE_ROLES.find(name => name === role);
  if (known === undefined) throw new ApiError("bad_request", "role must be server or runner.");
  return known;
}

/** `GET /api/v1/account/session`: answers signed out as well, so a page can draw its header without an error. */
async function accountSession(store: Store, handles: Handles, request: Request, env: Env): Promise<Response> {
  let user: User | null = null;
  if (signedIn(request)) {
    try {
      user = await session(store, request);
    } catch (error) { // no-excuse-ok: catch (an expired session reads as signed out)
      if (!(error instanceof ApiError && error.code === "unauthorized")) throw error;
    }
  }
  const reply: AccountSessionReply = { account: user && await account(store, handles, user), providers: providers(env) };
  return json(reply, 200, user ? await renew(store, request) : new Headers());
}

export function worker({ send = fetch, now = () => Math.floor(Date.now() / 1000) }: {
  /** Reaches the sign-in providers' token endpoints. */
  readonly send?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
} = {}) {
  return {
    /**
     * The Cron trigger: ends the uplinks of unlinked machines and suspended handles the relay could not end before,
     * drops events and deleted accounts' handles and audit entries past their retention, then asks GitHub to redeliver
     * webhooks that failed.
     */
    async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
      await endUplinks(new Store(env.DB, now), env.HOSTS);
      await expireGitHubEvents(new Store(env.DB, now));
      await expireDeletedAccounts(new Store(env.DB, now));
      await redeliverFailed(env, send, now() * 1000);
    },
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        const path = new URL(request.url).pathname;
        const store = new Store(env.DB, now);
        const handles = new Handles(store);
        const revoke: RevokeApple = token => revokeApple(env, token, send, now());
        const target = /^\/download\/([^/]+)$/.exec(path)?.[1];
        if (target !== undefined && request.method === "GET") return await downloadTarget(target);
        if (!path.startsWith("/api/v1/")) throw new ApiError("not_found", "Endpoint not found.");
        const route = path.slice("/api/v1".length);
        const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const { method } = request;

        switch (`${method} ${route}`) {
          case "POST /connect": {
            const input = await body(request);
            const machine = text(input, "machine", 120);
            const role = machineRole(input);
            // A link code from the account's install command approves the request for that account right away.
            const linkedTo = input["linkCode"] === undefined ? null : await takeLinkCode(store, text(input, "linkCode", 64));
            const started = await start(store, { machine, role, origin: env.SERVICE_ORIGIN, ip });
            if (linkedTo !== null) {
              const { handle } = await assign(store, linkedTo, env.REMOTE_SUFFIX);
              await approve(handles, { code: started.userCode, name: handle, userId: linkedTo });
            }
            return json(started);
          }
          case "GET /downloads":
            return await downloads(env.SERVICE_ORIGIN);
          case "POST /connect/token":
            return json(await poll(store, text(await body(request), "deviceCode", 64)));
          case "GET /account/session":
            return await accountSession(store, handles, request, env);
          case "GET /account/open":
            return await openHost(store, handles, request, env);
          case "POST /account/logout":
            return await accountLogout(store, request, env);
          // GitHub's webhooks and the account's server reach these without a browser's Origin or session.
          case "GET /github/setup":
            return await githubSetup(store, request, env, send);
          case "POST /github/webhook":
            return await receiveWebhook(store, request, env);
          case "GET /github/events":
            return await pullEvents(store, request);
          case "POST /github/events/ack":
            return await ackEvents(store, request);
          case "GET /github/installations":
            return await serverGitHub(store, request, env, send, now());
          case "POST /github/installation-token":
            return await issueInstallationToken(store, request, env, send, now());
        }

        const auth = /^\/auth\/([^/]+)(\/callback)?$/.exec(route);
        const provider = signInProvider(auth?.[1] ?? "");
        if (auth) {
          if (provider && !auth[2] && method === "POST") {
            origin(request, env.SERVICE_ORIGIN);
            return await begin(store, request, env, provider, ip);
          }
          if (provider && auth[2] && method === (provider === "apple" ? "POST" : "GET")) {
            return await finish(handles, request, env, provider, send, env.REMOTE_SUFFIX);
          }
          throw new ApiError("not_found", "Endpoint not found.");
        }

        if (method === "POST" && route === "/relay/host") {
          // relay.toodo.dev asks this for each host uplink: only a machine linked to an active handle may use the relay.
          // The relay checked the host's key proof first, so the host id it names is the machine's own.
          const { row, digest } = await machineHandle(store, bearer(request));
          const hostId = text(await body(request), "hostId", 26);
          if (!HOST_ID_PATTERN.test(hostId)) throw new ApiError("bad_request", "Invalid hostId.");
          // The machine may have been unlinked, or its handle suspended, since its token was read. Then it is refused
          // here and takes no host id from another machine; when that happens after this batch, it has the host id its
          // uplink is ended by.
          const allowed = `EXISTS (SELECT 1 FROM machine_links JOIN handles USING (handle)
            WHERE token_hash = ? AND status = 'active')`;
          const [linked] = await store.db.batch<Pick<HandleRow, "status">>([
            store.sql("SELECT status FROM machine_links JOIN handles USING (handle) WHERE token_hash = ?", digest),
            store.sql(`UPDATE machine_links SET host_id = NULL WHERE host_id = ? AND token_hash IS NOT ? AND ${allowed}`,
              hostId, digest, digest),
            store.sql(`UPDATE machine_links SET host_id = ? WHERE token_hash = ? AND host_id IS NOT ? AND ${allowed}`,
              hostId, digest, hostId, digest),
          ]);
          const handle = linked?.results[0];
          if (!handle) throw new ApiError("unauthorized", "A valid machine token is required.");
          if (handle.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
          return json({ handle: row.handle });
        }

        if (method === "POST" && route === "/relay/grant") {
          // A machine checks the grant a browser brought before it gives the browser a device token.
          const { row, digest } = await machineHandle(store, bearer(request));
          if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
          await redeemGrant(store, row, digest, text(await body(request), "grant", 64));
          return json({ handle: row.handle });
        }

        if (method === "POST" && route === "/relay/link-code") {
          // A linked machine links another of its owner's machines without a sign-in: the Dori runner a pasted command
          // adds from it, which then reaches the supervisor through the relay when no private address does.
          const { row } = await machineHandle(store, bearer(request));
          if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
          if (row.user_id === null) throw new ApiError("unauthorized", "This machine's handle has no account.");
          await emptyBody(request);
          return json(await issueLinkCode(store, row.user_id));
        }

        if (method === "GET" && route === "/relay/machines") {
          const { row, digest } = await machineHandle(store, bearer(request));
          const machines = await store.sql(`SELECT id, name, host_id, is_primary, runner, token_hash = ? AS self FROM machine_links
            WHERE handle = ? AND token_hash IS NOT NULL ORDER BY id`, digest, row.handle)
            .all<MachineRow & { readonly self: number }>();
          const reply: RelayMachinesReply = {
            handle: row.handle,
            machines: machines.results.map(machine => ({ ...linkedMachine(machine), self: machine.self === 1 })),
          };
          return json(reply);
        }

        if (route.startsWith("/remote/") || route === "/remote") {
          const { row, digest } = await machineHandle(store, bearer(request));
          switch (`${method} ${route}`) {
            case "GET /remote": return json(status(row));
            case "POST /remote/enable": {
              // Hosts that ran a connector still send the port it pointed at; nothing reads it. Hosts from before `app`
              // send none.
              const app = (await body(request))["app"];
              if (app !== undefined && !isRelayApp(app)) throw new ApiError("bad_request", "Invalid app.");
              return json(await store.lock(row.handle, async locked => {
                return handles.enable(locked, await checkMachine(store, locked.handle, digest), app ?? null);
              }));
            }
            case "POST /remote/disable":
            case "POST /remote/forget":
              await emptyBody(request);
              await store.lock(row.handle, async locked => {
                const machine = await checkMachine(store, locked.handle, digest);
                if (route === "/remote/forget") await handles.unlink(locked, machine);
                else await handles.disable(locked, machine);
              });
              if (route === "/remote/forget") await endUplinks(store, env.HOSTS);
              return json(ok);
          }
        } else if (route.startsWith("/admin/")) {
          if (!env.ADMIN_TOKEN || !equalDigest(await hash(bearer(request)), await hash(env.ADMIN_TOKEN))) {
            await store.limit(`admin:${ip}`, 10, 900);
            throw new ApiError("unauthorized", "A valid admin token is required.");
          }
          const admin = /^\/admin\/handles\/([^/]+)(\/suspend|\/unsuspend)?$/.exec(route);
          if (admin?.[1]) {
            const name = handleName(admin[1]);
            switch (`${method} ${admin[2] ?? ""}`) {
              case "GET ": return json(adminView(await store.handle(name)));
              case "POST /suspend": {
                const reason = text(await body(request), "reason", 512);
                await store.lock(name, row => handles.suspend(row, reason));
                await endUplinks(store, env.HOSTS);
                return json(ok);
              }
              case "POST /unsuspend":
                await emptyBody(request);
                await store.lock(name, row => handles.unsuspend(row));
                return json(ok);
            }
          }
        } else {
          if (method !== "GET") origin(request, env.SERVICE_ORIGIN);
          const user = await session(store, request);
          switch (`${method} ${route}`) {
            case "GET /account": return json(await account(store, handles, user), 200, await renew(store, request));
            case "DELETE /account": {
              await emptyBody(request);
              const reply = await deleteAccount(store, user, revoke);
              await endUplinks(store, env.HOSTS);
              return reply;
            }
            case "POST /account/link-code":
              await emptyBody(request);
              return json(await issueLinkCode(store, user.id));
            case "GET /account/github":
              return json(await accountGitHub(store, user.id, env, send, now()));
            case "DELETE /account/identities/google":
            case "DELETE /account/identities/apple": {
              await emptyBody(request);
              await disconnect(store, user, route.endsWith("/apple") ? "apple" : "google", revoke);
              return json(ok);
            }
            case "POST /connect/approve": {
              const code = parseUserCode(text(await body(request), "userCode", 9));
              // An account that released its handle, or signed in before handles were assigned, gets one now.
              const { handle } = await assign(store, user.id, env.REMOTE_SUFFIX);
              const reply: ConnectApproveReply = { machineId: await approve(handles, { code, name: handle, userId: user.id }) };
              return json(reply);
            }
            case "POST /connect/deny":
              await deny(store, parseUserCode(text(await body(request), "userCode", 9)));
              return json(ok);
          }
          const machine = /^\/account\/machines\/(\d{1,15})$/.exec(route)?.[1];
          if (machine && method === "DELETE") {
            await emptyBody(request);
            const held = await store.sql("SELECT handle FROM handles WHERE user_id = ?", user.id).first<{ readonly handle: string }>();
            if (!held) throw new ApiError("not_found", "Machine not found.");
            await store.lock(held.handle, async row => {
              owned(row, user.id);
              await handles.unlink(row, await ownedMachine(store, row.handle, Number(machine)));
            });
            await endUplinks(store, env.HOSTS);
            return json(ok);
          }
          const installation = /^\/account\/github\/installations\/(\d{1,15})$/.exec(route)?.[1];
          if (installation && method === "DELETE") {
            await emptyBody(request);
            await unbindInstallation(store, user.id, Number(installation));
            return json(ok);
          }
          const code = /^\/connect\/([^/]+)$/.exec(route)?.[1];
          if (method === "GET" && code) return json(await details(store, parseUserCode(code)));
        }
        throw new ApiError("not_found", "Endpoint not found.");
      } catch (error) { // no-excuse-ok: catch (sanitize unexpected errors at the HTTP boundary)
        if (error instanceof ApiError) return error.response();
        return json({ error: "upstream", message: "The service could not complete the request. Try again." }, 500);
      }
    },
  };
}

export default worker();
