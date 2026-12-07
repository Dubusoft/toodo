// The secret store as the Toodo Settings page lists and changes it (src/lib/dori-secrets.ts). The host loads this module
// by URL and serves it on `/api/dori/secrets`; the supervisor's store watch tells running lanes about a change. Values
// are write-only: a view carries each secret's masked form, never its value, and a refusal is its code plus a fixed
// sentence, never a store error's text (a legacy decrypt's error quotes what systemd-creds printed).

import {
  DORI_SECRET_MASK_MIN, DORI_SECRET_MASK_SHORT, type DoriSecretEntry, type DoriSecretRefusal, type DoriSecretsView, type DoriSecretStore,
} from "../../../../../src/lib/dori-secrets.ts";
import { type DoriConfig, loadConfig } from "./config.ts";
import { SecretStore, SecretStoreError } from "./secret-store.ts";

/** What the Settings page shows of a value: no character of a short one, else its first and last two characters. */
export const maskSecret = (value: string): string =>
  value.length < DORI_SECRET_MASK_MIN ? DORI_SECRET_MASK_SHORT : `${value.slice(0, 2)}…${value.slice(-2)}`;

export type SecretEditDeps = {
  readonly store?: Pick<SecretStore, "dir" | "list" | "read" | "add" | "update" | "delete">;
  /** The `secretCommands` rules that say which repos and lanes use each secret; none when config.json cannot be read. */
  readonly config?: () => Promise<Pick<DoriConfig, "secretCommands">>;
};

/** The refusal of each store error a change can meet; any other failure is SECRET_STORE_FAILED. */
const REFUSALS: Readonly<Record<string, DoriSecretRefusal>> = {
  SECRET_NAME_INVALID: { status: 400, message: "SECRET_NAME_INVALID: secret names are upper case letters, digits and _, starting with a letter, at most 64 characters" },
  SECRET_VALUE_EMPTY: { status: 400, message: "SECRET_VALUE_EMPTY: a secret needs a value" },
  SECRET_EXISTS: { status: 409, message: "SECRET_EXISTS: a secret with this name already exists" },
  SECRET_MISSING: { status: 404, message: "SECRET_MISSING: no secret has this name" },
};
const STORE_FAILED: DoriSecretRefusal = { status: 500, message: "SECRET_STORE_FAILED: the secret store could not be changed" };

const refusalOf = (e: unknown): DoriSecretRefusal => (e instanceof SecretStoreError ? REFUSALS[e.code] : undefined) ?? STORE_FAILED;

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

export const doriSecretStore = (deps: SecretEditDeps = {}): DoriSecretStore => {
  const store = deps.store ?? new SecretStore();
  const config = deps.config ?? (() => loadConfig());
  const view = async (): Promise<DoriSecretsView> => {
    let listed;
    try { listed = store.list(); } catch (e) {
      return { dir: store.dir, error: e instanceof SecretStoreError ? e.code : "SECRET_STORE_FAILED", entries: [] };
    }
    const rules = Object.values(await config().then((c) => c.secretCommands, () => ({})));
    const entries: DoriSecretEntry[] = [];
    for (const { name, updatedAt } of listed) {
      let masked = "";
      try { masked = maskSecret(await store.read(name)); } catch { /* unreadable: shown with no mask */ }
      const using = rules.filter((rule) => rule.secrets.includes(name));
      entries.push({ name, updatedAt, masked, repos: sorted(using.flatMap((rule) => rule.repos)), lanes: sorted(using.flatMap((rule) => rule.lanes)) });
    }
    return { dir: store.dir, error: null, entries };
  };
  const change = async (apply: () => unknown): Promise<DoriSecretsView | DoriSecretRefusal> => {
    try { await apply(); } catch (e) { return refusalOf(e); }
    return view();
  };
  return {
    view,
    add: (edit) => change(() => store.add(edit.name, edit.value)),
    replace: (edit) => change(() => store.update(edit.name, edit.value)),
    remove: (name) => change(() => { store.delete(name); }),
  };
};
