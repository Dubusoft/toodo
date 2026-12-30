import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { ChatMessage, ChatMessageBubble, ChatMessageMetadata } from "@astryxdesign/core/Chat";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import {
  changeKeptTexts,
  isRunning,
  keepSentText,
  restoredTexts,
  type SentText,
  type SentTextsChange,
} from "@/components/lane-conversation/outbox";
import { type TaskId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import {
  type LaneCommandRun,
  type LaneContinuation,
  type LaneContinueRefusal,
  type LaneConversationEntry,
  type LaneConversationReply,
} from "@/lib/lane-conversation";
import { showLaneScreen } from "@/lib/lane-screen";
import { randomId } from "@/lib/random-id";
import { sendLaneMessage } from "@/web/lane-conversation";

/** A text the owner sent the lane, shown as theirs until the lane's copy of it shows; `key` tells it on this page. */
export type Sent = SentText & { readonly key: number };

/** How long to wait before asking again how a command that still runs in the lane ended. */
const RUNNING_ASK_MS = 2_000;

/** How much of a sent text's start finds where a copy of it that was cut short starts. */
const COPY_START = 80;

/**
 * Whether `entry` is the lane's copy of `text`, a text the owner sent it: a message the lane received that holds the
 * text under the line Dori puts above it, or, cut short (`truncated`), holds the text from its start up to the cut. A
 * skill's command shows there as the words after its name.
 */
export function isCopyOf(entry: LaneConversationEntry, text: string): boolean {
  if (entry.kind !== "user") return false;
  if (entry.text.includes(text)) return true;
  if (entry.text.trim() === /^\/skill:\S+\s+([\s\S]+)$/.exec(text)?.[1]) return true;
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
  /** Settles the texts that wait for the lane that continues this closed one as that lane started or did not. */
  readonly continued: (lane: LaneContinuation) => void;
};

const CONTINUE_REFUSALS: ReadonlySet<string> = new Set<LaneContinueRefusal>([
  "no-session", "manual", "runner-away", "runner-outdated", "no-slot", "start-failed",
]);
const isContinueRefusal = (code: string): code is LaneContinueRefusal => CONTINUE_REFUSALS.has(code);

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
  const settle = (clientId: string, delivery: Sent["delivery"], to?: string, command?: LaneCommandRun) =>
    update((current) =>
      current.map((message) =>
        message.clientId === clientId ? { ...message, delivery, command, ...(to === undefined ? {} : { laneKey: to }) } : message,
      ),
    );
  // The closed lane's read says from now on that the new lane starts, so that a failure it read of an earlier start is
  // not taken for this one's; its reads then follow the start (`LaneConversation`).
  const startsIn = async (to: string) => {
    const queryKey = ["lane-conversation", laneKey, "closed"];
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData<LaneConversationReply>(
      queryKey,
      (reply) => reply && { ...reply, links: { ...reply.links, continuedIn: { laneKey: to, state: "starting" } } },
    );
    void queryClient.refetchQueries({ queryKey, exact: true, type: "active" });
  };
  const deliveries = useRef<Promise<void>>(Promise.resolve());
  const deliver = (clientId: string, text: string) => {
    deliveries.current = deliveries.current.then(async () => {
      let delivery: Sent["delivery"];
      let to: string | undefined;
      let command: LaneCommandRun | undefined;
      try {
        const reply = await sendLaneMessage(laneKey, text, clientId);
        delivery = reply.ok
          ? reply.delivery
          : reply.code === "asking" || reply.code === "takeover"
            ? { code: reply.code }
            : isContinueRefusal(reply.code)
              ? { code: "not-continued", why: reply.code, reason: reply.error }
              : { code: "failed", reason: reply.error };
        if (reply.ok) ({ laneKey: to, command } = reply);
        if (reply.ok && reply.delivery === "starting" && to !== undefined) await startsIn(to);
      } catch (error) {
        delivery = { code: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
      }
      settle(clientId, delivery, to, command);
      if (typeof delivery !== "object" && to === undefined) {
        void queryClient.refetchQueries({ queryKey: ["lane-conversation", laneKey], exact: true, type: "active" });
      }
    });
  };
  // Sending the text of a running command again runs nothing: it answers what became of it (`LaneCommandRun`).
  const running = texts.filter(isRunning);
  const runningIds = running.map(({ clientId }) => clientId).join();
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (runningIds === "") return;
    let stopped = false;
    const ask = async ({ clientId, text }: Sent) => {
      try {
        const reply = await sendLaneMessage(laneKey, text, clientId);
        if (reply.ok && reply.command !== undefined && reply.command.outcome !== "running") settle(clientId, "delivered", undefined, reply.command);
      } catch {
        // Out of reach for now: it is asked again.
      }
    };
    const timer = setTimeout(() => {
      void Promise.all(running.map(ask)).then(() => {
        if (!stopped) setAsked((count) => count + 1);
      });
    }, RUNNING_ASK_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [laneKey, runningIds, asked]);
  return {
    sent: texts,
    send: (text, seen) => {
      const message: SentText = { clientId: randomId(), text, delivery: "sending", seen: new Set(seen) };
      const key = ++keys.current;
      keepSentText(laneKey, message);
      // What became of an earlier command was read by now, and nothing in the conversation replaces it.
      show((current) => [...current.filter((earlier) => earlier.command === undefined || isRunning(earlier)), { ...message, key }]);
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
    continued: ({ state, code = "start-failed", error = "" }) => {
      if (state === "starting" || !texts.some((message) => message.delivery === "starting")) return;
      const delivery: Sent["delivery"] = state === "started" ? "delivered" : { code: "not-continued", why: code, reason: error };
      update((current) => current.map((message) => (message.delivery === "starting" ? { ...message, delivery } : message)));
    },
  };
}

/**
 * A text the owner sent, in the same muted bubble as the lane's copy of it that replaces it, so that it does not change
 * colour then. It shows as soon as it is sent and says it is sending until the copy comes, and that it is not confirmed
 * when it is not known whether the lane took it. One the lane refused or that did not reach it says why. Both offer a
 * retry that sends it again (`onRetry`), which types nothing twice. A text sent from a closed lane says that a new lane
 * starts for it, then which lane took it (`laneKey`), with a button that opens that lane. One that ran as a command of
 * the lane says what became of it (`command`), with what the command said.
 */
export function SentMessage({
  text,
  delivery,
  laneKey,
  command,
  onRetry,
}: {
  text: string;
  delivery: Sent["delivery"];
  laneKey?: string;
  command?: LaneCommandRun;
  onRetry: () => void;
}) {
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
            footer={
              command !== undefined ? (
                <span role="status" className="flex min-w-0 flex-col gap-1">
                  {command.output !== undefined && (
                    <span className="max-h-60 overflow-y-auto text-start whitespace-pre-wrap wrap-anywhere">{command.output}</span>
                  )}
                  {(command.outcome !== "ran" || command.output === undefined) && (
                    <span className="break-words-keep">{t.commandOutcome[command.outcome]}</span>
                  )}
                </span>
              ) : refusal === null ? (
                delivery === "unconfirmed" ? (
                  <span className="flex flex-wrap items-center gap-1">
                    {t.notConfirmed}
                    {retry}
                  </span>
                ) : delivery === "starting" ? (
                  t.startingNewLane
                ) : delivery === "delivered" && laneKey !== undefined ? (
                  <span className="flex flex-wrap items-center gap-1">
                    {t.sentToNewLane}
                    <OpenLaneButton laneKey={laneKey} />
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
                        : refusal.code === "not-continued"
                          ? t.notContinued[refusal.why](refusal.reason)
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

/** A button that opens lane `laneKey`'s screen, which `task` heads until the Dori status lists the lane. */
export function OpenLaneButton({ laneKey, task = null }: { laneKey: string; task?: TaskId | null }) {
  const t = useMessages().details.lane.conversation;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="max-md:min-h-11"
      label={t.openLane(laneKey)}
      icon={<ArrowRight />}
      onClick={() => showLaneScreen({ laneKey, task, start: false })}
    >
      {breakAtHyphens(laneKey)}
    </Button>
  );
}
