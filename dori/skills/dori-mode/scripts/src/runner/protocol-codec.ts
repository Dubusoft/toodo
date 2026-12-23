/**
 * Frame validation and encoding for the runner wire protocol: the envelope types, `validateFrame` against the schema
 * tables of protocol-schemas.ts, `encodeFrame` / `decodeFrame`, the line splitter, and the frame builders.
 */

import { isRecord } from "../guards.ts";
import {
  COMMAND_SCHEMAS, EVENT_SCHEMAS, RUNNER_CONTROL_SCHEMAS, SUPERVISOR_CONTROL_SCHEMAS, has,
} from "./protocol-schemas.ts";
import type {
  RunnerControlBodies, RunnerControlType, RunnerEventBodies, RunnerEventType, Shape, Spec, SupervisorCommandBodies,
  SupervisorCommandType, SupervisorControlBodies, SupervisorControlType,
} from "./protocol-schemas.ts";

/** The envelope layout version (`v`). */
export const ENVELOPE_VERSION = 1;
/** The longest line `decodeFrame` accepts; the outbox caps a single body at 256KB, so a frame stays well under this. */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** A runner label: it is part of journal ids (`runner:<label>:<seq>`), so it never contains `:` or whitespace. */
export const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ---------------------------------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------------------------------

type Base = {
  readonly v: typeof ENVELOPE_VERSION;
  /** The runner's label: the sender on runner frames, the addressee on supervisor frames. */
  readonly runner: string;
  /** The runner generation (bumped and committed once per runner process start). */
  readonly gen: number;
  /** The supervisor epoch: the highest one the runner has seen, or the sender's own on supervisor frames. */
  readonly epoch: number;
  /** HMAC of the frame without `mac`; optional until authentication is in place. */
  readonly mac?: string;
};

export type RunnerEvent<T extends RunnerEventType = RunnerEventType> = Base & { readonly seq: number; readonly type: T; readonly body: RunnerEventBodies[T] };
export type SupervisorCommand<T extends SupervisorCommandType = SupervisorCommandType> =
  Base & { readonly cmdSeq: number; readonly type: T; readonly body: SupervisorCommandBodies[T] };
export type RunnerControl<T extends RunnerControlType = RunnerControlType> = Base & { readonly type: T; readonly body: RunnerControlBodies[T] };
export type SupervisorControl<T extends SupervisorControlType = SupervisorControlType> =
  Base & { readonly type: T; readonly body: SupervisorControlBodies[T] };

export type AnyRunnerEvent = { [T in RunnerEventType]: RunnerEvent<T> }[RunnerEventType];
export type AnySupervisorCommand = { [T in SupervisorCommandType]: SupervisorCommand<T> }[SupervisorCommandType];
export type AnyRunnerControl = { [T in RunnerControlType]: RunnerControl<T> }[RunnerControlType];
export type AnySupervisorControl = { [T in SupervisorControlType]: SupervisorControl<T> }[SupervisorControlType];
/** Anything a runner sends. */
export type RunnerFrame = AnyRunnerEvent | AnyRunnerControl;
/** Anything a supervisor sends. */
export type SupervisorFrame = AnySupervisorCommand | AnySupervisorControl;
export type Frame = RunnerFrame | SupervisorFrame;
/** Who sent a frame: decoding checks the type belongs to that side. */
export type Sender = "runner" | "supervisor";

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

/** The rule a rejected frame broke; it is the second word of the error message. */
export type ProtocolRule =
  | "frame-too-large" | "frame-newline" | "frame-json" | "frame-object" | "envelope-version" | "envelope-field"
  | "unknown-field" | "unknown-type" | "wrong-direction" | "sequence" | "missing-field" | "field-type" | "label";

/** A frame that breaks the protocol. Message: `RUNNER_FRAME_INVALID <rule> <detail>`. */
export class ProtocolError extends Error {
  readonly code = "RUNNER_FRAME_INVALID";
  constructor(readonly rule: ProtocolRule, readonly detail: string) {
    super(`RUNNER_FRAME_INVALID ${rule} ${detail}`);
    this.name = "ProtocolError";
  }
}

const isInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const checkValue = (path: string, spec: Spec, value: unknown): void => {
  const bad = (want: string): never => { throw new ProtocolError("field-type", `${path} must be ${want}`); };
  if (spec === "string") { if (typeof value !== "string") bad("a string"); return; }
  if (spec === "int") { if (!isInt(value)) bad("a non-negative integer"); return; }
  if (spec === "count") { if (!isInt(value) && value !== -1) bad("a non-negative integer or -1"); return; }
  if (spec === "number") { if (typeof value !== "number" || !Number.isFinite(value)) bad("a finite number"); return; }
  if (spec === "bool") { if (typeof value !== "boolean") bad("a boolean"); return; }
  if (spec === "string[]") { if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) bad("an array of strings"); return; }
  if (spec === "int[]") { if (!Array.isArray(value) || !value.every(isInt)) bad("an array of non-negative integers"); return; }
  // Any value a JSON line can hold (the caller already ruled out undefined); its content is the reader's to check.
  if (spec === "json") return;
  if ("enum" in spec) { if (typeof value !== "string" || !spec.enum.includes(value)) bad(`one of ${spec.enum.join("|")}`); return; }
  if ("object" in spec) { checkShape(path, spec.object, value); return; }
  if (!Array.isArray(value)) bad("an array");
  (value as unknown[]).forEach((item, i) => checkShape(`${path}[${i}]`, spec.list, item));
};

const checkShape = (path: string, shape: Shape, value: unknown): void => {
  if (!isRecord(value)) throw new ProtocolError("field-type", `${path} must be an object`);
  for (const key of Object.keys(value)) if (!has(shape, key)) throw new ProtocolError("unknown-field", `${path}.${key}`);
  for (const [key, field] of Object.entries(shape)) {
    const v = value[key];
    if (v === undefined) {
      if (!field.optional) throw new ProtocolError("missing-field", `${path}.${key}`);
      continue;
    }
    checkValue(`${path}.${key}`, field.spec, v);
  }
};

const ENVELOPE_FIELDS = new Set(["v", "runner", "gen", "epoch", "seq", "cmdSeq", "type", "body", "mac"]);

/** Which schema table a type belongs to, and whether it carries `seq`, `cmdSeq` or neither. */
const schemaFor = (type: string): { readonly sender: Sender; readonly sequence: "seq" | "cmdSeq" | undefined; readonly shape: Shape } | undefined => {
  if (has(EVENT_SCHEMAS, type)) return { sender: "runner", sequence: "seq", shape: EVENT_SCHEMAS[type] };
  if (has(RUNNER_CONTROL_SCHEMAS, type)) return { sender: "runner", sequence: undefined, shape: RUNNER_CONTROL_SCHEMAS[type] };
  if (has(COMMAND_SCHEMAS, type)) return { sender: "supervisor", sequence: "cmdSeq", shape: COMMAND_SCHEMAS[type] };
  if (has(SUPERVISOR_CONTROL_SCHEMAS, type)) return { sender: "supervisor", sequence: undefined, shape: SUPERVISOR_CONTROL_SCHEMAS[type] };
  return undefined;
};

/** Validates an already parsed frame from `from` and returns it typed; throws `ProtocolError` naming the broken rule. */
export function validateFrame(value: unknown, from: "runner"): RunnerFrame;
export function validateFrame(value: unknown, from: "supervisor"): SupervisorFrame;
export function validateFrame(value: unknown, from: Sender): Frame;
export function validateFrame(value: unknown, from: Sender): Frame {
  if (!isRecord(value)) throw new ProtocolError("frame-object", "a frame must be a JSON object");
  for (const key of Object.keys(value)) if (!ENVELOPE_FIELDS.has(key)) throw new ProtocolError("unknown-field", key);
  if (value.v !== ENVELOPE_VERSION) throw new ProtocolError("envelope-version", `v must be ${ENVELOPE_VERSION}, got ${JSON.stringify(value.v)}`);
  if (typeof value.runner !== "string") throw new ProtocolError("envelope-field", "runner must be a string");
  if (!LABEL_PATTERN.test(value.runner)) throw new ProtocolError("label", `runner ${JSON.stringify(value.runner)} is not a valid label`);
  if (!isInt(value.gen)) throw new ProtocolError("envelope-field", "gen must be a non-negative integer");
  if (!isInt(value.epoch)) throw new ProtocolError("envelope-field", "epoch must be a non-negative integer");
  if (value.mac !== undefined && typeof value.mac !== "string") throw new ProtocolError("envelope-field", "mac must be a string");
  if (typeof value.type !== "string") throw new ProtocolError("envelope-field", "type must be a string");
  const schema = schemaFor(value.type);
  if (!schema) throw new ProtocolError("unknown-type", value.type);
  if (schema.sender !== from) throw new ProtocolError("wrong-direction", `${value.type} is sent by the ${schema.sender}, not the ${from}`);
  for (const name of ["seq", "cmdSeq"] as const) {
    if (schema.sequence === name) {
      if (value[name] === undefined) throw new ProtocolError("sequence", `${value.type} requires ${name}`);
      if (!isInt(value[name]) || value[name] === 0) throw new ProtocolError("sequence", `${name} must be a positive integer`);
    } else if (value[name] !== undefined) {
      throw new ProtocolError("sequence", `${value.type} must not carry ${name}`);
    }
  }
  if (value.body === undefined) throw new ProtocolError("missing-field", "body");
  checkShape("body", schema.shape, value.body);
  if ((value.type === "hello" || value.type === "enroll") && isRecord(value.body) && !LABEL_PATTERN.test(String(value.body.label))) {
    throw new ProtocolError("label", `${value.type} label ${JSON.stringify(value.body.label)} is not a valid label`);
  }
  return value as unknown as Frame;
}

