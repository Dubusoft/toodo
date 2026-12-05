import { useEffect, type RefObject } from "react";
import { AtSign } from "lucide-react";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import type { ChatComposerTrigger } from "@astryxdesign/core/Chat";
import { Button } from "@/components/button";
import { firstChannel } from "@/components/chat/storage";
import { StatusBadge } from "@/components/task-common";
import type { ChatAttachment, ChatChannelId, Task, TaskId } from "@/lib/bindings";
import { listTasks, useChatChannels } from "@/lib/queries";
import { useMessages } from "@/lib/i18n";
import type { Messages as LocaleMessages } from "@/locales/en";

/** How a task is named in the chat: its number and title. */
export function taskName(task: Pick<Task, "id" | "title">): string {
  return `#${task.id} ${task.title}`;
}

/** Whether typing goes through a touch keyboard, where Enter starts a new line and only the send button sends. */
export function hasTouchKeyboard(): boolean {
  return window.matchMedia?.("(pointer: coarse)").matches ?? false;
}

/** How many tasks the composer's `#` menu lists at most. */
const suggestedTaskCount = 10;

/**
 * The tasks the composer's `#` menu suggests for `query`, the text after the `#`, newest first:
 * for digits, those whose number starts with them, that number itself first; otherwise those
 * whose title holds the text, so a bare `#` lists the latest tasks.
 */
export function suggestedTasks(tasks: readonly Task[], query: string): Task[] {
  const newestFirst = [...tasks].sort((a, b) => b.id - a.id);
  if (/^\d+$/.test(query)) {
    const matching = newestFirst.filter((task) => String(task.id).startsWith(query));
    const exact = matching.filter((task) => String(task.id) === query);
    return [...exact, ...matching.filter((task) => String(task.id) !== query)].slice(0, suggestedTaskCount);
  }
  const text = query.toLocaleLowerCase();
  return newestFirst.filter((task) => task.title.toLocaleLowerCase().includes(text)).slice(0, suggestedTaskCount);
}

/**
 * The composer's `#` menu, which completes a task's number from the tasks `loaded` returns, or
 * from the server for a whole number that is not loaded, such as a task finished long ago.
 */
export function taskTrigger(loaded: () => readonly Task[], words: LocaleMessages["chat"]): ChatComposerTrigger {
  // The tasks the menu lists, by item ID, with the tasks their status is judged against.
  const listed = new Map<string, { task: Task; byId: ReadonlyMap<TaskId, Task> }>();
  const items = (query: string, tasks: readonly Task[]) => {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    listed.clear();
    return suggestedTasks(tasks, query).map((task) => {
      listed.set(String(task.id), { task, byId });
      return { id: String(task.id), label: taskName(task) };
    });
  };
  return {
    character: "#",
    menuLabel: words.taskMenu,
    emptySearchText: words.noMatchingTasks,
    searchSource: {
      bootstrap: () => items("", loaded()),
      search: async (query) => {
        const known = loaded();
        if (!/^[1-9]\d*$/.test(query) || known.some((task) => String(task.id) === query)) return items(query, known);
        // While the server is unreachable the menu still suggests from the loaded tasks.
        const found = await listTasks({ ids: [Number(query)] }).catch(() => []);
        return items(query, [...known, ...found]);
      },
    },
    renderItem: (item) => {
      const entry = listed.get(item.id);
      if (entry === undefined) return item.label;
      return (
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 tabular-nums text-muted-foreground">#{entry.task.id}</span>
          <span className="min-w-0 flex-1 truncate">{entry.task.title}</span>
          <StatusBadge task={entry.task} byId={entry.byId} />
        </span>
      );
    },
    onSelect: (item) => `#${item.id} `,
  };
}

/**
 * Opens the composer's `#` menu just above `composer`, the whole input box, at its width, wherever
 * the `#` is typed. Astryx anchors the menu to a span it adds to the page at the caret; this moves
 * that span into the box to cover it, and `index.css` sizes the menu to it.
 */
export function useTriggerMenuAboveComposer(composer: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const observer = new MutationObserver((records) => {
      const box = composer.current;
      // Only the conversation being typed in, when a channel and a thread show at once.
      if (box === null || !box.contains(document.activeElement)) return;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.hasAttribute("data-astryx-trigger-anchor")) continue;
          // The box's border box, which its 1px border puts 1px outside its padding box.
          Object.assign(node.style, { left: "", top: "", width: "", height: "", position: "absolute", inset: "-1px" });
          box.append(node);
        }
      }
    });
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, [composer]);
}

/** A file picked for the next message: uploading, uploaded, or failed, with the digest of its bytes. */
export type Upload = { key: string; file: File; digest: string; preview: string | null; attachment: ChatAttachment | null; error: string | null };

/**
 * The digest of a file's bytes, which tells the same image pasted again from a different one: their SHA-256, or
 * on a page that is not a secure context (a server reached over plain HTTP), which has no `crypto.subtle`, their
 * size with their 32-bit FNV-1a hash.
 */
export async function fileDigest(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (crypto.subtle === undefined) {
    let fnv = 0x811c9dc5;
    for (const byte of bytes) fnv = Math.imul(fnv ^ byte, 0x01000193);
    return `${bytes.length}:${(fnv >>> 0).toString(16)}`;
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A pasted file under a name that tells it apart: browsers name a copied screenshot `image.png` (or leave
 * it blank), so every paste would look the same in the message; those take the time they were pasted.
 */
export function namedPaste(file: File, at: Date): File {
  if (file.name !== "" && !/^image\.\w+$/i.test(file.name)) return file;
  const extension = file.type.startsWith("image/") ? `.${file.type.slice("image/".length).replace("jpeg", "jpg")}` : "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return new File([file], `Pasted ${date} ${time}${extension}`, { type: file.type, lastModified: file.lastModified });
}

/**
 * The button that follows a finished task up in a channel: straight to the only channel, or, with
 * several, through a menu of them.
 */
export function MentionButton({ onMention }: { onMention: (channel: ChatChannelId) => void }) {
  const m = useMessages();
  const channels = useChatChannels().data ?? [];
  const button = { variant: "secondary", size: "sm", label: m.chat.mentionInChannel, icon: <AtSign /> } as const;
  if (channels.length < 2) return <Button {...button} onClick={() => onMention(channels[0]?.id ?? firstChannel)} />;
  return (
    <DropdownMenu
      presentation="adaptive"
      placement="above"
      alignment="center"
      items={channels.map((channel) => ({ id: String(channel.id), label: `#${channel.name}`, onClick: () => onMention(channel.id) }))}
      renderTrigger={(trigger) => <Button {...trigger} {...button} />}
    />
  );
}
