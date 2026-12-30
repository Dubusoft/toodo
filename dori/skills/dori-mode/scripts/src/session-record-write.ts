import type { Topic, TopicText } from "./session-record-result.ts";
import { isRecord } from "./guards.ts";
import { laneRunId } from "./lane-toodo.ts";
import type { Lane } from "./registry.ts";
import { type ToodoClientConfig, ToodoMcp, ToodoWriteFailed, ToodoWriter } from "./toodo-client.ts";

/** A checked topic of a session, ready to be written to Toodo. */
export type TopicWrite = Pick<Topic, "title" | "type" | "task" | "finished" | "purpose"> & {
  readonly text: TopicText;
  /** Its pull requests as task refs. */
  readonly refs: readonly string[];
  /** The ref only this topic of this session has, by which a task made before a crash is found again. */
  readonly ref: string;
};

const idOf = (reply: unknown): number | undefined => {
  const raw = isRecord(reply) && isRecord(reply.task) ? reply.task : reply;
  return isRecord(raw) && typeof raw.id === "number" ? raw.id : undefined;
};

/** The task that has `ref`, else a new one in `workspace`. */
const ownTask = async (mcp: ToodoMcp, workspace: number, topic: TopicWrite, refs: readonly string[]): Promise<number> => {
  const known = await mcp.call("current_task", { ref: topic.ref }).then(idOf, (e: unknown) => {
    if (e instanceof ToodoWriteFailed && / matches 0 tasks /.test(e.message)) return undefined;
    throw e;
  });
  if (known !== undefined) return known;
  const id = idOf(await mcp.call("create_task", {
    workspace_id: workspace, task_type: topic.type, title: topic.title, refs: [topic.ref, ...refs],
    description: `## Purpose\n${topic.purpose}\n\n## Background\n${topic.text.started}`,
  }));
  if (id === undefined) throw new ToodoWriteFailed("toodo-server create_task answered no task id");
  return id;
};

/**
 * Writes topic `index` of `lane`'s record to Toodo and returns its task. Work on an existing task is added to its
 * notes and leaves its status alone; other work gets a task of its own, completed when it is finished and paused when
 * work remains. A write a crash interrupted goes on without repeating anything.
 */
export const writeTopic = async (
  config: ToodoClientConfig, lane: Pick<Lane, "key" | "workspace" | "fileRun">, topic: TopicWrite, index: number,
): Promise<number> => {
  const mcp = new ToodoMcp(config);
  const writer = new ToodoWriter(config);
  const refs = [...topic.refs, `lane:${lane.key}`];
  const { note, conclusion, decisions, started, paused } = topic.text;
  const decide = async (id: number): Promise<void> => {
    for (const [i, decision] of decisions.entries()) {
      if (typeof decision === "string") await writer.addProgressNote(id, decision, "decision");
      else await writer.addDecision(id, decision, `${laneRunId(lane)}:${index}:${i}`);
    }
  };
  if (topic.task !== null) {
    const known = await writer.read(topic.task);
    const missing = refs.filter((ref) => !known.refs.includes(ref));
    if (missing.length) await mcp.call("update_task", { id: topic.task, refs: missing });
    await decide(topic.task);
    await writer.addProgressNote(topic.task, note);
    return topic.task;
  }
  if (lane.workspace === undefined) throw new ToodoWriteFailed(`lane ${lane.key} names neither a task nor a workspace to record in`);
  const id = await ownTask(mcp, lane.workspace, topic, refs);
  const task = await writer.read(id);
  if (task.status === "done") return id;
  // The note is written last but one, so a planned task that has it was paused already.
  if (task.notes.some((n) => n.body === note) && task.status === "planned") return id;
  await writer.startTask(id, { reason: started });
  await decide(id);
  if (!topic.finished || conclusion) await writer.addProgressNote(id, note);
  if (topic.finished) await writer.completeTask(id, { note: conclusion ?? note });
  else await writer.pause(id, paused);
  return id;
};
