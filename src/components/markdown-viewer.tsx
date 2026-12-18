import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Download } from "lucide-react";
import { Suspense } from "react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { downloadLogged, formatSize } from "@/components/chat/attachments";
import { Markdown } from "@/components/task-common";
import type { ChatAttachment } from "@/lib/bindings";
import { useCloseOnBack } from "@/lib/close-on-back";
import { AstryxI18n, useI18n } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { useChatAttachmentText } from "@/lib/queries";

// Parameters such as a charset may follow the type.
const markdownType = /^text\/(x-)?markdown\s*(;|$)/i;
const markdownName = /\.(md|markdown)$/i;

/**
 * Whether a file is Markdown, which the app shows in its viewer: by its type, or by its name, as a
 * browser may upload a `.md` file as plain text or as bytes.
 */
export function isMarkdown(file: ChatAttachment): boolean {
  return markdownType.test(file.contentType) || markdownName.test(file.name);
}

/**
 * A Markdown attachment rendered in a dialog, with a download of the file. Raw HTML in it shows as
 * text, as in descriptions; only its web images are fetched (see `markdown.tsx`).
 */
export function MarkdownAttachmentViewer({ file, onClose }: { file: ChatAttachment; onClose: () => void }) {
  const { m } = useI18n();
  const narrow = useNarrow();
  const text = useChatAttachmentText(file.id);
  useCloseOnBack(true, onClose);
  const dialog = (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      variant={narrow ? "fullscreen" : "standard"}
      width={860}
      maxHeight="calc(100dvh - 4rem)"
    >
      <DialogHeader
        title={file.name}
        subtitle={formatSize(file.size)}
        endContent={
          <IconButton
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 max-md:min-w-11"
            label={m.chat.downloadFile(file.name)}
            icon={<Download />}
            onClick={() => downloadLogged(file)}
          />
        }
        onOpenChange={(open) => !open && onClose()}
        // The Close, Astryx's own 32 px button, takes a 44 px box under a finger, its negative margins keeping the
        // header row and its icon where they were.
        className="pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:-my-1.5 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:-me-1.5 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:min-h-11 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:min-w-11"
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-4">
        {text.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            {m.chat.fileLoading}
          </p>
        ) : text.isError ? (
          <div className="flex flex-col items-start gap-2 text-sm">
            <p role="alert" className="break-words-keep text-destructive">
              {breakAtHyphens(m.chat.fileFailed(text.error.message))}
            </p>
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11"
              label={m.common.retry}
              onClick={() => void text.refetch()}
            />
          </div>
        ) : (
          <Suspense fallback={<p className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(text.data)}</p>}>
            <Markdown source={text.data} variant="document" className="text-foreground" />
          </Suspense>
        )}
      </div>
    </Dialog>
  );
  return (
    <AstryxI18n overrides={{ "@astryx.dialog.close": m.common.close }}>
      {dialog}
    </AstryxI18n>
  );
}
