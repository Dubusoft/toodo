import { createContext, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button, IconButton } from "@/components/button";
import { Progress } from "@/components/progress";
import { errorMessage, LocalizedError } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { LANE_FILE_MAX_BYTES } from "@/lib/lane-conversation";
import { shrinkImage } from "@/lib/shrink-image";
import { sendLaneFile } from "@/web/lane-conversation";

/** The open lane whose question forms take files with their answers, or null where none does. */
export const FormFilesLane = createContext<string | null>(null);

/**
 * Puts the owner's files on the machine of lane `laneKey`, an image made small enough first, and gives each one's path
 * there to `onPath`, one after the other. `adding` says that some are on their way, and `refused` why the newest one
 * that did not go did not, until `clear` or the next files.
 */
export function useLaneFiles(laneKey: string, onPath: (path: string) => void) {
  const [refused, setRefused] = useState<{ name: string; error: Error } | null>(null);
  const [adding, setAdding] = useState(0);
  // The owner types on while files go, so a path is given to the newest `onPath`.
  const latest = useRef(onPath);
  latest.current = onPath;
  const attach = async (files: readonly File[]) => {
    setRefused(null);
    setAdding((count) => count + files.length);
    for (const file of files) {
      try {
        const small = await shrinkImage(file, LANE_FILE_MAX_BYTES);
        if (small === null) throw new LocalizedError((c) => c.details.lane.conversation.attachTooLarge(LANE_FILE_MAX_BYTES / 1024));
        latest.current(await sendLaneFile(laneKey, small));
      } catch (error) {
        setRefused({ name: file.name, error: error instanceof Error ? error : new Error(String(error)) });
      } finally {
        setAdding((count) => count - 1);
      }
    }
  };
  return { attach, adding: adding > 0, refused, clear: () => setRefused(null) };
}

/** `text` with a file's `path` on a line of its own after it. */
export function withPath(text: string, path: string): string {
  const written = text.trimEnd();
  return `${written}${written === "" ? "" : "\n"}${path}\n`;
}

/** The button that picks files to attach: an icon in a composer, named in words where it stands alone (`inWords`). */
export function AttachButton({ inWords = false, onFiles }: { inWords?: boolean; onFiles: (files: readonly File[]) => void }) {
  const t = useMessages().details.lane.conversation;
  const picker = useRef<HTMLInputElement>(null);
  const pick = () => picker.current?.click();
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label={t.attach}
        onChange={(event) => {
          onFiles([...(event.currentTarget.files ?? [])]);
          event.currentTarget.value = "";
        }}
      />
      {inWords ? (
        <Button size="sm" variant="secondary" className="max-md:min-h-11" label={t.attach} icon={<Plus />} changesData onClick={pick} />
      ) : (
        <IconButton
          variant="ghost"
          size="sm"
          className="shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          label={t.attach}
          icon={<Plus />}
          changesData
          onClick={pick}
        />
      )}
    </>
  );
}

/** Under a field that takes files: that some are on their way, and why the newest refused one did not go. */
export function LaneFilesNote({ adding, refused }: Pick<ReturnType<typeof useLaneFiles>, "adding" | "refused">) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  return (
    <>
      {adding && (
        <div className="px-1 pt-1">
          <Progress>{t.attaching}</Progress>
        </div>
      )}
      {refused !== null && (
        <p role="alert" className="px-1 pt-1 text-xs break-words-keep wrap-anywhere text-destructive">
          {t.attachFailed(refused.name, errorMessage(refused.error, m))}
        </p>
      )}
    </>
  );
}

/** Beside the answer to a question of lane `laneKey`: attaches files, whose paths there `onPath` takes. */
export function AnswerFiles({ laneKey, onPath }: { laneKey: string; onPath: (path: string) => void }) {
  const { attach, adding, refused } = useLaneFiles(laneKey, onPath);
  return (
    <div>
      <AttachButton inWords onFiles={(files) => void attach(files)} />
      <LaneFilesNote adding={adding} refused={refused} />
    </div>
  );
}
