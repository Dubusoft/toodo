import type { ToodoTask } from "./autopilot.ts";

/**
 * Autopilot oracle slot: a task that regenerates an existing output or works on production data must name its oracle,
 * or the lane fills the gap with assumptions. The oracle is a section of the task description, headed `## 기준 구현` or
 * `## Oracle` (any level ## to ####, case-insensitive), holding three labeled list items:
 * - implementation (`구현`, `기준 구현`, `implementation`): the reference implementation, path and function;
 * - inputs (`입력`, `기준 입력`, `inputs`, `input`): the data, geometry or config files it loads, with their real paths;
 * - comparison (`대조`, `출력 대조`, `comparison`, `compare`): how the outputs are compared.
 * A value counts only when its first line is filled: not empty, `-`, `?`, `TBD`, `TODO`, `미정`, `없음` or a `<...>`
 * template placeholder. Pure: autopilot.ts judge and the executor refuse a task whose applying oracle is incomplete
 * (`oracle-missing`); autopilot-plan.ts names it in the brief.
 *
 * Whether the oracle applies: an `oracle:required` or `oracle:none` ref decides; else a description with the section
 * opted in; else the title, description and criteria are matched against ORACLE_ASK. A bare `재현` (bug reproduction)
 * does not count.
 */

export const ORACLE_FIELDS = ["implementation", "inputs", "comparison"] as const;
export type OracleField = (typeof ORACLE_FIELDS)[number];

export type OracleCheck = { readonly applies: boolean; readonly reason: string; readonly missing: readonly OracleField[] };

/** Wording that asks to regenerate or reproduce an existing output, or to work on production data. */
const ORACLE_ASK = /재생성|다시 생성|다시 만들|산출물[^\n]{0,20}재현|결과(?:물)?(?:을|를)? 재현|재현[^\n]{0,10}(?:산출물|결과물|출력)|운영 데이터|운영 DB|실데이터|실제 데이터|production data|prod data|live data|regenerat\w*|reproduce (?:the |an |existing )?(?:output|result|artifact)s?/i;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const ORACLE_HEADING = /^(?:기준 구현|oracle)$/i;
const ITEM = /^[-*]\s+([^:：\n]+?)\s*[:：]\s*(.*)$/;
const LABELS: Readonly<Record<string, OracleField>> = {
  "구현": "implementation", "기준 구현": "implementation", implementation: "implementation",
  "입력": "inputs", "기준 입력": "inputs", inputs: "inputs", input: "inputs",
  "대조": "comparison", "출력 대조": "comparison", comparison: "comparison", compare: "comparison",
};
const EMPTY = new Set(["", "-", "?", "tbd", "todo", "미정", "없음"]);

const filled = (value: string): boolean => {
  const v = value.trim();
  return !EMPTY.has(v.toLowerCase()) && !/^<[^]*>$/.test(v);
};

/**
 * The lines of the description's first section whose heading (levels ## to ####) matches `heading`, up to the next
 * heading of its level or higher; undefined when it has none.
 */
export const descriptionSection = (description: string, heading: RegExp): string[] | undefined => {
  const lines = description.split(/\r?\n/);
  const start = lines.findIndex((line) => {
    const m = HEADING.exec(line);
    return m !== null && m[1]!.length >= 2 && m[1]!.length <= 4 && heading.test(m[2]!);
  });
  if (start < 0) return undefined;
  const level = HEADING.exec(lines[start]!)![1]!.length;
  const end = lines.findIndex((line, i) => i > start && (HEADING.exec(line)?.[1]!.length ?? Infinity) <= level);
  return lines.slice(start + 1, end < 0 ? undefined : end);
};

/** Whether the task needs an oracle, why, and which of its fields the description leaves empty (none when it does not apply). */
export const oracleCheck = (task: Pick<ToodoTask, "title" | "description" | "criteria" | "refs">): OracleCheck => {
  const refs = new Set(task.refs.filter((r) => r.startsWith("oracle:")).map((r) => r.slice("oracle:".length).trim()));
  const section = descriptionSection(task.description, ORACLE_HEADING);
  let reason: string;
  if (refs.has("required")) reason = "oracle:required ref";
  else if (refs.has("none")) return { applies: false, reason: "oracle:none ref", missing: [] };
  else if (section) reason = "description has an oracle section";
  else {
    const ask = ORACLE_ASK.exec(`${task.title}\n${task.description}\n${task.criteria.map((c) => c.text).join("\n")}`);
    if (!ask) return { applies: false, reason: "no regenerate/production-data signal", missing: [] };
    reason = `judged from the task: "${ask[0]}"`;
  }
  const found = new Set<OracleField>();
  for (const line of section ?? []) {
    const m = ITEM.exec(line);
    const field = m ? LABELS[m[1]!.toLowerCase()] : undefined;
    if (field && filled(m![2]!)) found.add(field);
  }
  return { applies: true, reason, missing: ORACLE_FIELDS.filter((f) => !found.has(f)) };
};
