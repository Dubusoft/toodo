import { HOST_ID_PATTERN } from "../../src/lib/relay/wire.ts";
import { SIGN_IN_PROVIDERS } from "../../src/lib/remote-access.ts";
import type { AccountSessionReply, RelayMachinesReply, SignInProvider } from "../../src/lib/remote-access.ts";
import { grantLink, issueLinkCode, redeemGrant, takeLinkCode } from "./account-links.ts";
import { account, disconnect, logout, renew, session, signedIn } from "./accounts.ts";
import type { User } from "./accounts.ts";
import { equalDigest, hash } from "./crypto.ts";
import { approve, deny, details, parseUserCode, poll, start } from "./devices.ts";
import { adminView, assign, checkMachine, handleName, Handles, machineHandle, owned, ownedMachine } from "./handles.ts";
import { ApiError, bearer, body, emptyBody, json, ok, origin, text } from "./http.ts";
import { begin, finish, providers } from "./oauth.ts";
import type { OAuthConfig } from "./oauth.ts";
import { status, Store } from "./store.ts";
import type { D1 } from "./store.ts";

type Env = OAuthConfig & {
  readonly DB: D1;
  readonly ASSETS: Pick<Fetcher, "fetch">;
  readonly REMOTE_SUFFIX: string;
  readonly ADMIN_TOKEN?: string;
};

/**
 * `/`: a signed-in account whose handle is online goes to its own Toodo on the app; everyone else, and `/?home`, gets the
 * landing page. The answer depends on the session cookie, so caches keep it per browser.
 */
