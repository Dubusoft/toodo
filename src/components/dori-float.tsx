/**
 * The page of the desktop shell's floating Dori window (`dori-float`): the chat's floating button, on the screen
 * itself above other apps, and the chat it opens. The window is the button's size until the chat opens, then the
 * size of a phone's chat, which fills it (see `src/platform/types.ts`, `DoriFloat`).
 */
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { Chat, type ChatOpening } from "@/components/chat-panel";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { useLocaleFromSettings } from "@/lib/i18n";
import { useChatChannels, useServerEvents } from "@/lib/queries";
import { platform, type DoriFloat as DoriFloatShell, type DoriFloatLayout } from "@/platform";
import { isSignedIn, subscribeToken } from "@/web/session";

/** How far, in CSS pixels, a press on the button moves before it drags the window instead of clicking. */
const DRAG_THRESHOLD = 4;

/**
 * Whether the floating Dori window is turned on, following changes from Settings or the tray; null until the shell
 * answers, and always null outside the desktop shell.
 */
export function useDoriFloatEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    const doriFloat = platform.doriFloat;
    if (doriFloat === null) return;
    let live = true;
    doriFloat.enabled().then(
      (answer) => {
        if (live) setEnabled(answer);
      },
      (error: unknown) => console.error("Toodo: could not read whether Dori floats on the screen", error),
    );
    const stop = doriFloat.onEnabledChange(setEnabled);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return enabled;
}

/** The window's layout: hidden until there is a chat to show, then the button alone or with the chat open. */
export function floatLayout(ready: boolean, expanded: boolean): DoriFloatLayout {
  if (!ready) return "hidden";
  return expanded ? "expanded" : "collapsed";
}

export function DoriFloat() {
  const doriFloat = platform.doriFloat;
  const signedIn = useSyncExternalStore(subscribeToken, isSignedIn);
  // Signed out the window stays hidden: signing in is the main window's.
  return doriFloat !== null && signedIn ? <SignedInFloat doriFloat={doriFloat} /> : <Hidden />;
}

function Hidden() {
  useEffect(() => void platform.doriFloat?.setLayout("hidden").catch(logLayoutError), []);
  return null;
}

function logLayoutError(error: unknown) {
  console.error("Toodo: could not lay out the floating Dori window", error);
}

function SignedInFloat({ doriFloat }: { doriFloat: DoriFloatShell }) {
  useServerEvents();
  useLocaleFromSettings();
  const doriConnected = useDoriConnected();
  const channels = useChatChannels();
  const ready = doriConnected === true && channels.data !== undefined;
  const [open, setOpen] = useState(false);
  // The window stays expanded from before the chat opens until its panel is gone.
  const [expanded, setExpanded] = useState(false);
  const [target, setTarget] = useState<ChatOpening | null>(null);

  const sent = useRef<DoriFloatLayout | null>(null);
  const layOut = (layout: DoriFloatLayout) => {
    if (sent.current === layout) return Promise.resolve();
    sent.current = layout;
    return doriFloat.setLayout(layout).catch(logLayoutError);
  };
  const layout = floatLayout(ready, expanded);
  useEffect(() => void layOut(layout), [layout]);

  // The window grows before the chat opens, so the panel opens with room to show.
  const openChat = (at: ChatOpening | null) => {
    if (at !== null) setTarget(at);
    void layOut("expanded").then(() => {
      setExpanded(true);
      setOpen(true);
    });
  };
  const readyNow = useRef(ready);
  readyNow.current = ready;
  useEffect(
    () =>
      doriFloat.onOpenChat((at) => {
        if (readyNow.current) openChat(at as ChatOpening | null);
      }),
    [],
  );

  // A press on the button that moves drags the window; one that does not is a click.
  const press = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const onPointerDown = (event: ReactPointerEvent) => {
    dragged.current = false;
    press.current = !open && event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    const start = press.current;
    if (start === null || Math.hypot(event.clientX - start.x, event.clientY - start.y) <= DRAG_THRESHOLD) return;
    press.current = null;
    dragged.current = true;
    doriFloat.startDragging().catch((error: unknown) => console.error("Toodo: could not drag the floating Dori window", error));
  };

  if (!ready) return null;
  return (
    <div
      className="contents"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => (press.current = null)}
      onClickCapture={(event) => {
        if (!dragged.current) return;
        dragged.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <ErrorBoundary label="the chat">
        <Chat
          open={open}
          onOpenChange={(next) => (next ? openChat(null) : setOpen(false))}
          target={target}
          onTargetShown={() => setTarget(null)}
          onPanelClosed={() => setExpanded(false)}
          onShowTask={(id) => void doriFloat.openTask(id).catch((error: unknown) => console.error("Toodo: could not show the task", error))}
        />
      </ErrorBoundary>
    </div>
  );
}
