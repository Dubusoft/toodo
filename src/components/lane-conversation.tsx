import { memo, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type QueryState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Wrench } from "lucide-react";
import { ChatMessage, ChatMessageBubble, ChatMessageList, ChatMessageMetadata } from "@astryxdesign/core/Chat";
import { Markdown } from "@/components/task-common";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import {
  LANE_CONVERSATION_IDLE_POLL_MS,
  LANE_CONVERSATION_WORKING_POLL_MS,
  type LaneConversation as ConversationWindow,
  type LaneConversationEntry,
  type LaneConversationReply,
} from "@/lib/lane-conversation";
import { cn } from "@/lib/utils";
import { readLaneConversation } from "@/web/lane-conversation";

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const pageVisible = () => document.visibilityState === "visible";

/** The version the runner gave the last window read, while that read succeeded: the reads stream from it. */
function streamVersion(state: QueryState<LaneConversationReply, Error>): number | undefined {
  return state.status === "success" && state.data?.ok === true ? state.data.conversation.version : undefined;
}

/** How near its end, in pixels, the conversation counts as scrolled to its end, as the chat counts it. */
const NEAR_END_PX = 40;

/**
 * `shown` with the entries of a newer window, `next`, merged in by id: an entry both hold takes its newer version in
 * place (a tool call whose output came), one only `next` holds is appended in its order, and one only `shown` holds
 * stays, as the window moved past it.
 */
function mergeEntries(
  shown: readonly LaneConversationEntry[],
  next: readonly LaneConversationEntry[],
): readonly LaneConversationEntry[] {
  const places = new Map(shown.map((entry, index) => [entry.id, index]));
  const merged = [...shown];
  for (const entry of next) {
    const place = places.get(entry.id);
    if (place === undefined) {
      places.set(entry.id, merged.length);
      merged.push(entry);
    } else {
      merged[place] = entry;
    }
  }
  return merged;
}

// A tool call's chip: its name, small and in monospace, on the muted surface code blocks use too.
const chip =
  "inline-flex max-w-full items-center gap-1 rounded-full border bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground";

/**
 * One tool call of the lane's agent: a chip with the tool's name, its output folded under it in monospace, marked when
 * it was cut. A call whose result has not come yet, or came empty, is the chip alone, saying so.
 */
function ToolCall({ name, output, truncated }: { name: string; output: string | null; truncated: boolean }) {
  const t = useMessages().details.lane.conversation;
  const label = (
    <>
      <Wrench aria-hidden className="size-3 shrink-0" />
      <span className="sr-only">{t.tool} </span>
      <span title={name} className="min-w-0 truncate">
        {name}
      </span>
    </>
  );
  if (output === null || output === "") {
    return (
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className={chip}>{label}</span>
        <span className="text-xs text-muted-foreground">{output === null ? t.noOutput : t.emptyOutput}</span>
      </p>
    );
  }
  return (
    <details className="group min-w-0">
      <summary
        className={cn(
          chip,
          "cursor-pointer list-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
        )}
      >
        {label}
        <ChevronRight aria-hidden className="size-3 shrink-0 transition-transform group-open:rotate-90" />
      </summary>
      <pre className="mt-1 max-h-72 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
        {output}
      </pre>
      {truncated && <p className="mt-1 text-xs text-muted-foreground">{t.outputTruncated}</p>}
    </details>
  );
}

/**
 * One entry of the conversation: a message the lane received, its agent's text, or one of its agent's tool calls. It is
 * memoized, so a read that left the entry as it was neither renders it nor parses its Markdown again.
 */
const Entry = memo(function Entry({ entry }: { entry: LaneConversationEntry }) {
  const t = useMessages().details.lane.conversation;
  // Ghost bubbles the message column wide line the agent's text and its tool calls up with the column's text.
  if (entry.kind === "tool") {
    return (
      <ChatMessage sender="assistant">
        <ChatMessageBubble variant="ghost" width="100%">
          <ToolCall name={entry.name} output={entry.output} truncated={entry.truncated === true} />
        </ChatMessageBubble>
      </ChatMessage>
    );
  }
  const cut = entry.truncated === true ? <ChatMessageMetadata footer={t.truncated} /> : undefined;
  const plain = <span className="whitespace-pre-wrap break-words-keep">{entry.text}</span>;
  return entry.kind === "user" ? (
    <ChatMessage sender="user">
      {/* Muted rather than the chat's own tint: whoever reads a lane's conversation did not write its messages. */}
      <ChatMessageBubble className="bg-muted" metadata={cut}>
        {plain}
      </ChatMessageBubble>
    </ChatMessage>
  ) : (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%" metadata={cut}>
        <Suspense fallback={plain}>
          <Markdown source={entry.text} className="text-inherit" />
        </Suspense>
      </ChatMessageBubble>
    </ChatMessage>
  );
});

