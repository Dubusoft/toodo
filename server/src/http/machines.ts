// Settings > Dori on the core (src/lib/machines.ts): `GET /api/machines` lists
// the machines and the latest jobs, `GET /api/machines/<label>/config` reads a runner's
// runner-config.json, `GET /api/machines/<label>/omo` a machine's omo category models, and `POST /api/machines` makes one change or starts a job. The core runs
// no command for any of them: the host hands each request to the supervisor Worker, which runs
// it and sends each job's state back while it runs; the core keeps the latest of those in memory
// and streams them (`GET /api/machines/jobs`). A server without the supervisor answers 503. A
// read-only device is refused the POST by the device gate (auth.ts `readOnlyAllows`). The core
// itself answers `GET /api/machines/addresses`: where a new computer can download the runner from.

import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import {
  MACHINE_JOB_EVENT,
  MACHINE_NAME_LIMIT,
  MACHINE_OPS,
  MACHINE_TOOLS,
  OMO_CATEGORY_PATTERN,
  type MachineJob,
  type MachineReply,
  type MachineRequest,
  type MachineAddresses,
  type MachineTool,
  PROVIDER_AUTH_TYPES,
  PROVIDER_ID_PATTERN,
  type ProviderAuthType,
  type RunnerRelayLink,
  SIGN_IN_ANSWER_LIMIT,
} from "../../../src/lib/machines.ts";
import { json } from "../surface/auth.ts";
import type { Listen } from "./config.ts";
import { EventLog } from "./event-log.ts";

/** Hands a request to the supervisor and resolves with its answer; rejects when it cannot. */
export type MachineBridge = (request: MachineRequest) => Promise<MachineReply>;

/** The largest request body, in bytes: a runner-config value is short. */
export const REQUEST_LIMIT = 16 * 1024;

/** The job updates a new stream replays, so it catches up on the jobs that ran last. */
const KEPT_UPDATES = 64;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

/** A request body in the shape the supervisor takes, or `null`. Which keys may change and
 * which machines exist is the supervisor's to check: it answers why it refused. */
export function parseMachineRequest(value: unknown): MachineRequest | null {
  if (!isObject(value) || !(MACHINE_OPS as readonly unknown[]).includes(value.op)) return null;
  const op = value.op as (typeof MACHINE_OPS)[number];
  switch (op) {
    case "list":
      return { op };
    case "config":
    case "omo-models":
    case "revoke":
      return isName(value.machine) ? { op, machine: value.machine } : null;
    case "config-set":
      return isName(value.machine) && isName(value.key) && typeof value.value === "string"
        ? { op, machine: value.machine, key: value.key, value: value.value }
        : null;
    case "omo-model-set":
      return isName(value.machine) && typeof value.category === "string" && OMO_CATEGORY_PATTERN.test(value.category)
        && typeof value.model === "string" && value.model.length <= 256 && typeof value.reasoning === "string" && value.reasoning.length <= 32
        ? { op, machine: value.machine, category: value.category, model: value.model, reasoning: value.reasoning }
        : null;
    case "install":
      return isName(value.machine) && (MACHINE_TOOLS as readonly unknown[]).includes(value.tool)
        ? { op, machine: value.machine, tool: value.tool as MachineTool }
        : null;
    case "login":
    case "account-remove": {
      if (!isName(value.machine) || typeof value.provider !== "string" || !PROVIDER_ID_PATTERN.test(value.provider)
        || !(PROVIDER_AUTH_TYPES as readonly unknown[]).includes(value.authType)) return null;
      const target = { machine: value.machine, provider: value.provider, authType: value.authType as ProviderAuthType };
      if (value.add !== undefined) {
        return op === "login" && value.add === true && value.account === undefined ? { op, ...target, add: true } : null;
      }
      if (isName(value.account)) return { op, ...target, account: value.account };
      return op === "login" && value.account === undefined ? { op, ...target } : null;
    }
    case "login-answer":
      return isName(value.job) && typeof value.value === "string" && value.value.trim() !== "" && value.value.length <= SIGN_IN_ANSWER_LIMIT
        ? { op, job: value.job, value: value.value }
        : null;
    case "cancel":
      return isName(value.job) ? { op, job: value.job } : null;
    case "rename":
      // The supervisor counts characters; a character is at most two UTF-16 code units, which bounds it here.
      return isName(value.machine) && typeof value.name === "string" && value.name.length <= MACHINE_NAME_LIMIT * 2
        ? { op, machine: value.machine, name: value.name }
        : null;
    case "precheck":
    case "add-ssh":
      return isName(value.target) && typeof value.label === "string" && value.label.length <= 64
        ? { op, target: value.target, label: value.label }
        : null;
    case "enroll-code":
      if (!isName(value.label)) return null;
      if (value.address === undefined) return { op, label: value.label };
      return isName(value.address) ? { op, label: value.label, address: value.address } : null;
  }
}

/** The supervisor's answer to `request`, or the 503 answer when there is no supervisor or it cannot answer. */
export async function ask(bridge: MachineBridge | null, request: MachineRequest): Promise<MachineReply | Response> {
  if (bridge === null) {
    return json(503, { ok: false, error: "the Dori supervisor does not run in this server" } satisfies MachineReply);
  }
  try {
    return await bridge(request);
  } catch (error) {
    return json(503, { ok: false, error: error instanceof Error ? error.message : String(error) } satisfies MachineReply);
  }
}

