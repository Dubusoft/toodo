import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { writeRunnerFile } from "./fs-safety.ts";
import { LABEL_PATTERN } from "./protocol.ts";
import { isPrivateListen, isRunnerEndpoint } from "./ws-transport.ts";

export const RUNNER_ENDPOINTS_FILE = "runner-endpoints.json";
/** Which endpoint the supervisor last reached each runner on, and when (dialWs): `{ "<label>": { endpoint, at } }`. */
export const RUNNER_LINKS_FILE = "runner-links.json";
export const RUNNER_PORT = 7411;

/** A runner's endpoints in the order the supervisor tries them: its private host:port first, then `relay:<hostId>`. */
export type RunnerEndpoints = readonly string[];

const endpointCache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly endpoints: Record<string, RunnerEndpoints> }>();

const parseValue = (value: unknown): RunnerEndpoints | undefined => {
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
  if (list === undefined || list.length === 0 || new Set(list).size !== list.length) return undefined;
  return list.every((endpoint) => typeof endpoint === "string" && isRunnerEndpoint(endpoint)) ? list as string[] : undefined;
};

/**
 * Supervisor-owned discovery, separate from config.json: each label's endpoints, a private IP host:port or
 * relay:<hostId>, as one string or a list tried in order.
 */
export const readRunnerEndpoints = (stateDir: string): Record<string, RunnerEndpoints> => {
  const path = join(stateDir, RUNNER_ENDPOINTS_FILE);
  if (!existsSync(path)) {
    endpointCache.delete(path);
    return {};
  }
  const { mtimeMs, size } = statSync(path);
  const cached = endpointCache.get(path);
  if (cached?.mtimeMs === mtimeMs && cached.size === size) return { ...cached.endpoints };
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  const endpoints: Record<string, RunnerEndpoints> = {};
  const valid = !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([label, raw]) => {
    const parsed = parseValue(raw);
    if (!LABEL_PATTERN.test(label) || parsed === undefined) return false;
    endpoints[label] = parsed;
    return true;
  });
  if (!valid) throw new Error(`RUNNER_ENDPOINTS_INVALID ${path}: expected label -> private host:port or relay:<hostId>, or a list of them`);
  endpointCache.set(path, { mtimeMs, size, endpoints });
  return { ...endpoints };
};

/**
 * Atomically preserve other labels and replace this label's endpoints (one is written as a string, several as a list
 * the supervisor tries in order); the file is mode 0600.
 */
export const writeRunnerEndpoint = (stateDir: string, label: string, endpoint: string | RunnerEndpoints): void => {
  const endpoints = typeof endpoint === "string" ? [endpoint] : endpoint;
  if (!LABEL_PATTERN.test(label) || parseValue(endpoints) === undefined) throw new Error(`RUNNER_LISTEN_REFUSED ${label} ${String(endpoint)}`);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeEndpoints(stateDir, { ...readRunnerEndpoints(stateDir), [label]: endpoints });
};

/** The file with one endpoint as a string and several as a list, as an older supervisor wrote and reads it. */
const writeEndpoints = (stateDir: string, endpoints: Record<string, RunnerEndpoints>): void => {
  const path = join(stateDir, RUNNER_ENDPOINTS_FILE);
  const file = Object.fromEntries(Object.entries(endpoints).map(([label, list]) => [label, list.length === 1 ? list[0] : list]));
  writeRunnerFile(path, `${JSON.stringify(file, null, 2)}\n`);
  endpointCache.delete(path);
};

/** Atomically drop this label's endpoint, keeping the others; no file or no entry is a no-op. */
export const removeRunnerEndpoint = (stateDir: string, label: string): void => {
  const { [label]: gone, ...rest } = readRunnerEndpoints(stateDir);
  if (gone === undefined) return;
  writeEndpoints(stateDir, rest);
};

export type RunnerLink = { readonly endpoint: string; readonly at: number };

/** The endpoint each runner was last reached on; none before the supervisor reached any. */
export const readRunnerLinks = (stateDir: string): Record<string, RunnerLink> => {
  const path = join(stateDir, RUNNER_LINKS_FILE);
  if (!existsSync(path)) return {};
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`RUNNER_LINKS_INVALID ${path}`);
  return value as Record<string, RunnerLink>;
};

/** Records that the supervisor reached `label` on `endpoint` at `at`, keeping the other labels. */
export const writeRunnerLink = (stateDir: string, label: string, endpoint: string, at: number): void => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeRunnerFile(join(stateDir, RUNNER_LINKS_FILE), `${JSON.stringify({ ...readRunnerLinks(stateDir), [label]: { endpoint, at } }, null, 2)}\n`);
};

/** Resolve the SSH target on the supervisor; never ask a worker to bind a hostname or public address. */
export const runnerListenAddress = async (
  target: string, resolve: (host: string) => Promise<string> = async (host) => (await lookup(host)).address,
): Promise<string> => {
  const authority = target.slice(target.lastIndexOf("@") + 1);
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(authority);
  const host = bracket?.[1] ?? (isIP(authority) ? authority : authority.replace(/:\d+$/, ""));
  let address: string;
  try { address = isIP(host) ? host : await resolve(host); }
  catch (error) { throw new Error(`RUNNER_LISTEN_RESOLVE_FAILED ${host}: ${error instanceof Error ? error.message : String(error)}`); }
  const endpoint = `${address.includes(":") ? `[${address}]` : address}:${RUNNER_PORT}`;
  if (!isPrivateListen(endpoint)) throw new Error(`RUNNER_LISTEN_REFUSED ${host} resolved to ${address}, which is not private`);
  return endpoint;
};
