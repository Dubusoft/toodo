import { type FileHandle, open } from "node:fs/promises";

import { LANE_CONVERSATION_OUTPUT_MAX, type LaneToolOutput } from "../../../../../../src/lib/lane-conversation.ts";
import {
  callEntryId, itemId, type LiveMessages, type OmoItem, parsed, sessionItems, sessionPath, textOf, toolCallsOf,
} from "./omo-read.ts";

/**
 * What one tool call of a lane's omo session put out, for the Conversation tab's unfolded row (`q.lane.tool-output`).
 * The conversation itself leaves outputs out (`outputOnDemand`). An entry's id is a hash, so the call is found by the
 * message that made it: one a live watch saw end (omo-watch.ts), or the one that starts where the entry says in the
 * session's file (`line`), whose result follows it there. Only the text of that one result is answered, cut as an entry
 * cuts it.
 */

/** How many bytes of the session's file are read at a time while the call's result is looked for. */
const READ_BYTES = 1_048_576;

/** The id omo gave the call whose entry is `entry`, when assistant message `item` made it. */
const callIdIn = (item: OmoItem, entry: string): string | undefined => {
  if (item.role !== "assistant") return undefined;
  const id = itemId(item);
  return toolCallsOf(parsed(item.content), undefined).find((_call, index) => callEntryId(id, index) === entry)?.callId;
};

/** The whole lines of `file` from byte offset `from` on, each with its own offset. */
async function* linesFrom(file: FileHandle, from: number): AsyncGenerator<{ readonly text: string; readonly from: number }> {
  let rest: Buffer[] = [];
  let start = from;
  for (let at = from; ;) {
    const buffer = Buffer.alloc(READ_BYTES);
    const { bytesRead } = await file.read(buffer, 0, READ_BYTES, at);
    if (bytesRead === 0) return;
    at += bytesRead;
    let bytes = buffer.subarray(0, bytesRead);
    for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a)) {
      const line = Buffer.concat([...rest, bytes.subarray(0, end)]);
      yield { text: line.toString("utf8"), from: start };
      start += line.length + 1;
      rest = [];
      bytes = bytes.subarray(end + 1);
    }
    if (bytes.length > 0) rest.push(bytes);
  }
}

/** The output of result `item`, cut as an entry's is. */
const outputOf = (item: OmoItem): LaneToolOutput => {
  const text = textOf(parsed(item.content));
  return text.length <= LANE_CONVERSATION_OUTPUT_MAX ? { output: text }
    : { output: text.slice(0, LANE_CONVERSATION_OUTPUT_MAX).replace(/[\uD800-\uDBFF]$/, ""), truncated: true };
};

/**
 * The output of the call of entry `entry` of omo session `session`, whose file is in `dir`; undefined when no message
 * `live` holds, nor the one at `line`, made that call.
 */
export const readToolOutput = async (
  dir: string, session: string, { entry, line }: { readonly entry: string; readonly line?: number }, live?: LiveMessages,
): Promise<LaneToolOutput | undefined> => {
  const seen = live?.items.map((item) => callIdIn(item, entry)).find((id) => id !== undefined);
  /** The result of call `callId` a live watch holds, which the file may not hold yet. */
  const held = (callId: string): OmoItem | undefined =>
    live?.results.get(callId) ?? live?.items.findLast((item) => item.callId === callId);
  const result = seen === undefined ? undefined : held(seen);
  if (result !== undefined) return outputOf(result);
  const path = line === undefined ? undefined : await sessionPath(dir, session);
  if (path === undefined) return seen === undefined ? undefined : { output: null };
  const file = await open(path, "r");
  try {
    let callId: string | undefined;
    for await (const slice of linesFrom(file, line!)) {
      if (callId === undefined) {
        const [item] = sessionItems(slice).items;
        callId = item && callIdIn(item, entry);
        if (callId === undefined) return undefined;
        const newer = held(callId);
        if (newer !== undefined) return outputOf(newer);
        continue;
      }
      // Lines run to megabytes: only one that names the call is parsed.
      if (!slice.text.includes(callId)) continue;
      const found = sessionItems(slice).items.find((item) => item.callId === callId);
      if (found !== undefined) return outputOf(found);
    }
    return callId === undefined ? undefined : { output: null };
  } finally {
    await file.close();
  }
};
