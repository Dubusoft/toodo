import type { ChatChannelId, ChatPlace, ChatThreadId } from "@/lib/bindings";

/** The channel and thread the chat shows, kept across starts. */
export type Selection = { channel: ChatChannelId; thread: ChatThreadId | null };

const selectionKey = "toodo-chat-place";

/** The channel every chat has. */
export const firstChannel: ChatChannelId = 1;

/**
 * The chat list's sections that their heading opens and folds: the key that keeps in this browser
 * whether each is open, and whether it is open by default. Only a state other than the default is kept.
 */
const sections = {
  channels: { key: "toodo-chat-channels-shown", shown: true },
  inProgress: { key: "toodo-chat-in-progress-shown", shown: true },
  completed: { key: "toodo-chat-completed-shown", shown: false },
} as const;

export type Section = keyof typeof sections;

/** Whether a section of the chat list was kept open or folded in this browser, else its default. */
export function storedSectionShown(section: Section): boolean {
  const { key, shown: byDefault } = sections[section];
  const stored = localStorage.getItem(key);
  return stored === null ? byDefault : stored === "true";
}

/** Keeps whether a section of the chat list is open; only a state other than the default is kept. */
export function storeSectionShown(section: Section, shown: boolean): void {
  const { key, shown: byDefault } = sections[section];
  if (shown === byDefault) localStorage.removeItem(key);
  else localStorage.setItem(key, String(shown));
}

export function storedSelection(): Selection {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(selectionKey) ?? "null");
    if (typeof stored === "object" && stored !== null && "channel" in stored && typeof stored.channel === "number") {
      const thread = "thread" in stored && typeof stored.thread === "number" ? stored.thread : null;
      return { channel: stored.channel, thread };
    }
  } catch {
    // An unreadable value starts over at the first channel.
  }
  return { channel: firstChannel, thread: null };
}

/** Keeps the channel and thread the chat shows. */
export function storeSelection(next: Selection): void {
  localStorage.setItem(selectionKey, JSON.stringify(next));
}

/** The key that keeps in this browser what was typed in a place's composer and not yet sent. */
function draftKey(place: ChatPlace): string {
  return `toodo-chat-draft:${JSON.stringify(place)}`;
}

/** What was typed in a place's composer and not sent, or an empty string. */
export function storedDraft(place: ChatPlace): string {
  return localStorage.getItem(draftKey(place)) ?? "";
}

/** Keeps what was typed in a place's composer; an empty draft is not kept. */
export function storeDraft(place: ChatPlace, draft: string): void {
  if (draft.trim() === "") localStorage.removeItem(draftKey(place));
  else localStorage.setItem(draftKey(place), draft);
}
