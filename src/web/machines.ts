/**
 * Settings > Agent's work computers' calls: `GET /api/machines` lists the machines and the latest
 * jobs, `GET /api/machines/<label>/config` reads a runner's runner-config.json, `GET
 * /api/machines/<label>/omo` a machine's omo category models, `POST
 * /api/machines` changes a key, starts a job, pre-checks a computer to add or makes its enrollment
 * command, and `GET /api/machines/jobs` streams each job's state while it runs, so its log grows on
 * screen as the supervisor reads it.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMessages } from "@/lib/i18n";
import { machineAddressesKey } from "@/lib/queries/keys";
import {
  MACHINE_JOB_EVENT,
  type MachineAddresses,
  type MachineJob,
  type MachineOp,
  type MachineRequest,
  type MachineResults,
  type OmoModelsView,
  type RunnerConfigView,
} from "@/lib/machines";
import type { Messages } from "@/locales/en";
import { serverFetch } from "@/web/connection";
import { followWithRetry, openSignedStream, readServerSentEvents } from "@/web/event";
import { credentials, forgetRejected, rejectedByServer } from "@/web/session";

const MACHINES_PATH = "/api/machines";
const machinesKey = ["machines"] as const;
const configKey = (machine: string) => ["machines", machine, "config"] as const;
const omoModelsKey = (machine: string) => ["machines", machine, "omo"] as const;
/** Runner states and versions move on their own while the section is open. */
const REFRESH_MS = 30_000;
/** While a pasted enrollment waits for its computer to connect. */
const WAITING_REFRESH_MS = 5_000;

type Texts = Messages["settings"]["machines"];

function call<O extends MachineOp>(t: Texts, path: string, request?: MachineRequest & { op: O }): Promise<MachineResults[O]> {
  return answer<MachineResults[O]>(t, path, request);
}

/** The `ok` answer of a GET of `path`, or of a POST of `request` to it; throws why it failed otherwise. */
async function answer<R>(t: Texts, path: string, request?: MachineRequest): Promise<R> {
  const signedIn = credentials();
  if (signedIn === null) throw new Error(t.noToken);
  const response = await serverFetch(
    path,
    request === undefined
      ? { headers: signedIn }
      : { method: "POST", headers: { ...signedIn, "content-type": "application/json" }, body: JSON.stringify(request) },
  );
  if (await rejectedByServer(response)) forgetRejected(signedIn);
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === "object" && body !== null && "ok" in body) {
    if (body.ok === true) return body as unknown as R;
    if ("error" in body && typeof body.error === "string") throw new Error(body.error);
  }
  const message = typeof body === "object" && body !== null && "message" in body && typeof body.message === "string" ? `: ${body.message}` : "";
  throw new Error(t.requestFailed(response.status, message));
}

/**
 * Every machine with hc's and omo's versions, and the latest jobs, fetched while `active`, and
 * more often while `waiting` for a new computer to connect.
 */
export function useMachines(active: boolean, waiting = false) {
  const t = useMessages().settings.machines;
  return useQuery({
    queryKey: machinesKey,
    queryFn: () => call<"list">(t, MACHINES_PATH),
    enabled: active,
    refetchInterval: active ? (waiting ? WAITING_REFRESH_MS : REFRESH_MS) : false,
  });
}

/** This server's own addresses a new computer can download the runner from, for a pasted command, fetched while `active`. */
export function useServerAddresses(active: boolean) {
  const t = useMessages().settings.machines;
  return useQuery({
    queryKey: machineAddressesKey,
    queryFn: async () => (await answer<MachineAddresses>(t, `${MACHINES_PATH}/addresses`)).addresses,
    enabled: active,
    retry: false,
    staleTime: Infinity,
  });
}

/** Issues a one-time enrollment code for a computer that pastes the command. */
export function useEnrollCode() {
  const t = useMessages().settings.machines;
  return useMutation({
    mutationFn: async (request: MachineRequest & { op: "enroll-code" }) => (await call<"enroll-code">(t, MACHINES_PATH, request)).enrollment,
  });
}

/**
 * Removes an added machine: its runner's key is revoked and the machine forgotten, and the server
 * moves its workspaces to no machine.
 */
export function useRevokeMachine() {
  const t = useMessages().settings.machines;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (machine: string) => (await call<"revoke">(t, MACHINES_PATH, { op: "revoke", machine })).revoked,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: machinesKey }),
  });
}

// The names this page saved, by label, until the Dori status shows them: the status reaches the page on its next push,
// seconds later, and a renamed machine shows its new name at once meanwhile. `null`: it went back to its label.
const savedNames = new Map<string, string | null>();
const savedNamesListeners = new Set<() => void>();
let savedNamesVersion = 0;
const subscribeSavedNames = (listener: () => void) => {
  savedNamesListeners.add(listener);
  return () => savedNamesListeners.delete(listener);
};

/**
 * The name of machine `label` as `reported` by the Dori status (absent: none), or the one this page saved since, until
 * the status reports that one too.
 */
