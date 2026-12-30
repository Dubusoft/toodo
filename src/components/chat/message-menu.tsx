import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type TouchEvent } from "react";
import { Copy, Reply, Trash2 } from "lucide-react";
import { MoreMenu, type Action } from "@/components/more-menu";
import type { ChatMessage } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";

/** How long a finger rests on a message before its menu opens. */
const LONG_PRESS_MS = 500;
/** How far, in CSS pixels, the finger may move before the press counts as a scroll instead. */
const LONG_PRESS_SLOP_PX = 10;

type Press = { pointerId: number; x: number; y: number; timer: ReturnType<typeof setTimeout> };

/**
 * Whether an event comes from a modal open over the chat, such as the photo viewer or a form's dialog. A key press
 * there is the modal's: its Escape closes that modal alone, which Astryx handles on the document after the chat's
 * handlers. A press there is not one on the message, even when the message holds the modal.
 */
export function inModal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("dialog[open]") !== null;
}

/** Whether a press is on a link in the message, which keeps the browser's own menu to open or copy it. */
function onLink(target: EventTarget): boolean {
  return target instanceof Element && target.closest("a[href]") !== null;
}

/**
 * The open state of a message's menu, and the handlers that open it from the message itself: a right-click, or
 * on a touch screen a finger held still on it. The press ends when the finger lifts, moves away, or the browser
 * takes it for a scroll. The context menu the browser would open instead, such as Android's for the same
 * long-press, is prevented, but on a link of the message. A press in a modal the message holds, such as a form's
 * dialog, is the modal's own.
 */
export function useMessageMenu() {
  const [open, setOpen] = useState(false);
  const press = useRef<Press | null>(null);
  /** Whether the finger still down opened the menu, so lifting it must not click and close the menu again. */
  const opened = useRef(false);
  const cancel = () => {
    if (press.current === null) return;
    clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancel, []);
  const handlers = {
    onPointerDown(event: PointerEvent) {
      if (event.pointerType !== "touch" || !event.isPrimary || onLink(event.target) || inModal(event.target)) return;
      cancel();
      press.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timer: setTimeout(() => {
          press.current = null;
          opened.current = true;
          setOpen(true);
        }, LONG_PRESS_MS),
      };
    },
    onPointerMove(event: PointerEvent) {
      const start = press.current;
      if (start === null || start.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onTouchEnd(event: TouchEvent) {
      if (!opened.current) return;
      opened.current = false;
      event.preventDefault();
    },
    onContextMenu(event: MouseEvent) {
      if (onLink(event.target) || inModal(event.target)) return;
      event.preventDefault();
      cancel();
      setOpen(true);
    },
  };
  return { open, setOpen, handlers };
}

function copyLogged(text: string) {
  void navigator.clipboard.writeText(text).catch((error: unknown) => console.error("toodo: copy failed", error));
}

/**
 * The menu of a message: a "More" button, shown while the pointer is on the message or the focus in it, with Copy
 * (when the message has `text`), given `onReply` where a message can be sent, Reply, and, given `onDelete` for the
 * person's own message, Delete, which asks through it first; nothing for a message with none of them. A touch screen
 * opens it by a long-press instead, so there the button stays transparent and lets taps through, while it keeps its box
 * for the menu to hang off and stays in the accessibility tree for a screen reader to activate.
 */
export function MessageMenu({
  message,
  text,
  menu,
  onReply,
  onDelete,
}: {
  message: ChatMessage;
  /** The text Copy copies, or null for a message without any. */
  text: string | null;
  menu: { open: boolean; setOpen: (open: boolean) => void };
  onReply?: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
}) {
  const m = useMessages();
  const actions: Action[] = [
    ...(text === null
      ? []
      : [{ key: "copy", label: m.chat.copyMessage, ariaLabel: m.chat.copyMessage, icon: <Copy />, onSelect: () => copyLogged(text) }]),
    ...(onReply === undefined
      ? []
      : [{ key: "reply", label: m.chat.replyToMessage, ariaLabel: m.chat.replyToMessage, icon: <Reply />, onSelect: () => onReply(message) }]),
    ...(onDelete === undefined
      ? []
      : [
          {
            key: "delete",
            label: m.chat.deleteMessage,
            ariaLabel: m.chat.deleteMessage,
            icon: <Trash2 />,
            destructive: true,
            changesData: true,
            onSelect: () => onDelete(message),
          },
        ]),
  ];
  if (actions.length === 0) return null;
  // It keeps the compact size on a phone too: touch opens the menu with a long-press and taps pass through this
  // button, so a 44px button would only make every message's metadata line taller.
  return (
    <MoreMenu
      label={m.chat.messageActions}
      actions={actions}
      variant="ghost"
      open={menu.open}
      onOpenChange={menu.setOpen}
      className="opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100 aria-expanded:opacity-100 max-md:min-h-0 max-md:min-w-0 [@media(hover:none)]:pointer-events-none"
    />
  );
}
