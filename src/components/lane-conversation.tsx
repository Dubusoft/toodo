import { memo, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type QueryState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, CircleCheck, CircleDashed, CircleX, LoaderCircle, type LucideIcon } from "lucide-react";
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
import { toneText } from "@/lib/status-styles";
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

type ToolEntry = Extract<LaneConversationEntry, { kind: "tool" }>;

/**
 * What became of a tool call: its result came (`done`), or came as an error (`failed`); or it has none, and the session
 * still works on it (`running`) or has left it (`no-result`, as when the session was interrupted).
 */
type ToolStatus = "running" | "done" | "failed" | "no-result";

/**
 * The status of tool call `entry`. `awaited` says whether the session still works on a call without a result: it works,
 * and no message came after the call (calls after it may run beside it).
 */
function toolStatus(entry: ToolEntry, awaited: boolean): ToolStatus {
  if (entry.failed === true) return "failed";
  if (entry.output !== null) return "done";
  return awaited ? "running" : "no-result";
}

/**
 * The icon of each status and the colour it and the status's name take. Each icon has its own shape, so the statuses
 * differ without their colour too. A call that ended well stays quiet, as most do, so that a failed one stands out.
 */
const toolLooks: Record<ToolStatus, { readonly icon: LucideIcon; readonly tone: string }> = {
  running: { icon: LoaderCircle, tone: toneText.info },
  done: { icon: CircleCheck, tone: toneText.neutral },
  failed: { icon: CircleX, tone: "text-destructive" },
  "no-result": { icon: CircleDashed, tone: toneText.neutral },
};

// A tool call's card on the message column, and the row that heads it; lines inside it take the colour of its edge.
const toolCard = "min-w-0 rounded-md border bg-card";
const toolHeader = "flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs";

/**
 * One tool call of the lane's agent as a card: a header with its status's icon, the tool's name, and the status's name,
 * and the call's output folded under the header in monospace, marked when it was cut. A call without output, or with
 * empty output, is the header alone. It is memoized like `Entry`, and the conversation decides its status.
 */
const ToolCall = memo(function ToolCall({
  name,
  output,
  truncated,
  status,
}: {
  name: string;
  output: string | null;
  truncated: boolean;
  status: ToolStatus;
}) {
  const t = useMessages().details.lane.conversation;
  const { icon: Icon, tone } = toolLooks[status];
  const statusName = {
    running: t.toolRunning,
    done: t.toolDone,
    failed: t.toolFailed,
    "no-result": t.toolNoResult,
  }[status];
  const foldable = output !== null && output !== "";
  // A flex row draws no space between its parts; the spaces keep the words apart where the header is read as one text,
  // as a screen reader reads it: the tool's name, then its status.
  const header = (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, status === "running" && "motion-safe:animate-spin")} />
      <span className="sr-only">{t.tool} </span>
      <span title={name} className="min-w-0 truncate font-mono">
        {name}
      </span>
      {foldable && (
        <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
      )}
      {output === "" && (
        <>
          {" "}
          <span className="shrink-0 text-muted-foreground">{t.emptyOutput}</span>
        </>
      )}
      {" "}
      <span className={cn("ms-auto shrink-0", tone)}>{statusName}</span>
    </>
  );
  const edge = status === "failed" && "border-destructive/40";
  // Ghost bubbles the message column wide line the agent's text and its tool calls up with the column's text.
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        {foldable ? (
          <details className={cn("group", toolCard, edge)}>
            <summary
              className={cn(
                toolHeader,
                "cursor-pointer list-none rounded-md group-open:rounded-b-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
              )}
            >
              {header}
            </summary>
            <pre
              className={cn(
                "max-h-72 overflow-auto border-t bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere last:rounded-b-md",
                edge,
              )}
            >
              {output}
            </pre>
            {truncated && (
              <p className={cn("border-t px-2 py-1 text-xs text-muted-foreground", edge)}>{t.outputTruncated}</p>
            )}
          </details>
        ) : (
          <p className={cn(toolCard, toolHeader, edge)}>{header}</p>
        )}
      </ChatMessageBubble>
    </ChatMessage>
  );
});

/**
 * One message of the conversation: one the lane received, or its agent's text. It is memoized, so a read that left the
 * message as it was neither renders it nor parses its Markdown again.
 */
const Entry = memo(function Entry({ entry }: { entry: Exclude<LaneConversationEntry, ToolEntry> }) {
  const t = useMessages().details.lane.conversation;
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
 * Markdown on the left, and each tool call its agent made as a card saying whether it runs, is done, failed, or got no
 * result, whose output unfolds under it. A call runs while its result has not come, the session works, and no message
 * came after it. Only a runner that watches the session live says that a call failed: read otherwise, it shows as done.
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
  // The session works as the runner last read it, or, when the runner did not say, as the lane does.
  const works = latest === null || latest.state === null ? working : latest.state === "running";
  const lastMessage = entries.reduce((last, entry, index) => (entry.kind === "tool" ? last : index), -1);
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
              {entries.map((entry, index) =>
                entry.kind === "tool" ? (
                  <ToolCall
                    key={entry.id}
                    name={entry.name}
                    output={entry.output}
                    truncated={entry.truncated === true}
                    status={toolStatus(entry, works && index > lastMessage)}
                  />
                ) : (
                  <Entry key={entry.id} entry={entry} />
                ),
              )}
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