export function useSavedMachineNames(): (label: string, reported: string | undefined) => string | null {
  useSyncExternalStore(subscribeSavedNames, () => savedNamesVersion);
  return (label, reported) => {
    if (!savedNames.has(label)) return reported ?? null;
    const saved = savedNames.get(label) ?? null;
    if (saved === (reported ?? null)) savedNames.delete(label);
    return saved;
  };
}

/** Gives a machine a name ("" goes back to its label); the name it has after shows at once. */
export function useRenameMachine() {
  const t = useMessages().settings.machines;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ machine, name }: { machine: string; name: string }) =>
      (await call<"rename">(t, MACHINES_PATH, { op: "rename", machine, name })).name,
    onSuccess: (name, { machine }) => {
      savedNames.set(machine, name);
      savedNamesVersion++;
      for (const listener of savedNamesListeners) listener();
      return queryClient.invalidateQueries({ queryKey: machinesKey });
    },
  });
}

/** A runner's runner-config.json, fetched once it is opened. */
export function useRunnerConfig(machine: string, enabled: boolean) {
  const t = useMessages().settings.machines;
  return useQuery({
    queryKey: configKey(machine),
    queryFn: async () => (await call<"config">(t, `${MACHINES_PATH}/${encodeURIComponent(machine)}/config`)).config,
    enabled,
    retry: false,
  });
}

/** Saves one runner-config key ("" unsets it); the answer replaces the cached file. */
export function useSaveRunnerConfig(machine: string) {
  const t = useMessages().settings.machines;
  const queryClient = useQueryClient();
  return async (key: string, value: string): Promise<RunnerConfigView> => {
    const { config } = await call<"config-set">(t, MACHINES_PATH, { op: "config-set", machine, key, value });
    queryClient.setQueryData(configKey(machine), config);
    return config;
  };
}

/** A machine's ~/.omo/omo.jsonc categories and the models omo there can run, fetched once it is opened. */
export function useOmoModels(machine: string, enabled: boolean) {
  const t = useMessages().settings.machines;
  return useQuery({
    queryKey: omoModelsKey(machine),
    queryFn: async () => (await call<"omo-models">(t, `${MACHINES_PATH}/${encodeURIComponent(machine)}/omo`)).omo,
    enabled,
    retry: false,
  });
}

/**
 * Sets one category's model and reasoning level in the machine's omo.jsonc (`model` "" unsets the category's models,
 * `reasoning` "" leaves the level out); the answer replaces the cached view.
 */
export function useSaveOmoModel(machine: string) {
  const t = useMessages().settings.machines;
  const queryClient = useQueryClient();
  return async (category: string, model: string, reasoning: string): Promise<OmoModelsView> => {
    const { omo } = await call<"omo-model-set">(t, MACHINES_PATH, { op: "omo-model-set", machine, category, model, reasoning });
    queryClient.setQueryData(omoModelsKey(machine), omo);
    return omo;
  };
}

/**
 * Starts an install, a sign-in, an account's removal or a runner install over ssh, answers a sign-in, or cancels a
 * job; the answer is the job as it stands.
 */
export function useMachineJobAction() {
  const t = useMessages().settings.machines;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: MachineRequest & { op: "install" | "login" | "login-answer" | "account-remove" | "cancel" | "add-ssh" }) =>
      (await call<typeof request.op>(t, MACHINES_PATH, request)).job,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: machinesKey }),
  });
}

async function follow(signal: AbortSignal, t: Texts, onJob: (job: MachineJob) => void): Promise<void> {
  const body = await openSignedStream(`${MACHINES_PATH}/jobs`, signal, {
    noToken: () => new Error(t.noToken),
    failed: (status) => new Error(t.requestFailed(status, "")),
  });
  await readServerSentEvents(body, (event) => {
    if (event.event === MACHINE_JOB_EVENT) onJob(JSON.parse(event.data) as MachineJob);
  });
}

/**
 * The jobs, newest first: those the list answered with, replaced by each newer state the job
 * stream sends while `active`. A dropped stream reconnects after a growing delay.
 */
export function useMachineJobs(active: boolean, listed: readonly MachineJob[]): MachineJob[] {
  const t = useMessages().settings.machines;
  const [streamed, setStreamed] = useState<ReadonlyMap<string, MachineJob>>(new Map());
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void followWithRetry(controller.signal, (received) =>
      follow(controller.signal, t, (job) => {
        received();
        setStreamed((previous) => new Map(previous).set(job.id, job));
        // A job that ended may have changed a version the list shows.
        if (job.state !== "running") void queryClient.invalidateQueries({ queryKey: machinesKey });
      }),
    );
    return () => controller.abort();
  }, [active, t, queryClient]);
  const byId = new Map(listed.map((job) => [job.id, job]));
  for (const [id, job] of streamed) {
    const known = byId.get(id);
    // The list may be newer than the stream's last update when the stream reconnected late.
    if (known === undefined || known.state === "running" || job.state !== "running") byId.set(id, job);
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}
