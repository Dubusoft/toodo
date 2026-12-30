import type { LaneFileReply, LaneFileRequest } from "../../../../../src/lib/lane-conversation.ts";
import type { FlowDeps } from "./done-flow.ts";
import { FILE_LIMITS, hash, portableComponent } from "./lane-file-contract.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { errText } from "./line-text.ts";
import { takesOwnerInput } from "./registry.ts";

/*
 * A file the owner attaches in a lane's conversation (the supervisor Worker's `lane-file`): to a message to a lane opened
 * in a workspace without a task, or to the answer to a lane's question. The file goes straight to the lane's attachment
 * directory through its runner, as `dori attach` puts the lead's there, and the app writes the path it has on the lane's
 * machine into the message or the answer. A lane its owner drives in its terminal alone takes none.
 */

/** `name` as one file name every runner's file system takes, its extension kept. */
export const ownerFileName = (name: string): string => {
  const clean = name.normalize("NFC").replace(/[\s\\/\x00-\x1f\x7f<>:"|?*`]+/g, "_").replace(/^\.+|\.+$/g, "");
  let kept = clean;
  // Cut from the front, one character at a time, so that no character is split.
  while (Buffer.byteLength(kept) > FILE_LIMITS.componentBytes) kept = Array.from(kept).slice(1).join("");
  return portableComponent(kept) ? kept : "file";
};

export const attachOwnerFile = async (deps: Pick<FlowDeps, "registry" | "ops">, request: LaneFileRequest): Promise<LaneFileReply> => {
  const lane = (await deps.registry.open()).find((l) => l.key === request.laneKey);
  if (!lane) return { ok: false, code: "not-found", error: `No open lane ${request.laneKey}` };
  const owner = takesOwnerInput(lane);
  if (lane.webManual && !owner) return { ok: false, code: "unsupported", error: `lane ${lane.key} takes no files in its conversation` };
  const data = Buffer.from(request.base64, "base64");
  const path = ownerFileName(request.name);
  const file = { path, bytes: data.length, sha256: hash(data), base64: data.toString("base64") };
  try {
    const { dir } = await deps.ops.attach(lane, { directories: [], files: [file] }, owner ? { owner } : {});
    // The runner's own separator: a Windows runner answers a backslash path.
    return { ok: true, path: `${dir}${/^[A-Za-z]:\\/.test(dir) ? "\\" : "/"}${path}` };
  } catch (e) {
    return { ok: false, code: e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED" ? "unsupported" : "unavailable", error: errText(e) };
  }
};