/** The assistant message the lane's agent is writing now, as far as it came; replaced by its entry once it ends. */
function LiveMessage({ text }: { text: string }) {
  const plain = <span className="whitespace-pre-wrap break-words-keep">{text}</span>;
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        <div aria-live="polite" aria-busy>
          <Suspense fallback={plain}>
            <Markdown source={text} className="text-inherit" />
          </Suspense>
        </div>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/**
 * Lane `laneKey`'s conversation, read only: the messages the lane received as bubbles on the right, its agent's text as
 * Markdown on the left, and each tool call its agent made as a chip whose output unfolds under it.
 * Mounted only while its tab shows, it reads the conversation while the page shows (`document.visibilityState`). While
 * the runner watches the session, a window carries its `version`, and the next read asks for what comes after it at
 * once: the runner holds that read until the conversation changes, and the message being written (`live`) shows after
 * the entries as it grows. Without a version, or after a failed read, it reads every
 * `LANE_CONVERSATION_WORKING_POLL_MS` while the lane works (`working`), else every `LANE_CONVERSATION_IDLE_POLL_MS`.
 * Leaving the tab aborts a held read.
 * Each window read is merged into what it showed (`mergeEntries`), so the entries the window moved past stay. While it
 * is scrolled to its end it follows new entries; scrolled up, it stays where it is.
 * A runner that cannot read conversations, or a read that failed, says so in place of the entries, or under the
 * entries already shown.
 */
export function LaneConversation({ laneKey, working }: { laneKey: string; working: boolean }) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible);
  const queryClient = useQueryClient();
  const read = useQuery({
    queryKey: ["lane-conversation", laneKey],
    queryFn: ({ queryKey, signal }) => {
      const prior = queryClient.getQueryState<LaneConversationReply, Error>(queryKey);
      // `0` asks a runner that can stream for its first version; the supervisor drops it for one that cannot.
      const after = prior?.data?.ok === true ? prior.data.conversation.version ?? 0 : 0;
      return readLaneConversation(laneKey, { after, signal });
    },
    enabled: visible,
    // A streaming read is asked again as soon as it answers (below); a failed one waits like a poll.
    refetchInterval: (query) =>
      streamVersion(query.state) !== undefined
        ? false
        : working
          ? LANE_CONVERSATION_WORKING_POLL_MS
          : LANE_CONVERSATION_IDLE_POLL_MS,
    refetchIntervalInBackground: false,
    // The next read comes within seconds anyway; retrying would only hold back why this one failed.
    retry: false,
  });
  const latest = read.data?.ok === true ? read.data.conversation : null;
  const streaming = visible && !read.isError && latest?.version !== undefined;
  const { refetch, dataUpdatedAt } = read;
  useEffect(() => {
    // Each window that came with a version starts the next read, which the runner holds until something changes.
    if (streaming) void refetch({ cancelRefetch: false });
  }, [streaming, dataUpdatedAt, refetch]);
  const live = read.isError ? undefined : latest?.live || undefined;
  const [shown, setShown] = useState<{ from: ConversationWindow | null; entries: readonly LaneConversationEntry[] }>({
    from: null,
    entries: [],
  });
  if (latest !== null && latest !== shown.from) {
    setShown({ from: latest, entries: mergeEntries(shown.entries, latest.entries) });
  }
  const { entries } = shown;
  const refusal = read.data?.ok === false ? read.data : null;
  // The newest read decides: a failure after a refusal, or a refusal after a failure, replaces it.
  const unsupported = !read.isError && refusal?.code === "unsupported";
  const problem = read.isError
    ? t.failed(errorMessage(read.error, m))
    : refusal === null
      ? null
      : unsupported
        ? t.unsupported
        : t.failed(refusal.error);

  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const newest = entries.at(-1)?.id;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element !== null && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [newest, live]);

  const alarming = problem !== null && !unsupported;
  return (
    <div className="flex min-h-40 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-md border">
      <div
        ref={scroller}
        role="region"
        aria-label={t.label(laneKey)}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2"
        onScroll={(event) => {
          const element = event.currentTarget;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
        }}
      >
        {entries.length > 0 || live !== undefined ? (
          // The entries start at the bottom, as in a chat, until they fill the view.
          <div className="mt-auto">
            <ChatMessageList density="compact">
              {entries.map((entry) => (
                <Entry key={entry.id} entry={entry} />
              ))}
              {live !== undefined && <LiveMessage text={live} />}
            </ChatMessageList>
          </div>
        ) : (
          <p
            role={alarming ? "alert" : "status"}
            className={cn("m-auto max-w-64 text-center text-sm break-words-keep", alarming ? "text-destructive" : "text-muted-foreground")}
          >
            {problem ?? (latest === null ? t.loading : t.empty)}
          </p>
        )}
      </div>
      {entries.length > 0 && problem !== null && (
        <p
          role={alarming ? "alert" : "status"}
          className={cn("shrink-0 border-t px-3 py-1.5 text-xs break-words-keep", alarming ? "text-destructive" : "text-muted-foreground")}
        >
          {problem}
        </p>
      )}
    </div>
  );
}