/** Whether `ip` is a private IPv4 address a runner may reach the server on: 10/8, 172.16/12 or 192.168/16 (the LAN), or 100.64/10 (Tailscale). */
const privateIpv4 = (ip: string): "lan" | "tailscale" | null => {
  if (!isIPv4(ip)) return null;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
  return a === 100 && b >= 64 && b <= 127 ? "tailscale" : null;
};

/** Interfaces of containers and virtual machines on this host (Docker, Podman, libvirt, VMware, VirtualBox, LXC, CNI), which no other device reaches. */
const VIRTUAL_BRIDGE = /^(docker|br-|veth|virbr|vmnet|vboxnet|lxcbr|lxdbr|cni|flannel|cali|podman|bridge\d)/;

/**
 * The addresses a new computer can download the runner from: `http://<ip>:<port>` for each private IPv4 address this
 * server listens on, LAN ones before Tailscale ones. Listening on every interface, those are the private addresses of
 * its network interfaces but the bridges of containers and virtual machines; on one private address, that address
 * alone; on loopback or a public address, none.
 */
export function serverAddresses(listen: Listen, port: number, interfaces = networkInterfaces()): string[] {
  const wildcard = listen.hostname === "0.0.0.0" || listen.hostname === "::";
  const ips = wildcard
    ? Object.entries(interfaces)
      .filter(([name]) => !VIRTUAL_BRIDGE.test(name))
      .flatMap(([, entries]) => (entries ?? []).filter((entry) => !entry.internal).map((entry) => entry.address))
    : [listen.hostname];
  const found = [...new Set(ips)].filter((ip) => privateIpv4(ip) !== null);
  const ordered = [...found.filter((ip) => privateIpv4(ip) === "lan"), ...found.filter((ip) => privateIpv4(ip) === "tailscale")];
  return ordered.map((ip) => `http://${ip}:${port}`);
}

/** `GET /api/machines/addresses`: this server's own addresses for a pasted command (`serverAddresses`). */
export const addresses = (found: readonly string[]): Response => json(200, { ok: true, addresses: found } satisfies MachineAddresses);

/** A refused reply is 403: a pasted enrollment's token or code did not match. */
export const replyStatus = (reply: MachineReply): number => (reply.ok ? 200 : reply.refused ? 403 : 400);

async function relay(bridge: MachineBridge | null, request: MachineRequest): Promise<Response> {
  const reply = await ask(bridge, request);
  return reply instanceof Response ? reply : json(replyStatus(reply), reply);
}

/** `GET /api/machines`: every machine with its tools, and the latest jobs. */
export function list(bridge: MachineBridge | null): Promise<Response> {
  return relay(bridge, { op: "list" });
}

/** `GET /api/machines/<label>/config`: that runner's runner-config.json. */
export function config(bridge: MachineBridge | null, machine: string): Promise<Response> {
  return relay(bridge, { op: "config", machine });
}

/** `GET /api/machines/<label>/omo`: that machine's ~/.omo/omo.jsonc categories and the models omo there can run. */
export function omoModels(bridge: MachineBridge | null, machine: string): Promise<Response> {
  return relay(bridge, { op: "omo-models", machine });
}

/**
 * The relay link a pasted enrollment's runner gets (RemoteBridge.relayLink): the link, or why there is none when
 * toodo.dev refused or could not be reached. Without remote access on this server the request goes without either.
 */
async function withRelayLink(
  request: Extract<MachineRequest, { op: "enroll-code" }>, relayLink: () => Promise<RunnerRelayLink | null>,
): Promise<MachineRequest> {
  try {
    const relay = await relayLink();
    return relay === null ? request : { ...request, relay };
  } catch (error) {
    return { ...request, relayError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `POST /api/machines`: one change or one job, answered with the config after it or the job.
 * `onRevoked` is called with a machine the supervisor removed, before the answer. An `enroll-code`
 * request gets the relay link `relayLink` makes, so the new computer can be reached through the relay too.
 */
export async function change(
  bridge: MachineBridge | null, request: Request, onRevoked: (machine: string) => void, relayLink: () => Promise<RunnerRelayLink | null>,
): Promise<Response> {
  const body = await request.text();
  if (new TextEncoder().encode(body).length > REQUEST_LIMIT) {
    return json(413, { ok: false, error: `the request is larger than ${REQUEST_LIMIT} bytes` } satisfies MachineReply);
  }
  let parsed: MachineRequest | null;
  try {
    parsed = parseMachineRequest(JSON.parse(body));
  } catch {
    parsed = null;
  }
  if (parsed === null) return json(400, { ok: false, error: "the request is not a machines request" } satisfies MachineReply);
  const reply = await ask(bridge, parsed.op === "enroll-code" && bridge !== null ? await withRelayLink(parsed, relayLink) : parsed);
  if (reply instanceof Response) return reply;
  if (reply.ok && parsed.op === "revoke") onRevoked(parsed.machine);
  return json(replyStatus(reply), reply);
}

/** The jobs' latest states as the supervisor sends them, and the streams that follow them. */
export class MachineJobFeed {
  readonly #log = new EventLog(undefined, KEPT_UPDATES);

  push(job: MachineJob): void {
    this.#log.send(MACHINE_JOB_EVENT, JSON.stringify(job));
  }

  /** `GET /api/machines/jobs`: the kept updates, then each new one. */
  stream(): Response {
    const last = this.#log.last;
    const oldest = Math.max(1, last - KEPT_UPDATES + 1);
    const stream = this.#log.stream(last === 0 ? null : this.#log.id(oldest - 1));
    return new Response(stream.body(), {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }
}
