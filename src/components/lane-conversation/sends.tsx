import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChatMessage, ChatMessageBubble, ChatMessageMetadata } from "@astryxdesign/core/Chat";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import {
  changeKeptTexts,
  keepSentText,
  restoredTexts,
  type SentText,
  type SentTextsChange,
} from "@/components/lane-conversation/outbox";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { type LaneConversationEntry } from "@/lib/lane-conversation";
import { randomId } from "@/lib/random-id";
import { sendLaneMessage } from "@/web/lane-conversation";

/** A text the owner sent the lane, shown as theirs until the lane's copy of it shows; `key` tells it on this page. */
export type Sent = SentText & { readonly key: number };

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
  /** Delivers sent text `key` again, one that did not go or is not known to have, under the client id it has. */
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
 * it, the lane's copy is read at once. Until then the text is kept on this device too (`outbox.ts`), and a page that
 * loads shows the lane's kept texts again.
 */
export function useLaneSends(laneKey: string): LaneSends {
  const m = useMessages();
  const queryClient = useQueryClient();
  const keys = useRef(0);
  const restored = (): { laneKey: string; texts: readonly Sent[] } => ({
    laneKey,
    texts: restoredTexts(laneKey).map((text) => ({ ...text, key: ++keys.current })),
  });
  const [sent, setSent] = useState(restored);
  // What was sent to another lane stays with it.
  if (sent.laneKey !== laneKey) setSent(restored());
  const texts = sent.laneKey === laneKey ? sent.texts : [];
  const show = (change: (texts: readonly Sent[]) => readonly Sent[]) =>
    setSent((current) => (current.laneKey === laneKey ? { laneKey, texts: change(current.texts) } : current));
  const update = (change: SentTextsChange) => {
    changeKeptTexts(laneKey, change);
    show(change);
  };
  const settle = (clientId: string, delivery: Sent["delivery"]) =>
    update((current) => current.map((message) => (message.clientId === clientId ? { ...message, delivery } : message)));
  const deliveries = useRef<Promise<void>>(Promise.resolve());
  const deliver = (clientId: string, text: string) => {
    deliveries.current = deliveries.current.then(async () => {
      let delivery: Sent["delivery"];
      try {
        const reply = await sendLaneMessage(laneKey, text, clientId);
        delivery = reply.ok
          ? reply.delivery
          : reply.code === "asking" || reply.code === "takeover"
            ? { code: reply.code }
            : { code: "failed", reason: reply.error };
      } catch (error) {
        delivery = { code: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
      }
      settle(clientId, delivery);
      if (typeof delivery !== "object") {
        void queryClient.refetchQueries({ queryKey: ["lane-conversation", laneKey], exact: true, type: "active" });
      }
    });
  };
  return {
    sent: texts,
    send: (text, seen) => {
      const message: SentText = { clientId: randomId(), text, delivery: "sending", seen: new Set(seen) };
      const key = ++keys.current;
      keepSentText(laneKey, message);
      show((current) => [...current, { ...message, key }]);
      deliver(message.clientId, text);
    },
    retry: (key) => {
      const message = texts.find((candidate) => candidate.key === key);
      if (message === undefined) return;
      settle(message.clientId, "sending");
      deliver(message.clientId, message.text);
    },
    see: (ids) => update((current) => current.map((message) => ({ ...message, seen: new Set([...message.seen, ...ids]) }))),
    replace: (copies) => {
      const replaced = new Set(texts.filter((message) => copies.has(message.key)).map((message) => message.clientId));
      update((current) =>
        current
          .filter((message) => !replaced.has(message.clientId))
          .map((message) => ({ ...message, seen: new Set([...message.seen, ...copies.values()]) })),
      );
    },
  };
}

/**
 * A text the owner sent, in the same muted bubble as the lane's copy of it that replaces it, so that it does not change
 * colour then. It shows as soon as it is sent and says it is sending until the copy comes, and that it is not confirmed
 * when it is not known whether the lane took it. One the lane refused or that did not reach it says why. Both offer a
 * retry that sends it again (`onRetry`), which types nothing twice.
 */
export function SentMessage({ text, delivery, onRetry }: { text: string; delivery: Sent["delivery"]; onRetry: () => void }) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const refusal = typeof delivery === "object" ? delivery : null;
  const retry = (
    <Button
      variant="ghost"
      size="sm"
      label={m.common.retry}
      className="pointer-coarse:min-h-11"
      changesData
      onClick={onRetry}
    />
  );
  return (
    <ChatMessage sender="user">
      <ChatMessageBubble
        className="bg-muted"
        metadata={
          <ChatMessageMetadata
            status={refusal === null ? undefined : "error"}
            footer={
              refusal === null ? (
                delivery === "unconfirmed" ? (
                  <span className="flex flex-wrap items-center gap-1">
                    {t.notConfirmed}
                    {retry}
                  </span>
                ) : (
                  t.sending
                )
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
                  {retry}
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
