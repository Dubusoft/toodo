import { expect, test } from "bun:test";

import { laneConversationMode } from "../src/lane-conversation.ts";

const config = { laneConversation: ["blog-*"] };
const all = { effectKey: true, statusLine: true, takeIds: true, decided: false, form: false, formNotice: false, taskDocuments: false, keyedDecisions: false };

test("a lane is launched in conversation mode only when its key matches, the server has every capability and its runner announced the feature", () => {
  expect(laneConversationMode(config, "blog-1", all, true)).toBe("c");
  const off: [string, Parameters<typeof laneConversationMode>][] = [
    ["key not named", [config, "app-1", all, true]],
    ["no patterns", [{ laneConversation: [] }, "blog-1", all, true]],
    ["runner without lane-answer-v1 (or disconnected)", [config, "blog-1", all, false]],
    ["server not probed or probe failed", [config, "blog-1", undefined, true]],
    ["server lacks effect_key", [config, "blog-1", { ...all, effectKey: false }, true]],
    ["server lacks status_line", [config, "blog-1", { ...all, statusLine: false }, true]],
    ["server lacks take ids", [config, "blog-1", { ...all, takeIds: false }, true]],
  ];
  for (const [why, args] of off) expect([why, laneConversationMode(...args)]).toEqual([why, undefined]);
});
