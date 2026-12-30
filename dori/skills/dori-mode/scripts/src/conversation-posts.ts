import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./durable-write.ts";
import type { Lane } from "./registry.ts";
import { withStateLockSync } from "./state-lock.ts";

/*
 * The result and state posts of a lane that works for its owner outside a Toodo task: one that continues a closed lane
 * (lane-continue.ts), or one whose task's result is handed over already. Its posts are kept under
 * `<stateDir>/conversation-posts/<lane key>.json` and shown in its conversation (lane-continue.ts withRecordedTexts),
 * where the owner wrote to it.
 */

/** One post: `fact` names what it says, so that a fact is posted once. */
type ConversationPost = { readonly fact: string; readonly text: string; readonly at: number };

const directory = (stateDir: string): string => join(stateDir, "conversation-posts");
const recordPath = (stateDir: string, lane: string): string => join(directory(stateDir), `${lane}.json`);

/**
 * Whether posts about `lane` go to its conversation: it has no task of its own to show them on, or that task is
 * finished.
 */
export const postsInConversation = (lane: Pick<Lane, "task" | "continues" | "finished">): boolean =>
  lane.finished !== undefined || (lane.task === undefined && lane.continues !== undefined);

export const conversationPosts = (stateDir: string, lane: string): readonly ConversationPost[] => {
  const path = recordPath(stateDir, lane);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as ConversationPost[] : [];
};

/** Adds `post` to `lane`'s conversation unless its fact is posted already, and returns the post that stands. */
export const addConversationPost = (stateDir: string, lane: string, post: ConversationPost): ConversationPost =>
  withStateLockSync(join(directory(stateDir), "conversation-posts.lock.sqlite"), () => {
    const posts = conversationPosts(stateDir, lane);
    const standing = posts.find(({ fact }) => fact === post.fact);
    if (standing) return standing;
    writeFileAtomic(recordPath(stateDir, lane), JSON.stringify([...posts, post]), 0o600);
    return post;
  });
