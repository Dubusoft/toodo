import { LANE_SEND_TEXT_MAX } from "../../../../../src/lib/lane-conversation.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type LaneAnswerInput, LaneOpsError } from "./lane-ops.ts";
import { errText } from "./line-text.ts";
import { withdrawForOwner } from "./owner-withdrawal.ts";
import { type Lane, takesOwnerInput } from "./registry.ts";

/*
 * `dori lane answer <key> (--option N | --text TEXT) [--question KEY]`: the lead's answer to the question or approval
 * prompt a lane's screen shows (the LANE_ASKING line), instead of typing into its pane by hand. The lane's runner reads
 * the screen again and presses the prompt's keys only while it still shows a prompt (the one `question` names, when
 * given), so an answer never lands on a prompt it was not meant for. A lane its owner took over in the web terminal is
 * refused before anything reaches the runner.
 *
 * The owner's answer from the web app's lane panel (the supervisor Worker's `lane-answer`) takes the same way, always
 * naming the prompt's key from the status snapshot (`SupervisorLaneQuestion.key`). It withdraws
 * a done claim the lane made, as the owner's messages do (owner-withdrawal.ts).
 */

/**
 * The answer's outcome as one line for the lead, plus why a refused one was refused: the owner took the lane over
 * (`takeover`), the prompt is gone or another one shows (`stale`), the prompt cannot take the answer (`invalid`), or
 * the runner cannot answer prompts (`unsupported`). A failure without a refusal is the runner's or the pane's.
 */
type LaneAnswerResult = {
  readonly ok: boolean;
  readonly line: string;
  readonly refusal?: "stale" | "takeover" | "invalid" | "unsupported";
};

/** Who answers: the lead (`dori lane answer`) or the owner (the web app's lane panel). */
type LaneAnswerFrom = "lead" | "owner";

const choiceText = (answer: LaneAnswerInput): string => ("option" in answer ? `option ${answer.option + 1}` : "an own answer");

export const answerLane = async (
  deps: FlowDeps, lane: Lane, answer: LaneAnswerInput, from: LaneAnswerFrom = "lead",
): Promise<LaneAnswerResult> => {
  const refused = (refusal: NonNullable<LaneAnswerResult["refusal"]>, why: string): LaneAnswerResult =>
    ({ ok: false, refusal, line: `LANE_ANSWER_REFUSED ${lane.key}: ${why}; nothing was pressed` });
  if ("option" in answer && (!Number.isInteger(answer.option) || answer.option < 0)) return refused("invalid", "the option is not a number from 1");
  const text = "text" in answer ? answer.text.trim() : undefined;
  if (text !== undefined && (!text || text.length > LANE_SEND_TEXT_MAX)) return refused("invalid", `the text must be 1 to ${LANE_SEND_TEXT_MAX} characters`);
  if ((await deps.registry.read(lane.key) ?? lane).ownerTakeover) {
    return refused("takeover", "the owner took over this lane in the web terminal; answer again after the owner releases it (dori status shows takeover)");
  }
  let result;
  try {
    const owner = from === "owner" && takesOwnerInput(lane) ? { owner: true as const } : {};
    result = await deps.ops.answer(lane, text === undefined ? { ...answer, ...owner } : { ...(answer.question !== undefined ? { question: answer.question } : {}), text, ...owner });
  } catch (e) {
    if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") return refused("unsupported", `the lane's runner cannot answer prompts (${e.detail}); update it, or answer in its pane`);
    return { ok: false, line: `LANE_ANSWER_FAILED ${lane.key}: ${errText(e)}; read the pane` };
  }
  const detail = result.detail ? `: ${result.detail}` : "";
  switch (result.outcome) {
    case "answered":
      if (from === "owner") await withdrawForOwner(deps, lane.key, "the user answered the lane's question after it");
      return { ok: true, line: `LANE_ANSWERED ${lane.key}: ${choiceText(answer)}${from === "owner" ? " (the owner's)" : ""} was given and the prompt left the screen` };
    case "stale":
      return refused("stale", `the prompt is no longer on the lane's screen${detail}`);
    case "invalid":
      return refused("invalid", `the prompt cannot take ${choiceText(answer)}${detail}`);
    case "failed":
      return { ok: false, line: `LANE_ANSWER_FAILED ${lane.key}${detail}; read the pane` };
  }
};
