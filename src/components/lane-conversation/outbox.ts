import { type LaneCommandRun, type LaneContinueRefusal } from "@/lib/lane-conversation";

/**
 * The texts the owner sent a lane from its conversation that the lane is not known to have taken, kept per lane in
 * localStorage so that a reload loses none, as the chat keeps its messages (`src/lib/chat-outbox.ts`). Each keeps the
 * client id it was first sent under, and the supervisor types a text once per client id, so sending it again adds no
 * copy. One that still runs as a command is kept too, to hear how it ended. Unlike the chat's, a text goes again only
 * when the owner retries it: the lane may have moved on since.
 */

/**
 * Why a sent text did not go: the lane shows a question prompt (`asking`), or showed one before the page was loaded and
 * may show it no more (`asked`), the owner holds its terminal, the closed lane cannot be continued (`why`), or what
 * failed.
 */
export type Refusal =
  | { readonly code: "asking" | "asked" | "takeover" }
  | { readonly code: "not-continued"; readonly why: LaneContinueRefusal; readonly reason: string }
  | { readonly code: "failed"; readonly reason: string };

/** A text the owner sent the lane, under the client id every retry of it repeats. */
export type SentText = {
  readonly clientId: string;
  readonly text: string;
  /** The ids of the entries that showed as it was sent: the lane's copy of it is none of them, wherever it shows. */
  readonly seen: ReadonlySet<string>;
  /**
   * How far it got: on its way to the lane (`sending`), kept for the lane that starts to continue a closed one
   * (`starting`), taken by the lane (`delivered`, or `unconfirmed` when it is not known whether the lane took it), or
   * refused or failed, with why (`Refusal`).
   */
  readonly delivery: "sending" | "starting" | "delivered" | "unconfirmed" | Refusal;
  /** The lane that continues this closed one, which the text went to. */
  readonly laneKey?: string;
  /** What became of a `delivered` text that ran as one of the lane's commands, of which the lane shows no copy. */
  readonly command?: LaneCommandRun;
};

/** A change to a lane's sent texts, made alike to those shown and to those kept. */
export type SentTextsChange = <Text extends SentText>(texts: readonly Text[]) => readonly Text[];

/** A sent text as localStorage holds it. */
type StoredText = Omit<SentText, "seen"> & { readonly seen: readonly string[] };

const storageKey = (laneKey: string) => `toodo-lane-outbox:${laneKey}`;

function isDelivery(value: unknown): value is SentText["delivery"] {
  if (value === "sending" || value === "starting" || value === "unconfirmed") return true;
  if (typeof value !== "object" || value === null) return false;
  const { code, reason, why } = value as Record<string, unknown>;
  if (code === "not-continued") return typeof why === "string" && typeof reason === "string";
  return code === "failed" ? typeof reason === "string" : code === "asking" || code === "asked" || code === "takeover";
}

/** Whether what became of `text` is still to come, though the lane took it: it runs there as a command. */
export const isRunning = ({ command }: Pick<SentText, "command">): boolean => command?.outcome === "running";

function isStoredText(value: unknown): value is StoredText {
  if (typeof value !== "object" || value === null) return false;
  const stored = value as Record<string, unknown>;
  return (
    typeof stored.clientId === "string" &&
    typeof stored.text === "string" &&
    Array.isArray(stored.seen) &&
    stored.seen.every((id) => typeof id === "string") &&
    (isDelivery(stored.delivery) || (stored.delivery === "delivered" && isRunning(stored)))
  );
}

function read(laneKey: string): readonly SentText[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey(laneKey)) ?? "[]");
    return Array.isArray(stored)
      ? stored.filter(isStoredText).map((text) => ({ ...text, seen: new Set(text.seen) }))
      : [];
  } catch {
    // An unreadable outbox starts over empty.
    return [];
  }
}

function save(laneKey: string, texts: readonly SentText[]) {
  const unsent = texts
    .filter((text) => text.delivery !== "delivered" || isRunning(text))
    .map(({ seen, clientId, text, delivery, laneKey, command }): StoredText => ({
      clientId, text, seen: [...seen], delivery, ...(laneKey === undefined ? {} : { laneKey }), ...(command === undefined ? {} : { command }),
    }));
  try {
    if (unsent.length === 0) localStorage.removeItem(storageKey(laneKey));
    else localStorage.setItem(storageKey(laneKey), JSON.stringify(unsent));
  } catch (error) {
    // A full storage must not keep the text from the lane: it still goes and shows, but a reload would lose it.
    console.warn("Could not keep the texts sent to the lane for a reload", error);
  }
}

/** Keeps `text`, newly sent to lane `laneKey`, until the lane took it. */
export function keepSentText(laneKey: string, text: SentText): void {
  save(laneKey, [...read(laneKey), text]);
}

/** Makes `change` to the texts kept for lane `laneKey`; those delivered by it are kept no more. */
export function changeKeptTexts(laneKey: string, change: SentTextsChange): void {
  save(laneKey, change(read(laneKey)));
}

/**
 * The texts kept for lane `laneKey`, oldest first, as a page that just loaded shows them: what became of one that was
 * on its way is not known, and the prompt one was refused for may be answered since.
 */
export function restoredTexts(laneKey: string): readonly SentText[] {
  return read(laneKey).map((text) =>
    text.delivery === "sending"
      ? { ...text, delivery: "unconfirmed" }
      : typeof text.delivery === "object" && text.delivery.code === "asking"
        ? { ...text, delivery: { code: "asked" } }
        : text,
  );
}
