import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChatMessage, ChatMessageBubble, ChatMessageMetadata } from "@astryxdesign/core/Chat";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { type LaneConversationEntry } from "@/lib/lane-conversation";
import { sendLaneMessage } from "@/web/lane-conversation";

/** Why a sent text did not go: the lane shows a question prompt, the owner holds its terminal, or what failed. */
type Refusal = { readonly code: "asking" | "takeover" } | { readonly code: "failed"; readonly reason: string };

/** A text the owner sent the lane, shown as theirs until the lane's copy of it shows. */
export type Sent = {
  readonly key: number;
  readonly text: string;
  /** The ids of the entries that showed as it was sent: the lane's copy of it is none of them, wherever it shows. */
  readonly seen: ReadonlySet<string>;
  /**
   * How far it got: on its way to the lane (`sending`), taken by the lane (`delivered`, or `unconfirmed` when the lane
   * did not confirm that it took it), or refused or failed, with why (`Refusal`).
   */
  readonly delivery: "sending" | "delivered" | "unconfirmed" | Refusal;
};

/** How much of a sent text's start finds where a copy of it that was cut short starts. */
const COPY_START = 80;

/**
 * Whether `entry` is the lane's copy of `text`, a text the owner sent it: a message the lane received that holds the
 * text under the line Dori puts above it, or, cut short (`truncated`), holds the text from its start up to the cut.
 */
export function isCopyOf(entry: LaneConversationEntry, text: string): boolean {
  if (entry.kind !== "user") return false;
  if (entry.text.includes(text)) return true;
  const start = entry.truncated === true ? entry.text.indexOf(text.slice(0, COPY_START)) : -1;
  return start !== -1 && text.startsWith(entry.text.slice(start));
}

/** The texts the owner sent a lane from its conversation, and what sends and delivers them (`useLaneSends`). */
export type LaneSends = {
  readonly sent: readonly Sent[];
  /** Shows `text` as sent at once and delivers it; `seen` are the ids of the entries shown as it was sent. */
  readonly send: (text: string, seen: Iterable<string>) => void;
  /** Delivers sent text `key` again, one that did not go. */
  readonly retry: (key: number) => void;
  /** Counts the entries `ids` as seen by every sent text: entries none of them can be a copy of. */
  readonly see: (ids: readonly string[]) => void;
  /** Drops the sent texts the lane's copies replaced, each key with its copy's id, counting the copies as seen. */
  readonly replace: (copies: ReadonlyMap<number, string>) => void;
};

/**
 * The texts the owner sent lane `laneKey` from its conversation whose copy has not replaced them yet, kept by whoever
 * keeps the conversation's draft so that they outlive a look at the lane's terminal, where the conversation is not
 * mounted. A text sent shows at once, before the lane takes it, and goes to the lane one at a time, in the order sent
 * or retried, so that the lane takes them in that order; its bubble then says what became of it, and once the lane took
 * it, the lane's copy is read at once.
 */
export function useLaneSends(laneKey: string): LaneSends {
  const m = useMessages();
  const queryClient = useQueryClient();
  const [sent, setSent] = useState<{ laneKey: string; texts: readonly Sent[] }>({ laneKey, texts: [] });
  // What was sent to another lane stays with it.
  if (sent.laneKey !== laneKey) setSent({ laneKey, texts: [] });
  const texts = sent.laneKey === laneKey ? sent.texts : [];
  const update = (change: (texts: readonly Sent[]) => readonly Sent[]) =>
    setSent((current) => (current.laneKey === laneKey ? { laneKey, texts: change(current.texts) } : current));
  const keys = useRef(0);
  const deliveries = useRef<Promise<void>>(Promise.resolve());
  const deliver = (key: number, text: string) => {
    deliveries.current = deliveries.current.then(async () => {
      let delivery: Sent["delivery"];
      try {
        const reply = await sendLaneMessage(laneKey, text);
        delivery = reply.ok
          ? reply.delivery
          : reply.code === "asking" || reply.code === "takeover"
            ? { code: reply.code }
            : { code: "failed", reason: reply.error };
      } catch (error) {
        delivery = { code: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
      }
      update((current) => current.map((message) => (message.key === key ? { ...message, delivery } : message)));
      if (typeof delivery !== "object") {
        void queryClient.refetchQueries({ queryKey: ["lane-conversation", laneKey], exact: true, type: "active" });
      }
    });
  };
  return {
    sent: texts,
    send: (text, seen) => {
      const key = ++keys.current;
      update((current) => [...current, { key, text, delivery: "sending", seen: new Set(seen) }]);
      deliver(key, text);
    },
    retry: (key) => {
      const message = texts.find((candidate) => candidate.key === key);
      if (message === undefined) return;
      update((current) => current.map((other) => (other.key === key ? { ...other, delivery: "sending" } : other)));
      deliver(key, message.text);
    },
    see: (ids) => update((current) => current.map((message) => ({ ...message, seen: new Set([...message.seen, ...ids]) }))),
    replace: (copies) =>
      update((current) =>
        current
          .filter((message) => !copies.has(message.key))
          .map((message) => ({ ...message, seen: new Set([...message.seen, ...copies.values()]) })),
      ),
  };
}

/**
 * A text the owner sent, in the same muted bubble as the lane's copy of it that replaces it, so that it does not change
 * colour then. It shows as soon as it is sent and says it is sending until the copy comes, and that it is not confirmed
 * when the lane did not confirm that it took it. One the lane refused or that did not reach it says why, with a retry
 * that sends it again (`onRetry`).
 */
export function SentMessage({ text, delivery, onRetry }: { text: string; delivery: Sent["delivery"]; onRetry: () => void }) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const refusal = typeof delivery === "object" ? delivery : null;
  return (
    <ChatMessage sender="user">
      <ChatMessageBubble
        className="bg-muted"
        metadata={
          <ChatMessageMetadata
            status={refusal === null ? undefined : "error"}
            footer={
              refusal === null ? (
                delivery === "unconfirmed" ? t.notConfirmed : t.sending
              ) : (
                <span role="alert" className="flex flex-wrap items-center gap-1">
                  <span className="break-words-keep text-destructive">
                    {breakAtHyphens(
                      refusal.code === "failed"
                        ? t.sendFailed(refusal.reason)
                        : refusal.code === "takeover"
                          ? t.sendTakeover
                          : t.sendAsking,
                    )}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    label={m.common.retry}
                    className="pointer-coarse:min-h-11"
                    changesData
                    onClick={onRetry}
                  />
                </span>
              )
            }
          />
        }
      >
        <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(text)}</span>
      </ChatMessageBubble>
    </ChatMessage>
  );
}
