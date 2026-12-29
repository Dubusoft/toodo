import { memo, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleCheck, CircleDashed, CircleX, LoaderCircle, type LucideIcon } from "lucide-react";
import { ChatMessage, ChatMessageBubble } from "@astryxdesign/core/Chat";
import { Button } from "@/components/button";
import { errorMessage } from "@/lib/error-messages";
import { type LaneConversationEntry } from "@/lib/lane-conversation";
import { useI18n } from "@/lib/i18n";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { readLaneToolOutput } from "@/web/lane-conversation";

/** How near its end, in pixels, the conversation counts as scrolled to its end, as the chat counts it. */
export const NEAR_END_PX = 40;

type ToolEntry = Extract<LaneConversationEntry, { kind: "tool" }>;

/**
 * What became of a tool call: its result came (`done`), or came as an error (`failed`); or it has none, and the session
 * still works on it (`running`) or has left it (`no-result`, as when the session was interrupted).
 */
type ToolStatus = "running" | "done" | "failed" | "no-result";

/**
 * The status of tool call `entry`. `awaited` says whether the session still works on a call without a result: it works,
 * and its agent wrote no message after the call (calls after it may run beside it, and a user's message ends none).
 */
export function toolStatus(entry: ToolEntry, awaited: boolean): ToolStatus {
  if (entry.failed === true) return "failed";
  if (entry.output !== null || entry.result !== undefined) return "done";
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

// The row of a tool call on the message column, which heads the call's output. As in the terminal, a call is one
// compact line of muted small text with no box or rule of its own, so that the agent's words read as the conversation
// and its calls as the quiet work between them. The row reaches past the column's edges by its own padding, so that
// its icon lines up with the start of the agent's text while a tint on the row runs wider.
export const toolHeader = "-mx-2 flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground";

/**
 * One tool call of the lane's agent as one compact row, as the terminal lists the calls: its status's icon, the
 * tool's name, the call's one line (`title`) when the runner sent one, and the status's name, with the call's output
 * folded under the row in monospace, marked when it was cut. As in the terminal, a title is the row's main text, cut
 * to one line, and the name a monospace label before it; the two share the room the row leaves them, so that a long
 * name leaves a long title at least half of it, on a phone too. Without a title, the name is the main text. A call
 * that is done says so only to a screen reader, as most are; the others say how they ended at the row's end, and a
 * failed one's row and output take the destructive tint, so that it shows at a glance. Until its result comes, a call
 * shows what it wrote so far (`progress`) in place of its output. A call without output, or with empty output, is the
 * row alone, as is a running one that wrote nothing yet. A running call shows open, and folds by itself once the call
 * ends; a call the owner opened or closed stays as they left it. While the call runs, its output shows in a box of
 * fixed height, the same on a phone, with a scroll of its own that keeps the newest line in view as it comes; scrolled
 * up by the owner, the box stays where they put it until they scroll back to its end. Once the call ended, an opened
 * call's output runs at its full length, wrapped, in the conversation's own scroll; the runner caps a long one and
 * marks it cut. A finished call's entry says only that there is an output (`result`): it is read once the call is
 * opened, of this call (`id`, `line`, and `session` when it is of an earlier session) of lane `laneKey` alone, and kept
 * from then on. Until it comes, a call that was
 * open as it ended keeps showing what it wrote so far, and one opened later says that it loads; a read that failed says
 * why, with Retry. An older runner's entry holds the output itself (`output`). It is memoized like `Entry`, and the
 * conversation decides its status.
 */
export const ToolCall = memo(function ToolCall({
  laneKey,
  id,
  session,
  line,
  result,
  name,
  title,
  output,
  progress,
  truncated,
  status,
}: {
  laneKey: string;
  id: string;
  session: string | undefined;
  line: number | undefined;
  result: ToolEntry["result"];
  name: string;
  title: string | undefined;
  output: string | null;
  progress: string | undefined;
  truncated: boolean;
  status: ToolStatus;
}) {
  const { m } = useI18n();
  const t = m.details.lane.conversation;
  // The owner's choice once they opened (`true`) or closed the call; until then it is open while the call runs.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const running = status === "running";
  const open = userOpen ?? running;
  const { icon: Icon, tone } = toolLooks[status];
  const statusName = {
    running: t.toolRunning,
    done: t.toolDone,
    failed: t.toolFailed,
    "no-result": t.toolNoResult,
  }[status];
  const asked = output === null && result === "text";
  const read = useQuery({
    queryKey: ["lane-tool-output", laneKey, id],
    queryFn: ({ signal }) => readLaneToolOutput(laneKey, id, line, { session, signal }),
    enabled: asked && open,
    // What a finished call put out no longer changes.
    staleTime: Infinity,
    retry: false,
  });
  // What the call wrote while it ran, which its entry no longer says once it ended.
  const [written, setWritten] = useState(progress);
  if (progress !== undefined && progress !== written) setWritten(progress);
  const body = output ?? read.data?.output ?? (asked ? written : progress);
  const foldable = asked || (body !== undefined && body !== "");
  const cut = truncated || read.data?.truncated === true;
  // The box of a running call's output follows its newest line while the owner keeps it scrolled to its end.
  const box = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && running && following.current) element.scrollTop = element.scrollHeight;
  }, [body, running, open]);
  const label = (
    <span title={name} className="min-w-0 truncate font-mono">
      {name}
    </span>
  );
  // A flex row draws no space between its parts; the spaces keep the words apart where the header is read as one text,
  // as a screen reader reads it: the tool's name, its title, then its status.
  const header = (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, status === "running" && "motion-safe:animate-spin")} />
      <span className="sr-only">{t.tool} </span>
      {title ? (
        // Columns of `minmax(0, max-content)` share the room: each part gets all it needs while the other leaves it
        // enough, and else an equal share.
        <span className="grid min-w-0 grid-cols-[minmax(0,max-content)_minmax(0,max-content)] items-center gap-1.5">
          {label}{" "}
          <span title={title} className="min-w-0 truncate">
            {title}
          </span>
        </span>
      ) : (
        label
      )}
      {foldable && (
        <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
      )}
      {(output === "" || result === "empty") && (
        <>
          {" "}
          <span className="shrink-0 text-muted-foreground">{t.emptyOutput}</span>
        </>
      )}
      {" "}
      {/* A call that is done stays quiet, as most do: only a screen reader says so. */}
      <span className={status === "done" ? "sr-only" : cn("ms-auto shrink-0", tone)}>{statusName}</span>
    </>
  );
  // A failed call's row and output take the destructive tint, so that it stands out among the quiet calls.
  const failed = status === "failed";
  // Ghost bubbles the message column wide line the agent's text and its tool calls up with the column's text.
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        {foldable ? (
          <details
            open={open}
            // The browser opens a folded call itself to show a match of find in page: the owner opened it.
            onToggle={(event) => {
              if (event.currentTarget.open !== open) setUserOpen(event.currentTarget.open);
            }}
            className="group min-w-0"
          >
            <summary
              className={cn(
                toolHeader,
                "cursor-pointer list-none max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
                failed ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-muted",
              )}
              // A click opens or closes the call through `open` rather than by itself, so that the two never disagree.
              onClick={(event) => {
                event.preventDefault();
                // Opened again, a running call's box shows its newest line, wherever it was left.
                if (!open) following.current = true;
                setUserOpen(!open);
              }}
            >
              {header}
            </summary>
            {body !== undefined && body !== "" && (
              <pre
                ref={box}
                onScroll={(event) => {
                  const element = event.currentTarget;
                  following.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
                }}
                className={cn(
                  // The box starts under the tool's name, past the icon.
                  "ms-5 mt-0.5 rounded-md px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere",
                  failed ? "bg-destructive/10" : "bg-muted",
                  // A running call's output scrolls in its own box rather than growing the conversation.
                  running && "max-h-48 overflow-y-auto",
                )}
              >
                {body}
              </pre>
            )}
            {asked && open && read.data === undefined && !read.isError && (
              <p role="status" className="ms-5 px-2 py-1 text-xs text-muted-foreground">
                {t.loadingOutput}
              </p>
            )}
            {asked && read.isError && (
              <div role="alert" className="ms-5 flex flex-wrap items-center gap-2 px-2 py-1">
                <p className="text-xs break-words-keep text-destructive">{t.outputFailed(errorMessage(read.error, m))}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11"
                  label={m.common.retry}
                  isLoading={read.isFetching}
                  onClick={() => void read.refetch()}
                />
              </div>
            )}
            {cut && <p className="ms-5 px-2 py-1 text-xs text-muted-foreground">{t.outputTruncated}</p>}
          </details>
        ) : (
          <p className={cn(toolHeader, failed && "bg-destructive/10")}>{header}</p>
        )}
      </ChatMessageBubble>
    </ChatMessage>
  );
});
