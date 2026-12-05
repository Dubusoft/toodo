// The Dori secrets on the Settings page: `GET /api/dori/secrets` lists them and `POST`, `PUT` and
// `DELETE` add, replace and remove one, through the store the host hands over (`DoriSecretStore`,
// implemented by Dori). Values are write-only: no answer, header or refusal here ever holds one,
// and a refusal never repeats the body. A change from another machine needs the web password.

import {
  DORI_SECRET_NAME,
  type DoriSecretEdit,
  type DoriSecretsPage,
  type DoriSecretStore,
  type DoriSecretsView,
  type DoriSecretRefusal,
} from "../../../src/lib/dori-secrets.ts";
import { listDevices } from "../storage/devices.ts";
import { type Caller, readOnlyRefused } from "./auth.ts";
import { json, text } from "../surface/auth.ts";
import type { Gate } from "./devices.ts";
import {
  MAX_PASSWORD_LENGTH,
  passwordAllowed,
  passwordLockout,
  type PasswordSignIn,
  readPasswordHash,
  recordPasswordAttempt,
  verifyPassword,
} from "./password.ts";

/** The largest body of a secrets request. */
export const DORI_SECRETS_BODY_LIMIT = 64 * 1024;

/** How a request reached the server, as far as changing a secret cares (`Connection`). */
export type SecretsConnection = {
  readonly peer: string;
  readonly local: boolean;
  readonly secure: boolean;
  readonly privateNetwork: boolean;
  readonly relayed: boolean;
};

export const NEEDS_ENCRYPTION = "use HTTPS or the relay to change secrets remotely";
export const NEEDS_PASSWORD = "set a web password to change secrets remotely";
export const WRONG_PASSWORD = "wrong password";
const READ_ONLY = "this device signed in read-only, so it cannot change secrets";
const BAD_BODY = 'the body must be a JSON object: {"name": "<NAME>", "value": "<value>", "password": "<web password>"}';
const BAD_NAME = "the secret name must be upper case letters, digits and _, starting with a letter, at most 64 characters";
const EMPTY_VALUE = "the secret value must be a non-empty string";
const TOO_LARGE = `a secrets request is at most ${DORI_SECRETS_BODY_LIMIT} bytes`;
const PASSWORD_UNREADABLE = "the web password file cannot be read or is not a password hash; run `toodo password` on the server's machine";

/** Every answer here: browsers and proxies keep none of it. */
function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

const refuse = (status: number, message: string): Response => noStore(text(status, message));

type Fields = Record<string, unknown>;

/** The body's JSON object, `{}` for an empty body, or `null` when it is not one. */
function fields(body: string): Fields | null {
  if (body.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
  } catch {
    return null;
  }
}

export class DoriSecretsRoutes {
  readonly #store: DoriSecretStore;
  readonly #password: PasswordSignIn;
  readonly #gate: Gate;
  // Changes run one at a time, each on the store the previous one left.
  #saving: Promise<unknown> = Promise.resolve();

  constructor(store: DoriSecretStore, password: PasswordSignIn, gate: Gate) {
    this.#store = store;
    this.#password = password;
    this.#gate = gate;
  }

