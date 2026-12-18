import { useDeferredValue, useState } from "react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import type { Selection } from "@/components/chat/storage";
import type { ChatMessageId, ChatSearchHit, ChatThreadId } from "@/lib/bindings";
import { useSearchChat } from "@/lib/queries";
import { useI18n } from "@/lib/i18n";
import { plainMarkdown } from "@/lib/markdown-text";
import { formatFull } from "@/lib/timeline";

/** Where a hit is: its channel and thread. */
function hitSelection(hit: ChatSearchHit): Selection {
  return { channel: hit.message.channelId, thread: hit.message.threadId };
}

/**
 * Finds earlier messages of every channel and thread; picking one shows it where it is, so `onOpen` gets its
 * channel and thread and its id. `threadLabel` names a hit's thread from its id and stored title.
 */
export function ChatSearch({
  onOpen,
  threadLabel = (_, title) => title,
}: {
  onOpen: (selection: Selection, message: ChatMessageId) => void;
  threadLabel?: (id: ChatThreadId, title: string) => string;
}) {
  const { locale, m } = useI18n();
  const [query, setQuery] = useState("");
  const searched = useDeferredValue(query);
  const results = useSearchChat(searched, null);
  const hits = results.data ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b p-2">
        <TextInput label={m.chat.searchMessages} isLabelHidden size="sm" value={query} onChange={setQuery} hasAutoFocus placeholder={m.chat.searchMessages} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {results.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {m.chat.searchFailed(results.error.message)}
          </p>
        ) : searched.trim() === "" ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.searchHint}</p>
        ) : results.isPending ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.searching}</p>
        ) : hits.length === 0 ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.noSearchResults}</p>
        ) : (
          <ul aria-label={m.chat.searchResults} className="flex flex-col gap-1">
            {hits.map((hit) => (
              <li key={hit.message.id}>
                <button
                  type="button"
                  className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={() => onOpen(hitSelection(hit), hit.message.id)}
                >
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    <span className="min-w-0 truncate">
                      {`#${hit.channelName}`}
                      {hit.threadTitle !== null &&
                        hit.message.threadId !== null &&
                        ` / ${threadLabel(hit.message.threadId, hit.threadTitle)}`}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{formatFull(hit.message.at, locale)}</span>
                  </span>
                  <span className="line-clamp-2 break-words-keep text-sm">{breakAtHyphens(plainMarkdown(hit.message.body))}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