// ---------------------------------------------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------------------------------------------

/** One frame as one line, newline included. JSON escapes newlines inside strings, so the line never breaks early. */
export const encodeFrame = (frame: Frame): string => `${JSON.stringify(frame)}\n`;

/** One received line (its trailing newline optional) as a validated frame from `from`. */
export function decodeFrame(line: string, from: "runner"): RunnerFrame;
export function decodeFrame(line: string, from: "supervisor"): SupervisorFrame;
export function decodeFrame(line: string, from: Sender): Frame;
export function decodeFrame(line: string, from: Sender): Frame {
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) throw new ProtocolError("frame-too-large", `over ${MAX_FRAME_BYTES} bytes`);
  const text = line.endsWith("\r\n") ? line.slice(0, -2) : line.endsWith("\n") ? line.slice(0, -1) : line;
  if (/[\r\n]/.test(text)) throw new ProtocolError("frame-newline", "a frame is exactly one line");
  let value: unknown;
  try { value = JSON.parse(text); } catch (e) {
    if (e instanceof SyntaxError) throw new ProtocolError("frame-json", e.message);
    throw e;
  }
  return validateFrame(value, from);
}

/**
 * Splits a received byte stream into lines. `push` returns the complete lines the chunk finished; a partial last line
 * waits for the next chunk. A line growing past `MAX_FRAME_BYTES` without a newline is a protocol error.
 */
export class LineSplitter {
  private rest = "";
  push(chunk: string): string[] {
    const parts = (this.rest + chunk).split("\n");
    this.rest = parts.pop() ?? "";
    if (Buffer.byteLength(this.rest, "utf8") > MAX_FRAME_BYTES) {
      this.rest = "";
      throw new ProtocolError("frame-too-large", `over ${MAX_FRAME_BYTES} bytes without a newline`);
    }
    return parts.filter((part) => part.length > 0);
  }
  /** The buffered partial line (empty when the stream ended on a newline). */
  get pending(): string { return this.rest; }
}

// ---------------------------------------------------------------------------------------------------------------
// Builders, journal ids, proto compatibility
// ---------------------------------------------------------------------------------------------------------------

/** The envelope fields every frame shares, minus `v`. */
export type FrameHead = { readonly runner: string; readonly gen: number; readonly epoch: number };

export const runnerEvent = <T extends RunnerEventType>(head: FrameHead, seq: number, type: T, body: RunnerEventBodies[T]): RunnerEvent<T> =>
  ({ v: ENVELOPE_VERSION, ...head, seq, type, body });
export const supervisorCommand = <T extends SupervisorCommandType>(
  head: FrameHead, cmdSeq: number, type: T, body: SupervisorCommandBodies[T],
): SupervisorCommand<T> => ({ v: ENVELOPE_VERSION, ...head, cmdSeq, type, body });
export const runnerControl = <T extends RunnerControlType>(head: FrameHead, type: T, body: RunnerControlBodies[T]): RunnerControl<T> =>
  ({ v: ENVELOPE_VERSION, ...head, type, body });
export const supervisorControl = <T extends SupervisorControlType>(head: FrameHead, type: T, body: SupervisorControlBodies[T]): SupervisorControl<T> =>
  ({ v: ENVELOPE_VERSION, ...head, type, body });
