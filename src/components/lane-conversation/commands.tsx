import { type RefObject } from "react";
import { type ChatComposerTrigger } from "@astryxdesign/core/Chat";
import { type SearchableItem, TypeaheadItem } from "@astryxdesign/core/Typeahead";
import { errorMessage } from "@/lib/error-messages";
import { type LaneCommand } from "@/lib/lane-conversation";
import type { Messages } from "@/locales/en";
import { readLaneCommands } from "@/web/lane-conversation";
import { ApiFailure } from "@/web/session";

/** How long a list read stays current: a `/` typed after it has the lane asked again. */
const listFreshMs = 2_000;

/** What omo puts before the name of a skill's command. */
const skillPrefix = "skill:";

/**
 * The commands whose name holds `filter`, ignoring case: those whose name, or whose skill's name, starts with it come
 * first, each group in the lane's order. After a command and a space they are the arguments it offers instead
 * (`LaneCommand`) whose name or description holds what follows the space, in the lane's order.
 */
export function suggestedCommands(commands: readonly LaneCommand[], filter: string): LaneCommand[] {
  const text = filter.toLowerCase();
  const space = text.indexOf(" ");
  if (space !== -1) {
    const [command, argument] = [text.slice(0, space + 1), text.slice(space + 1)];
    return commands.filter(({ name, description = "" }) => {
      const choice = name.toLowerCase();
      return choice.startsWith(command) && (choice.includes(argument, space + 1) || description.toLowerCase().includes(argument));
    });
  }
  const matching = commands
    .filter(({ name }) => !name.includes(" "))
    .map((command) => ({ command, name: command.name.toLowerCase() }))
    .filter(({ name }) => name.includes(text));
  const starts = ({ name }: { name: string }) => name.startsWith(text) || name.startsWith(`${skillPrefix}${text}`);
  return [...matching.filter(starts), ...matching.filter((entry) => !starts(entry))].map(({ command }) => command);
}

/**
 * Whether the draft may still name a command, so that the `/` menu belongs to it: nothing yet, or `/` and one word,
 * with the start of one argument after it.
 */
export const mayNameCommand = (draft: string): boolean => /^(?:\/[^\s/]*(?:\s[^\s@]*)?)?$/.test(draft);

/** The lane's commands as the menu knows them: the list, or the text that says why there is none. */
type Listing = { readonly commands: readonly LaneCommand[] } | { readonly failure: string };

/**
 * The composer's `/` menu of the commands lane `laneKey`'s agent takes. It shows only while the whole text in
 * `composer`, the input box, is `/` and the start of a name, so neither a `/` further on nor a path opens it. After a
 * command that offers arguments, such as `/model`, it lists those by themselves. The list
 * is read anew as a `/` is typed (`listFreshMs`), as the agent's commands change while it runs. One that could not be
 * read says why in the menu's place. A text that matches no command shows no menu (`hasMultiWordQuery` without an
 * `emptySearchText`, which is how Astryx hides an unmatched one), so Enter sends it.
 */
export function laneCommandTrigger(laneKey: string, m: Messages, composer: RefObject<HTMLElement | null>): ChatComposerTrigger {
  const t = m.details.lane.conversation;
  let listing: Listing | Promise<Listing> | undefined;
  let readAt = -Infinity;
  let naming = false;
  const read = (): Promise<Listing> => {
    const reading: Promise<Listing> = readLaneCommands(laneKey)
      .then(
        (reply): Listing => {
          if (reply.ok) return { commands: reply.commands };
          if (reply.code === "unsupported") return { failure: t.commandsRunnerOutdated };
          return { failure: reply.code === "no-bridge" ? t.commandsNoBridge : t.commandsFailed(reply.error) };
        },
        (error: unknown): Listing => {
          // A core that answers with a bare 404 predates the route.
          if (error instanceof ApiFailure && error.status === 404) return { failure: t.commandsServerOutdated };
          return { failure: t.commandsFailed(errorMessage(error instanceof Error ? error : new Error(String(error)), m)) };
        },
      )
      .then((settled) => {
        if (listing === reading) listing = settled;
        return settled;
      });
    listing = reading;
    readAt = Date.now();
    return reading;
  };
  const search = (query: string): SearchableItem[] | Promise<SearchableItem[]> => {
    // The space after a command counts, and a browser may write it as a no-break one.
    const typed = (composer.current?.querySelector("[contenteditable]")?.textContent ?? "").trimStart().replaceAll("\u00a0", " ");
    naming = typed.trimEnd() === `/${query}`.trimEnd() && mayNameCommand(typed);
    if (!naming) return [];
    const items = (known: Listing): SearchableItem<string | undefined>[] =>
      "failure" in known
        ? []
        : suggestedCommands(known.commands, typed.slice(1)).map(({ name, description }) => ({
            id: name,
            label: name.includes(" ") ? name.slice(name.indexOf(" ") + 1) : `/${name}`,
            auxiliaryData: description,
          }));
    const known = listing === undefined || (query === "" && Date.now() - readAt > listFreshMs) ? read() : listing;
    return known instanceof Promise ? known.then(items) : items(known);
  };
  return {
    character: "/",
    hasMultiWordQuery: true,
    menuLabel: t.commandsMenu,
    loadingText: t.commandsLoading,
    // Astryx reads it each time it draws the menu.
    get emptySearchText() {
      return naming && listing !== undefined && "failure" in listing ? listing.failure : undefined;
    },
    searchSource: { bootstrap: () => search(""), search },
    renderItem: (item) => (
      <TypeaheadItem
        className="min-w-0 flex-1"
        item={item}
        description={typeof item.auxiliaryData === "string" ? item.auxiliaryData : undefined}
      />
    ),
    onSelect: (item) => `/${item.id} `,
  };
}
