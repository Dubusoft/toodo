import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { leadModels, qualifiedModel, type DoriConfig, type LeadModel } from "./config.ts";
import { isRecord } from "./guards.ts";
import { readJsonState } from "./durable-write.ts";

export type LeadRestartRequest = {
  readonly id: string;
  readonly at: number;
  readonly models: readonly LeadModel[];
  /**
   * --model or --thinking was given: the restarted lead keeps `models` until config.json's lead model changes. Otherwise
   * `models` is only the config snapshot shown while the request waits, and the restart returns the lead to config.
   */
  readonly explicit: boolean;
};

const path = (stateDir: string): string => join(stateDir, "lead-restart.json");

/** A request as stored by any version: one written before `explicit` existed lacks it. */
export type StoredLeadRestartRequest = Omit<LeadRestartRequest, "explicit"> & { readonly explicit?: boolean };

const isRequest = (v: unknown): v is StoredLeadRestartRequest =>
  isRecord(v) && typeof v.id === "string" && typeof v.at === "number" && Array.isArray(v.models) && v.models.every((m) => isRecord(m) && typeof m.model === "string") &&
  (v.explicit === undefined || typeof v.explicit === "boolean");

/**
 * A corrupt request is moved aside and read as none: the restart it asked for does not happen. A request from before
 * `explicit` existed always pinned its models, so it is read as explicit.
 */
export const pendingLeadRestart = (stateDir: string): LeadRestartRequest | undefined => {
  const request = readJsonState(path(stateDir), "LEAD_RESTART", isRequest, "no pending lead restart; request it again");
  return request && { ...request, explicit: request.explicit ?? true };
};

export const requestLeadRestart = (config: DoriConfig, at: number, model?: string, thinking?: string): LeadRestartRequest => {
  const models = leadModels(config);
  // A bare --model is stored with the configured lead or default model's provider, the form the soft restart compares
  // with a session's model and types into /model.
  const qualified = model && qualifiedModel(model, undefined, [models[0]?.model, config.defaultModel]);
  const request: LeadRestartRequest = {
    id: randomUUID(), at, explicit: !!(model || thinking),
    models: qualified ? [{ model: qualified, ...(thinking || models[0]?.thinking ? { thinking: thinking || models[0]?.thinking } : {}) }]
      : thinking ? models.map((entry) => ({ ...entry, thinking })) : models,
  };
  mkdirSync(config.stateDir, { recursive: true });
  const tmp = `${path(config.stateDir)}.${request.id}.tmp`;
  writeFileSync(tmp, JSON.stringify(request), { mode: 0o600, flush: true });
  renameSync(tmp, path(config.stateDir));
  return request;
};

export const completeLeadRestart = (stateDir: string, id: string): void => {
  if (pendingLeadRestart(stateDir)?.id === id) unlinkSync(path(stateDir));
};
