import { type RefObject } from "react";
import { FileIcon, Folder } from "lucide-react";
import { type ChatComposerTrigger } from "@astryxdesign/core/Chat";
import { type SearchableItem, TypeaheadItem } from "@astryxdesign/core/Typeahead";
import { errorMessage } from "@/lib/error-messages";
import { isLaneDirPath, type LaneDirEntry } from "@/lib/lane-conversation";
import type { Messages } from "@/locales/en";
import { readLaneDir } from "@/web/lane-conversation";
import { ApiFailure } from "@/web/session";

/** How many entries of a folder the composer's `@` menu lists at most. */
const suggestedEntryCount = 50;

/**
 * The entries of a folder that the composer's `@` menu suggests for `filter`, the text typed after the folder's path,
 * ignoring case: those whose name starts with it, then those whose name holds it further on, with folders before files
 * in each. A bare folder path lists the folder as its runner does, folders first.
 */
export function suggestedEntries(entries: readonly LaneDirEntry[], filter: string): LaneDirEntry[] {
  const text = filter.toLocaleLowerCase();
  const named = entries.map((entry) => ({ entry, name: entry.name.toLocaleLowerCase() }));
  const foldersFirst = (matching: typeof named) => [
    ...matching.filter(({ entry }) => entry.dir),
    ...matching.filter(({ entry }) => !entry.dir),
  ];
  return [
    ...foldersFirst(named.filter(({ name }) => name.startsWith(text))),
    ...foldersFirst(named.filter(({ name }) => !name.startsWith(text) && name.includes(text))),
  ]
    .slice(0, suggestedEntryCount)
    .map(({ entry }) => entry);
}

/**
 * What picking `path` in the composer's `@` menu writes: `@` and the path, quoted after the `@` when it holds
 * whitespace, as omo writes a mention. A folder's path ends with `/` and nothing follows it, so that the menu goes on
 * into the folder; a file's is followed by a space, which ends the mention.
 */
function mention(path: string, dir: boolean): string {
  const written = dir ? `${path}/` : path;
  return `@${/\s/.test(written) ? `"${written}"` : written}${dir ? "" : " "}`;
}

/** A folder of a lane's working folder as the composer's `@` menu knows it: its entries, or why they are not listed. */
type Listing =
  | { readonly entries: readonly LaneDirEntry[] }
  // `failure` is the text the menu shows. `again` when the core did not answer, such as with no connection, so the
  // folder is read again when next typed.
  | { readonly failure: string; readonly again: boolean };

/**
 * The composer's `@` menu, which completes the path of a file or folder in lane `laneKey`'s working folder one folder
 * at a time: the text after the `@` up to its last `/` names the folder (none, the working folder itself), and what
 * follows picks among its entries (`suggestedEntries`). Each folder is read once (`readLaneDir`) while the menu lasts,
 * so typing only filters what was read. A folder path the core refuses (`isLaneDirPath`) is not read and lists nothing,
 * as a folder that could not be read does, whose menu says why. Picking an entry writes its mention (`mention`).
 * Astryx closes its menu on a pick and opens one only on input, so picking a folder sends an input event to the
 * editable in `composer`, the input box, once the folder's path is in it, which opens the menu on that folder.
 */
export function laneDirTrigger(laneKey: string, m: Messages, composer: RefObject<HTMLElement | null>): ChatComposerTrigger {
  const t = m.details.lane.conversation;
  // Each folder's listing by its path, or the read under way, which every query of the folder shares.
  const listings = new Map<string, Listing | Promise<Listing>>();
  // The folder the menu last asked for, whose failure its empty text says.
  let asked = "";
  const listing = (folder: string): Listing | Promise<Listing> => {
    const known = listings.get(folder);
    if (known !== undefined && !("again" in known && known.again)) return known;
    const read = readLaneDir(laneKey, folder)
      .then(
        (reply): Listing => {
          if (reply.ok) return { entries: reply.dir.entries };
          // A path that names no folder holds nothing to list.
          if (reply.code === "not-found" || reply.code === "invalid") return { entries: [] };
          // A runner older than the listing, or not connected, cannot list anything either.
          if (reply.code === "unsupported") return { failure: t.filesRunnerOutdated, again: false };
          return { failure: t.filesFailed(reply.error), again: false };
        },
        (error: unknown): Listing => {
          // A core that answers with a bare 404 predates the route: asking again would not change its answer.
          if (error instanceof ApiFailure && error.status === 404) return { failure: t.filesServerOutdated, again: false };
          const reason = errorMessage(error instanceof Error ? error : new Error(String(error)), m);
          return { failure: t.filesFailed(reason), again: true };
        },
      )
      .then((settled) => {
        listings.set(folder, settled);
        return settled;
      });
    listings.set(folder, read);
    return read;
  };
  const search = (query: string): SearchableItem[] | Promise<SearchableItem[]> => {
    const slash = query.lastIndexOf("/");
    const folder = slash < 0 ? "" : query.slice(0, slash);
    asked = folder;
    if (!isLaneDirPath(folder)) return [];
    const items = (known: Listing): SearchableItem[] =>
      "failure" in known
        ? []
        : suggestedEntries(known.entries, query.slice(slash + 1)).map((entry) => ({
            id: folder === "" ? entry.name : `${folder}/${entry.name}`,
            label: entry.dir ? `${entry.name}/` : entry.name,
          }));
    const known = listing(folder);
    return known instanceof Promise ? known.then(items) : items(known);
  };
  return {
    character: "@",
    menuLabel: t.filesMenu,
    loadingText: t.filesLoading,
    // Astryx reads it each time it draws the menu, so it says why the folder last asked for could not be read.
    get emptySearchText() {
      const known = listings.get(asked);
      return known !== undefined && "failure" in known ? known.failure : t.noMatchingFiles;
    },
    searchSource: { bootstrap: () => search(""), search },
    // A row is the entry's name, a folder's ending in `/`, over its path in the working folder, which is its ID.
    renderItem: (item) => {
      const Icon = item.label.endsWith("/") ? Folder : FileIcon;
      return (
        <TypeaheadItem
          // Astryx sizes the item to its text: a long path would widen the menu rather than end in an ellipsis.
          className="min-w-0 flex-1"
          item={item}
          icon={<Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
          description={item.id}
        />
      );
    },
    onSelect: (item) => {
      const dir = item.label.endsWith("/");
      if (dir) {
        setTimeout(() =>
          composer.current?.querySelector("[contenteditable]")?.dispatchEvent(new Event("input", { bubbles: true })),
        );
      }
      return mention(item.id, dir);
    },
  };
}
