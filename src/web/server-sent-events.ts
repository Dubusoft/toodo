/** Reads the text of server-sent events, for the pages (`event.ts`) and the worker all tabs share (`stream-hub.ts`). */

export type ServerSentEvent = { event: string; data: string; id?: string };

/** The server sends a keep-alive every 15 s; a stream quiet for three of them has stalled. */
export const IDLE_TIMEOUT_MS = 45_000;

/**
 * Splits server-sent events off the front of `buffer`: complete events and the incomplete
 * rest. Comments (keep-alives) and events without a name are dropped; `id` is set only
 * on events that carry one.
 */
export function parseServerSentEvents(buffer: string): { events: ServerSentEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: ServerSentEvent[] = [];
  for (const block of blocks) {
    let event = "";
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      } else if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      }
    }
    if (event) {
      events.push(id === undefined ? { event, data: data.join("\n") } : { event, data: data.join("\n"), id });
    }
  }
  return { events, rest };
}
