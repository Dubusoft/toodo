import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./guards.ts";
import { hash } from "./lane-file-contract.ts";
import { installedLaneFiles, laneOutputDir, LANE_NOT_ADOPTED_NAME } from "./lane-files.ts";
import { secretKind } from "./redact.ts";
import type { Lane } from "./registry.ts";
import type { LaneOutputFiles } from "./runner/protocol.ts";
import { hasPrSignal } from "./launch-footer.ts";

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
  "conclusion, why and limits become the task's completion note: say in conclusion what is now true, naming the feature and the fixed symptom, so that its first sentence makes sense alone; no title, links or follow-ups. State limits, or none. List in decisions each choice with its reason and decidedBy (owner or agent).",
  "Use each manual criterion ID below once. Give a distinct observation per ID, even for a shared test run, or use unverified with the reason. A link or file name may support an observation or decision, not replace it; never include secrets. With not-adopted.md only conclusion is required.",
  'Example (replace IDs): `{"conclusion":"Reconnect no longer stalls.","why":"Backoff was unbounded.","limits":"Desktop only.","decisions":[{"what":"Cap at 30s","why":"Faster recovery","decidedBy":"agent"}],"criteria":[{"id":1,"evidence":"Retry test peaked at 30s"},{"id":2,"unverified":"No phone available"}]}`',
].join("\n");

type Check = { problems: string[]; result?: LaneResult };

/** Never quote submitted text or JSON parser errors: the diagnostic itself may be logged. */
export const checkLaneResult = (raw: string | undefined, brief: ResultBrief, notAdopted = false): Check => {
  const invalid = (reason: string): Check => ({ problems: [reason, ...brief.criteria
    .filter((c) => !notAdopted && c.kind === "manual")
    .map((c) => `criterion #${c.id}: add evidence or unverified with the reason.`)] });
  if (raw === undefined) return invalid(`Write $DORI_LANE_OUT/${RESULT} before claiming done.`);
  let value: unknown;
  try { value = JSON.parse(raw); } catch {
    return invalid(`Fix invalid JSON in ${RESULT}; use the object in the brief as a template.`);
  }
  if (!isRecord(value)) return invalid(`Write ${RESULT} as a JSON object.`);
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

export const resultRefusal = (lane: Lane, problems: readonly string[]): string =>
  `LANE_DONE_NOT_CLAIMED ${lane.key}: fix result.json and claim done again. ${problems.join(" ")}`;

/** Only a missing branch PR can be replaced by not-adopted.md (done-close.ts noPrClose). */
const canDecline = (lane: Lane, files: readonly { path: string }[] = []): boolean =>
  files.some((f) => f.path === LANE_NOT_ADOPTED_NAME) && hasPrSignal(lane.done);

/** Check before installation so a refused report cannot replace a pending claim's files. */
export const snapshotRefusal = (lane: Lane, output?: LaneOutputFiles): string | undefined => {
  if (!lane.resultBrief) return;
  const files = output?.tree.files ?? [];
  const file = files.find((f) => f.path === RESULT);
  const raw = file && Buffer.from(file.base64, "base64").toString("utf8");
  const check = checkLaneResult(raw, lane.resultBrief, canDecline(lane, files));
  for (const problem of check.problems) console.error(`LANE_RESULT_PROBLEM ${lane.key} ${RESULT}: ${problem}`);
  if (check.problems.length) return resultRefusal(lane, check.problems);
};

/** Only receipt-owned, unchanged bytes count. A lead file of the same name is never a result. */
export const installedResult = (stateDir: string, lane: Lane, brief: ResultBrief, notAdopted?: boolean) => {
  const root = laneOutputDir(stateDir, lane.key);
  const files = installedLaneFiles(root, lane.key);
  const file = files?.find((f) => f.path === RESULT);
  let raw: string | undefined;
  if (file) {
    try {
      const bytes = readFileSync(join(root, file.installed));
      if (hash(bytes) === file.sha256) raw = bytes.toString("utf8");
    } catch { /* Missing at admission or close. */ }
  }
  const conclusionOnly = notAdopted ?? canDecline(lane, files);
  return { ...checkLaneResult(raw, brief, conclusionOnly), sha: file?.sha256, conclusionOnly };
};
