import { isRecord } from "./guards.ts";
import { LANE_NOT_ADOPTED_NAME } from "./lane-files.ts";
import { secretKind } from "./redact.ts";
import type { Lane } from "./registry.ts";
import type { LaneOutputFiles } from "./runner/protocol.ts";

export type ResultBrief = {
  readonly version: 1;
  readonly criteria: readonly { id: number; text: string; kind: string; target: string | null }[];
};

type Decision = { what: string; why: string; decidedBy: "owner" | "agent" };
type Finding = { id: number } & ({ evidence: string } | { unverified: string });
export type LaneResult = {
  conclusion: string;
  why?: string;
  limits?: string;
  decisions: Decision[];
  criteria: Finding[];
};

const RESULT = "result.json";
export const resultInstructions = [
  `Before claiming done also write $DORI_LANE_OUT/${RESULT} in the owner's language. Keep summary.md and the usual report.md or not-adopted.md; JSON replaces none of them.`,
  "In conclusion name the feature and the fixed symptom. Explain why and state limits (say none if none). Record choices with reasons and decidedBy (owner or agent).",
  "Use each manual criterion ID below once. Give a distinct observation per ID, even for a shared test run, or use unverified with the reason. Links and file names are fine; never include secrets. With not-adopted.md only conclusion is required.",
  'Example (replace IDs): `{"conclusion":"Reconnect no longer stalls.","why":"Backoff was unbounded.","limits":"Desktop only.","decisions":[{"what":"Cap at 30s","why":"Faster recovery","decidedBy":"agent"}],"criteria":[{"id":1,"evidence":"Retry test peaked at 30s"},{"id":2,"unverified":"No phone available"}]}`',
].join("\n");

type Check = { problems: string[]; result?: LaneResult };

/** Never quote submitted text or JSON parser errors: the diagnostic itself may be logged. */
export const checkLaneResult = (raw: string | undefined, brief: ResultBrief, notAdopted = false): Check => {
  if (raw === undefined) return { problems: [`Write $DORI_LANE_OUT/${RESULT} before claiming done.`] };
  let value: unknown;
  try { value = JSON.parse(raw); } catch {
    return { problems: [`Fix invalid JSON in ${RESULT}; use the object in the brief as a template.`] };
  }
  if (!isRecord(value)) return { problems: [`Write ${RESULT} as a JSON object.`] };
  const problems: string[] = [];
  const text = (slot: string, input: unknown): string => {
    if (typeof input !== "string" || !input.trim()) {
      problems.push(`${slot}: supply nonblank text.`);
      return "";
    }
    if (secretKind(input)) problems.push(`${slot}: remove the secret or credential.`);
    return input.trim();
  };
  const fields = (slot: string, row: Record<string, unknown>, allowed: string[]) => {
    if (Object.keys(row).some((key) => !allowed.includes(key))) {
      problems.push(`${slot}: use only ${allowed.join(", ")}.`);
    }
  };
  const entries = (slot: string, input: unknown): unknown[] => {
    if (input === undefined) return [];
    if (Array.isArray(input)) return input;
    problems.push(`${slot}: supply an array.`);
    return [];
  };
  fields(RESULT, value, ["conclusion", "why", "limits", "decisions", "criteria"]);
  const result: LaneResult = { conclusion: text("conclusion", value.conclusion), decisions: [], criteria: [] };
  for (const key of ["why", "limits"] as const) {
    if (!notAdopted || key in value) result[key] = text(key, value[key]);
  }
  for (const [i, row] of entries("decisions", value.decisions).entries()) {
    const slot = `decisions[${i}]`;
    if (!isRecord(row)) {
      problems.push(`${slot}: supply an object with what, why and decidedBy.`);
      continue;
    }
    fields(slot, row, ["what", "why", "decidedBy"]);
    const what = text(`${slot}.what`, row.what), why = text(`${slot}.why`, row.why);
    const { decidedBy } = row;
    if (decidedBy !== "owner" && decidedBy !== "agent") problems.push(`${slot}.decidedBy: choose owner or agent.`);
    else result.decisions.push({ what, why, decidedBy });
  }
  const known = new Set(brief.criteria.map((c) => c.id));
  const seen = new Set<number>(), observations = new Map<string, number>();
  for (const [i, row] of entries("criteria", value.criteria).entries()) {
    if (!isRecord(row) || typeof row.id !== "number" || !Number.isSafeInteger(row.id)) {
      problems.push(`criteria[${i}]: supply an object with a numeric id from the brief.`);
      continue;
    }
    const id = row.id, slot = `criterion #${id}`;
    fields(slot, row, ["id", "evidence", "unverified"]);
    if (!known.has(id)) problems.push(`${slot}: unknown id; use an ID from the brief.`);
    if (seen.has(id)) problems.push(`${slot}: combine its entries into one.`);
    seen.add(id);
    if (("evidence" in row) === ("unverified" in row)) {
      problems.push(`${slot}: give exactly one of evidence or unverified.`);
    }
    if ("unverified" in row) result.criteria.push({ id, unverified: text(`${slot}.unverified`, row.unverified) });
    if ("evidence" in row) {
      const evidence = text(`${slot}.evidence`, row.evidence);
      result.criteria.push({ id, evidence });
      const normalized = evidence.normalize("NFC").replace(/\s+/gu, " ").toLowerCase();
      const other = observations.get(normalized);
      if (other !== undefined && other !== id && normalized) {
        problems.push(`${slot}: evidence repeats criterion #${other}; describe what you observed for each separately.`);
      } else observations.set(normalized, id);
    }
  }
  for (const c of brief.criteria) {
    if (!notAdopted && c.kind === "manual" && !seen.has(c.id)) {
      problems.push(`criterion #${c.id}: add evidence or unverified with the reason.`);
    }
  }
  return problems.length ? { problems } : { problems, result };
};

/** Inspect the validated snapshot once, at receipt, not when replaying a stored receipt. Never gate admission. */
export const logLaneResult = (lane: Lane, output?: LaneOutputFiles): void => {
  if (!lane.resultBrief) return;
  const files = output?.tree.files ?? [];
  const file = files.find((f) => f.path === RESULT);
  const raw = file && Buffer.from(file.base64, "base64").toString("utf8");
  const check = checkLaneResult(raw, lane.resultBrief, files.some((f) => f.path === LANE_NOT_ADOPTED_NAME));
  for (const problem of check.problems) console.error(`LANE_RESULT_PROBLEM ${lane.key} ${RESULT}: ${problem}`);
};
