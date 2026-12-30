import { useMessages } from "@/lib/i18n";
import { Download, Paperclip, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Button, IconButton } from "@/components/button";
import { downloadLogged, formatSize } from "@/components/chat/attachments";
import { isMarkdown, MarkdownAttachmentViewer } from "@/components/markdown-viewer";
import { DetailField } from "@/components/task-common";
import { escapeCloses } from "@/components/workspace-list";
import type { ChatAttachment, ChatAttachmentId, Task } from "@/lib/bindings";
import { useAttachToTask, useRemoveTaskAttachment, useTaskAttachments } from "@/lib/queries";
import { platform } from "@/platform";
import { cn } from "@/lib/utils";
import { apiRequest } from "@/web/session";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/**
 * The type a file opens with in a tab of the app's own origin, or `null` for a file that is
 * downloaded instead: a page or script there would run as the app, so only images, PDFs, and
 * videos open as they are, and text opens as plain text. A PDF opens only where the browser shows PDFs: a phone's
 * Chrome would leave a blank tab and download it under a random name.
 */
function viewedType(contentType: string): string | null {
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(contentType)) return contentType;
  if (contentType === "application/pdf") return navigator.pdfViewerEnabled === false ? null : contentType;
  if (contentType.startsWith("video/")) return contentType;
  if (contentType.startsWith("text/") || contentType === "application/json") return "text/plain;charset=utf-8";
  return null;
}

/**
 * Opens a file in a new tab, fetched signed in; a file that cannot be shown there is
 * downloaded. The tab is opened at the click, before the fetch, so it is not blocked as a
 * popup. The mobile app opens no tabs: every file goes to the system's viewer.
 */
function open(file: ChatAttachment) {
  const type = platform.kind === "capacitor" ? null : viewedType(file.contentType);
  const tab = type === null ? null : window.open("", "_blank");
  if (type === null || tab === null) {
    downloadLogged(file);
    return;
  }
  void apiRequest(`/api/chat/attachments/${file.id}`)
    .then((response) => response.blob())
    .then((blob) => {
      tab.location.href = URL.createObjectURL(new Blob([blob], { type }));
    })
    .catch((error: unknown) => {
      tab.close();
      console.error("toodo: opening an attachment failed", error);
    });
}

/**
 * The files attached to the task, such as the outputs of the work on it: a Markdown file opens in
 * the app's viewer, any other in a new tab or as a download, and people attach more or remove one
 * here. A report that is also one of the task's documents is listed with those only.
 */
export function TaskAttachments({ task }: { task: Task }) {
  const m = useMessages();
  const files = useTaskAttachments(task.id);
  const attach = useAttachToTask(task.id);
  const remove = useRemoveTaskAttachment(task.id);
  const picker = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<ChatAttachmentId | null>(null);
  const [viewing, setViewing] = useState<ChatAttachment | null>(null);
  // The file whose remove button takes the focus back once its confirm closes without removing.
  const [refocus, setRefocus] = useState<ChatAttachmentId | null>(null);
  const list = (files.data ?? []).filter((file) => file.storedAsDocument !== true);
  const failure = files.error ?? attach.error ?? remove.error;
  // Shown once its files are known, rather than first as an empty section.
  if (files.isPending) return null;

  function keep(id: ChatAttachmentId) {
    setRemoving(null);
    setRefocus(id);
  }

  return (
    <DetailField label={m.details.attachments.count(list.length)}>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label={m.details.attachments.choose}
        onChange={(event) => {
          const chosen = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (chosen.length > 0) attach.mutate(chosen);
        }}
      />
      {list.length > 0 && (
        <ul aria-label={m.details.attachments.ofTask(task.id)} className="flex flex-col gap-1">
          {list.map((file) => (
            <li key={file.id} className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                title={file.name}
                className="flex min-w-0 items-center gap-1.5 rounded-sm text-left text-sm hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11"
                onClick={() => (isMarkdown(file) ? setViewing(file) : open(file))}
              >
                <Paperclip aria-hidden className="size-3.5 shrink-0" />
                {/* A phone's row is narrower, so the name gets a third line there before it is cut. Asking to remove
                    the file, the row shows the whole name: it says which file goes. */}
                <span
                  className={cn(
                    "break-words-keep min-w-0",
                    removing !== file.id && "line-clamp-2 max-md:line-clamp-3",
                  )}
                >
                  {breakAtHyphens(file.name)}
                </span>
              </button>
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{formatSize(file.size)}</span>
              <span
                role={removing === file.id ? "group" : undefined}
                aria-label={removing === file.id ? m.details.attachments.removeFile(file.name) : undefined}
                className="flex shrink-0 items-center gap-1"
                onKeyDown={removing === file.id ? escapeCloses(() => keep(file.id)) : undefined}
              >
                {removing === file.id ? (
                  <>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="max-md:min-h-11"
                      label={m.details.attachments.remove}
                      changesData
                      onClick={() => {
                        setRemoving(null);
                        remove.mutate(file.id);
                      }}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      label={m.common.cancel}
                      autoFocus
                      onClick={() => keep(file.id)}
                    />
                  </>
                ) : (
                  <>
                    <IconButton
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11 max-md:min-w-11"
                      label={m.details.attachments.download(file.name)}
                      icon={<Download />}
                      onClick={() => downloadLogged(file)}
                    />
                    <IconButton
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11 max-md:min-w-11"
                      label={m.details.attachments.removeFile(file.name)}
                      icon={<Trash2 />}
                      changesData
                      autoFocus={refocus === file.id}
                      onClick={() => setRemoving(file.id)}
                    />
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button
          size="sm"
          variant="ghost"
          // Its icon lines up with the file icons above; the ghost button's padding is invisible.
          className="-ml-3 max-md:min-h-11"
          label={attach.isPending ? m.details.attachments.uploading : m.details.attachments.add}
          icon={<Plus />}
          changesData
          isLoading={attach.isPending}
          onClick={() => picker.current?.click()}
        />
      </div>
      {failure && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-xs text-destructive">
            {failure.message}
          </p>
          {files.error && (
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11"
              label={m.common.retry}
              isLoading={files.isFetching}
              onClick={() => void files.refetch()}
            />
          )}
        </div>
      )}
      {viewing !== null && <MarkdownAttachmentViewer file={viewing} onClose={() => setViewing(null)} />}
    </DetailField>
  );
}
