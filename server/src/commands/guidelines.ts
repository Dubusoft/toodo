// Commands for the guidelines of a workspace and the global ones every workspace follows:
// rules and memories that agents read before working on a task.

import { guidelineId, workspaceId } from "../domain/model.ts";
import { command, rejected } from "./errors.ts";
import { guideline, guidelineBody, type Command } from "./types.ts";

/** The guidelines of a workspace: rules first, then memories, each in the order they were
 * added. */
export const listGuidelines: Command<"listGuidelines"> = command((storage, workspace) =>
  storage.listGuidelines(workspaceId(workspace)).map(guideline));

/** The guidelines a task of the workspace follows, global ones included; the global ones
 * alone without a workspace. */
export const listEffectiveGuidelines: Command<"listEffectiveGuidelines"> = command((storage, workspace) =>
  (workspace === null
    ? storage.listGlobalGuidelines()
    : storage.listEffectiveGuidelines(workspaceId(workspace))).map(guideline));

export const addGuideline: Command<"addGuideline"> = command((storage, input) =>
  guideline(storage.addGuideline({
    workspaceId: workspaceId(input.workspaceId),
    kind: input.kind,
    body: guidelineBody(input.body),
  })));

export const addGlobalGuideline: Command<"addGlobalGuideline"> = command((storage, input) =>
  guideline(storage.addGuideline({
    workspaceId: null,
    kind: input.kind,
    body: guidelineBody(input.body),
  })));

/** Replaces the kind and body of a guideline, and the effect of a memory when one is given,
 * keeping the stored effect otherwise. A rule stays `unrated`: rating one is refused. */
export const updateGuideline: Command<"updateGuideline"> = command((storage, input) => {
  const effect = input.effect ?? null;
  if (input.kind === "rule" && effect !== null && effect !== "unrated") {
    throw rejected(
      `guideline ${input.id} is a rule, which is the owner's and is never rated; rate only memories, e.g. call update_guideline with the id of a memory and effect ${effect}`,
    );
  }
  const body = guidelineBody(input.body);
  return guideline(storage.updateGuideline(guidelineId(input.id), input.kind, body, effect));
});

/** Deletes a guideline and returns it as it was. */
export const deleteGuideline: Command<"deleteGuideline"> = command((storage, id) =>
  guideline(storage.deleteGuideline(guidelineId(id))));