async function home(request: Request, env: Env, store: Store, handles: Handles): Promise<Response> {
  const cookie = signedIn(request);
  let headers = new Headers();
  if (cookie && (request.method === "GET" || request.method === "HEAD") && !new URL(request.url).searchParams.has("home")) {
    try {
      const user = await session(store, request);
      headers = await renew(store, request);
      const address = await handles.home(user.id);
      if (address) {
        headers.set("Location", address);
        headers.set("Cache-Control", "no-store");
        headers.set("Vary", "Cookie");
        return new Response(null, { status: 302, headers });
      }
    } catch (error) { // no-excuse-ok: catch (the landing page answers even when the session or the handle cannot be checked)
      if (!(error instanceof ApiError && error.code === "unauthorized")) {
        console.error(`home: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      }
    }
  }
  const page = await env.ASSETS.fetch(request);
  const reply = new Headers(page.headers);
  reply.append("Vary", "Cookie");
  if (cookie) reply.set("Cache-Control", "private, no-cache");
  const renewal = headers.get("Set-Cookie");
  if (renewal) reply.append("Set-Cookie", renewal);
  return new Response(page.body, { status: page.status, statusText: page.statusText, headers: reply });
}

/**
 * `GET /api/v1/account/open?host=<hostId>`, a link the app's sign-in screen and the account menu follow: the account's
 * machine at that host id, opened with a grant that signs the browser in there. A browser not signed in goes to sign
 * in first, which opens the primary machine the same way; a host id the account does not hold goes to the account page.
 */
async function openHost(store: Store, request: Request, env: Env): Promise<Response> {
  let user: User;
  try {
    user = await session(store, request);
  } catch (error) { // no-excuse-ok: catch (a browser without a session signs in first)
    if (!(error instanceof ApiError && error.code === "unauthorized")) throw error;
    return seeOther(`${env.SERVICE_ORIGIN}/account/?mode=signin`);
  }
  const link = await grantLink(store, user.id, new URL(request.url).searchParams.get("host") ?? "");
  return seeOther(link ?? `${env.SERVICE_ORIGIN}/account/?error=machine`, await renew(store, request));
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
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        const path = new URL(request.url).pathname;
        const store = new Store(env.DB, now);
        const handles = new Handles(store);
        if (path === "/") return await home(request, env, store, handles);
        if (!path.startsWith("/api/v1/")) throw new ApiError("not_found", "Endpoint not found.");
        const route = path.slice("/api/v1".length);
        const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const { method } = request;

        switch (`${method} ${route}`) {
          case "POST /connect": {
            const input = await body(request);
            const machine = text(input, "machine", 120);
            // A link code from the account's install command approves the request for that account right away.
            const linkedTo = input["linkCode"] === undefined ? null : await takeLinkCode(store, text(input, "linkCode", 64));
            const started = await start(store, { machine, origin: env.SERVICE_ORIGIN, ip });
            if (linkedTo !== null) {
              const { handle } = await assign(store, linkedTo, env.REMOTE_SUFFIX);
              await approve(handles, { code: started.userCode, name: handle, userId: linkedTo });
            }
            return json(started);
          }
          case "POST /connect/token":
            return json(await poll(store, text(await body(request), "deviceCode", 64)));
          case "GET /account/session":
            return await accountSession(store, handles, request, env);
          case "GET /account/open":
            return await openHost(store, request, env);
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
          if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
          const hostId = text(await body(request), "hostId", 26);
          if (!HOST_ID_PATTERN.test(hostId)) throw new ApiError("bad_request", "Invalid hostId.");
          await store.db.batch([
            store.sql("UPDATE machine_links SET host_id = NULL WHERE host_id = ? AND token_hash IS NOT ?", hostId, digest),
            store.sql("UPDATE machine_links SET host_id = ? WHERE token_hash = ? AND host_id IS NOT ?", hostId, digest, hostId),
          ]);
          return json({ handle: row.handle });
        }

        if (method === "POST" && route === "/relay/grant") {
          // A machine checks the grant a browser brought before it gives the browser a device token.
          const { row, digest } = await machineHandle(store, bearer(request));
          if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
          await redeemGrant(store, row, digest, text(await body(request), "grant", 64));
          return json({ handle: row.handle });
        }

        if (method === "GET" && route === "/relay/machines") {
          const { row, digest } = await machineHandle(store, bearer(request));
          const machines = await store.sql(`SELECT id, name, host_id, is_primary, token_hash = ? AS self FROM machine_links
            WHERE handle = ? AND token_hash IS NOT NULL ORDER BY id`, digest, row.handle)
            .all<{ readonly id: number; readonly name: string; readonly host_id: string | null; readonly is_primary: number; readonly self: number }>();
          const reply: RelayMachinesReply = {
            handle: row.handle,
            machines: machines.results.map(machine => ({
              id: machine.id, name: machine.name, hostId: machine.host_id, primary: machine.is_primary === 1, self: machine.self === 1,
            })),
          };
          return json(reply);
        }

        if (route.startsWith("/remote/") || route === "/remote") {
          const { row, digest } = await machineHandle(store, bearer(request));
          switch (`${method} ${route}`) {
            case "GET /remote": return json(status(row));
            case "POST /remote/enable":
              // Hosts that ran a connector still send the port it pointed at; nothing reads it.
              await body(request);
              return json(await store.lock(row.handle, async locked => {
                return handles.enable(locked, await checkMachine(store, locked.handle, digest));
              }));
            case "POST /remote/disable":
            case "POST /remote/forget":
              await emptyBody(request);
              await store.lock(row.handle, async locked => {
                const machine = await checkMachine(store, locked.handle, digest);
                if (route === "/remote/forget") await handles.unlink(locked, machine);
                else await handles.disable(locked, machine);
              });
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
            case "POST /account/logout":
              await emptyBody(request);
              return await logout(store, request);
            case "POST /account/link-code":
              await emptyBody(request);
              return json(await issueLinkCode(store, user.id));
            case "DELETE /account/identities/google":
            case "DELETE /account/identities/apple": {
              await emptyBody(request);
              await disconnect(store, user, route.endsWith("/apple") ? "apple" : "google");
              return json(ok);
            }
            case "POST /connect/approve": {
              const code = parseUserCode(text(await body(request), "userCode", 9));
              // An account that released its handle, or signed in before handles were assigned, gets one now.
              const { handle } = await assign(store, user.id, env.REMOTE_SUFFIX);
              await approve(handles, { code, name: handle, userId: user.id });
              return json(ok);
            }
            case "POST /connect/deny":
              await deny(store, parseUserCode(text(await body(request), "userCode", 9)));
              return json(ok);
          }
          const release = /^\/handles\/([^/]+)$/.exec(route)?.[1];
          if (method === "DELETE" && release) {
            const name = handleName(release);
            await emptyBody(request);
            await store.lock(name, async row => {
              owned(row, user.id);
              await handles.release(row);
            });
            return json(ok);
          }
          const machine = /^\/account\/machines\/(\d{1,15})(\/primary)?$/.exec(route);
          if (machine?.[1] && ((method === "DELETE" && !machine[2]) || (method === "POST" && machine[2]))) {
            await emptyBody(request);
            const held = await store.sql("SELECT handle FROM handles WHERE user_id = ?", user.id).first<{ readonly handle: string }>();
            if (!held) throw new ApiError("not_found", "Machine not found.");
            await store.lock(held.handle, async row => {
              owned(row, user.id);
              const target = await ownedMachine(store, row.handle, Number(machine[1]));
              if (machine[2]) await handles.makePrimary(row, target);
              else await handles.unlink(row, target);
            });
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