  async get(caller: Caller, connection: SecretsConnection): Promise<Response> {
    const view = await this.#store.view();
    let reauth: Pick<DoriSecretsPage, "reauth" | "reauthReason">;
    if (this.#readOnly(caller)) reauth = { reauth: "refused", reauthReason: READ_ONLY };
    else if (connection.local) reauth = { reauth: "none", reauthReason: null };
    else {
      let remote: { refused: string } | { hash: string };
      try {
        remote = this.#remote(connection);
      } catch {
        remote = { refused: PASSWORD_UNREADABLE };
      }
      reauth = "hash" in remote ? { reauth: "password", reauthReason: null } : { reauth: "refused", reauthReason: remote.refused };
    }
    const page: DoriSecretsPage = { ...view, ...reauth };
    return noStore(json(200, page));
  }

  /** `POST /api/dori/secrets` with `{name, value, password?}`; `body` is `null` past the limit. */
  add(caller: Caller, connection: SecretsConnection, body: string | null): Promise<Response> {
    return this.#change(caller, connection, body, 201, async (sent) => {
      const edit = this.#edit(sent.name, sent.value);
      return edit instanceof Response ? edit : this.#store.add(edit);
    });
  }

  /** `PUT /api/dori/secrets/:name` with `{value, password?}`. */
  replace(caller: Caller, connection: SecretsConnection, name: string, body: string | null): Promise<Response> {
    return this.#change(caller, connection, body, 200, async (sent) => {
      const edit = this.#edit(name, sent.value);
      return edit instanceof Response ? edit : this.#store.replace(edit);
    });
  }

  /** `DELETE /api/dori/secrets/:name` with `{password?}` or no body. */
  remove(caller: Caller, connection: SecretsConnection, name: string, body: string | null): Promise<Response> {
    return this.#change(caller, connection, body, 200, async () =>
      DORI_SECRET_NAME.test(name) ? this.#store.remove(name) : refuse(400, BAD_NAME));
  }

  #change(
    caller: Caller,
    connection: SecretsConnection,
    body: string | null,
    success: 200 | 201,
    run: (sent: Fields) => Promise<DoriSecretsView | DoriSecretRefusal | Response>,
  ): Promise<Response> {
    const saved = this.#saving.then(async () => {
      if (body === null) return refuse(413, TOO_LARGE);
      const sent = fields(body);
      const refused = await this.#authorize(caller, connection, sent);
      if (refused !== null) return refused;
      if (sent === null) return refuse(400, BAD_BODY);
      const result = await run(sent);
      if (result instanceof Response) return result;
      return "status" in result ? refuse(result.status, result.message) : noStore(json(success, result));
    });
    this.#saving = saved.catch(() => undefined);
    return saved;
  }

  #edit(name: unknown, value: unknown): DoriSecretEdit | Response {
    if (typeof name !== "string" || !DORI_SECRET_NAME.test(name)) return refuse(400, BAD_NAME);
    if (typeof value !== "string" || value === "") return refuse(400, EMPTY_VALUE);
    return { name, value };
  }

  #readOnly(caller: Caller): boolean {
    if (caller.kind !== "device") return false;
    const device = listDevices(this.#gate.services.reader.db).find((d) => d.id === caller.id);
    return device === undefined || device.scope === "read_only";
  }

  /** Why a remote connection may not change secrets at all (steps 3 and 4), else the password hash it must
   * match. Throws when the password file cannot be read. */
  #remote(connection: SecretsConnection): { refused: string } | { hash: string } {
    if (!(connection.secure || connection.relayed || passwordAllowed(this.#password, connection))) return { refused: NEEDS_ENCRYPTION };
    const hash = readPasswordHash(this.#password.file);
    return hash === null ? { refused: NEEDS_PASSWORD } : { hash };
  }

  /** The re-auth rule every change passes before its value is looked at; `null` lets it through. */
  async #authorize(caller: Caller, connection: SecretsConnection, sent: Fields | null): Promise<Response | null> {
    if (this.#readOnly(caller)) return noStore(readOnlyRefused());
    if (connection.local) return null;
    let remote: { refused: string } | { hash: string };
    try {
      remote = this.#remote(connection);
    } catch {
      return refuse(500, PASSWORD_UNREADABLE);
    }
    if (!("hash" in remote)) return refuse(403, remote.refused);
    const { hash } = remote;
    const lockout = passwordLockout(this.#gate, this.#password, connection.peer);
    if (lockout !== null) return noStore(lockout);
    const presented = sent?.password;
    let matches = false;
    if (typeof presented === "string" && [...presented].length <= MAX_PASSWORD_LENGTH) {
      try {
        matches = await verifyPassword(presented, hash);
      } catch {
        return refuse(500, PASSWORD_UNREADABLE);
      }
    }
    if (matches) return null;
    recordPasswordAttempt(this.#password, connection.peer);
    return refuse(403, WRONG_PASSWORD);
  }
}
