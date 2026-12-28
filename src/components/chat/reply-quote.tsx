import type { ChatAgent, ChatMessageId, ChatReplyTo } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** The agent's Markdown as the quote's two lines read it: headings, bold, code, and links as their words alone. */
function withoutMarks(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(?:#{1,6}|>) +/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|~~|`+/g, "");
}

/**
 * The message a reply answers, as the composer shows it above the input and the reply above its own text: who wrote it
 * and the start of what it says, or that it was deleted. With `onShow`, a press on it shows that message.
 */
export function ReplyQuote({
  replyTo,
  agent,
  onShow,
  className,
}: {
  replyTo: ChatReplyTo;
  agent: ChatAgent;
  onShow?: (id: ChatMessageId) => void;
  className?: string;
}) {
  const m = useMessages();
  const look = cn("flex min-w-0 max-w-full flex-col border-l-2 border-current/40 pl-2 text-left text-xs", className);
  const { messageId, original } = replyTo;
  if (original === null) return <span className={cn(look, "opacity-80")}>{m.chat.replyOriginalDeleted}</span>;
  const author = { user: m.chat.replyToYourself, agent: agent.name, system: "Toodo" }[original.author];
  const quote = (
    <>
      <span className="truncate font-medium">{author}</span>
      <span className="line-clamp-2 break-words-keep opacity-80">
        {original.author === "agent" ? withoutMarks(original.body) : original.body}
      </span>
    </>
  );
  if (onShow === undefined) return <span className={look}>{quote}</span>;
  return (
    <button
      type="button"
      title={m.chat.showReplyOriginal}
      className={cn(look, "cursor-pointer rounded-r-sm hover:border-current focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11")}
      onClick={() => onShow(messageId)}
    >
      {quote}
    </button>
  );
}
