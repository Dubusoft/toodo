// The Dori secrets the Settings page lists and changes (`/api/dori/secrets`). Values are
// write-only: the server and the web app see a secret's name, update time, masked form and
// users, never its value. Both the server and the web app import this file, so it holds types
// and constants only.

/** Shown for every value shorter than DORI_SECRET_MASK_MIN characters: no character of it. */
export const DORI_SECRET_MASK_SHORT = "••••••";

/** Values of at least this length show their first 2 and last 2 characters: `ab…yz`. */
export const DORI_SECRET_MASK_MIN = 12;

/** A secret name: upper case letters, digits and `_`, starting with a letter, at most 64 characters. */
export const DORI_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export type DoriSecretEntry = {
  readonly name: string;
  /** When the value was last written (its file's mtime), ms since the epoch; null when unknown. */
  readonly updatedAt: number | null;
  /** DORI_SECRET_MASK_SHORT, or the first 2 + "…" + the last 2 characters; "" when unreadable. */
  readonly masked: string;
  /** The `owner/repo` of every `secretCommands` rule that lists this secret, sorted and deduped. */
  readonly repos: readonly string[];
  /** The lane patterns of the rules that list this secret and match by lane. */
  readonly lanes: readonly string[];
};

export type DoriSecretsView = {
  /** The store directory on the host. */
  readonly dir: string;
  /** Why the store cannot be listed, while it cannot (an error code, never a value). */
  readonly error: string | null;
  readonly entries: readonly DoriSecretEntry[];
};

/** `GET /api/dori/secrets`: the view plus what this connection must send to change a secret. */
export type DoriSecretsPage = DoriSecretsView & {
  /** `none`: a local connection; `password`: send the web password; `refused`: no change from here, see `reauthReason`. */
  readonly reauth: "none" | "password" | "refused";
  readonly reauthReason: string | null;
};

/** Add or replace one secret. The value is never echoed back. */
export type DoriSecretEdit = { readonly name: string; readonly value: string };

/**
 * The JSON body of `POST /api/dori/secrets` (`name` and `value`), `PUT /api/dori/secrets/:name`
 * (`value`) and `DELETE /api/dori/secrets/:name` (none), with `password` when `reauth` is `password`.
 */
export type DoriSecretRequest = { readonly name?: string; readonly value?: string; readonly password?: string };

/** A change Dori refused, with the HTTP status the route answers. The message never holds a value. */
export type DoriSecretRefusal = { readonly status: 400 | 404 | 409 | 500; readonly message: string };

/**
 * Dori's secret store as the core serves it. Dori implements it
 * (`dori/skills/dori-mode/scripts/src/secrets-edit.ts`) and the host hands it to the core, so the
 * core runs no Dori code and never reads a value.
 */
export type DoriSecretStore = {
  readonly view: () => Promise<DoriSecretsView>;
  readonly add: (edit: DoriSecretEdit) => Promise<DoriSecretsView | DoriSecretRefusal>;
  readonly replace: (edit: DoriSecretEdit) => Promise<DoriSecretsView | DoriSecretRefusal>;
  readonly remove: (name: string) => Promise<DoriSecretsView | DoriSecretRefusal>;
};
