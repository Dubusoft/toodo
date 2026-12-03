/**
 * The web app's client of `/api/dori/secrets`: the secrets Dori keeps on the server's host, by
 * name and masked form, and the change of one. A value leaves the browser only in the request
 * that sets it and never comes back. `password` is the server password, which a change sends
 * when the page says `reauth` is `password`; a refused change throws with the reason the server
 * gave (`failureMessage`).
 */
import type { DoriSecretEdit, DoriSecretRequest, DoriSecretsPage, DoriSecretsView } from "@/lib/dori-secrets";
import { apiRequest } from "@/web/session";

const SECRETS = "/api/dori/secrets";

const secretPath = (name: string) => `${SECRETS}/${encodeURIComponent(name)}`;

export async function fetchDoriSecrets(): Promise<DoriSecretsPage> {
  return (await (await apiRequest(SECRETS)).json()) as DoriSecretsPage;
}

async function change(path: string, method: "POST" | "PUT" | "DELETE", body: DoriSecretRequest): Promise<DoriSecretsView> {
  const response = await apiRequest(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await response.json()) as DoriSecretsView;
}

export function addDoriSecret({ name, value }: DoriSecretEdit, password?: string): Promise<DoriSecretsView> {
  return change(SECRETS, "POST", { name, value, password });
}

export function replaceDoriSecret({ name, value }: DoriSecretEdit, password?: string): Promise<DoriSecretsView> {
  return change(secretPath(name), "PUT", { value, password });
}

export function deleteDoriSecret(name: string, password?: string): Promise<DoriSecretsView> {
  return change(secretPath(name), "DELETE", { password });
}
