import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Download } from "lucide-react";
import { Suspense, type ReactNode } from "react";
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
 * A dialog that shows Markdown read on its own, such as a file or a task's document: `title` and `subtitle` head it,
 * `actions` stand before its Close, and `children`, the text, scroll below them.
 */
export function MarkdownViewer({
  title,
  subtitle,
  actions,
  onClose,
  children,
}: {
  title: string;
  subtitle: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const { m } = useI18n();
  const narrow = useNarrow();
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
        title={title}
        subtitle={subtitle}
        endContent={actions}
        onOpenChange={(open) => !open && onClose()}
        // The Close, Astryx's own 32 px button, takes a 44 px box under a finger, its negative margins keeping the
        // header row and its icon where they were.
        className="pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:-my-1.5 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:-me-1.5 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:min-h-11 pointer-coarse:[&_.astryx-button:has(.astryx-dialog-header-close-icon)]:min-w-11"
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-4">{children}</div>
    </Dialog>
  );
  return (
    <AstryxI18n overrides={{ "@astryx.dialog.close": m.common.close }}>
      {dialog}
    </AstryxI18n>
  );
}

/**
 * The Markdown a viewer shows, as written while the renderer loads. Raw HTML in it shows as text, as in descriptions;
 * only its web images are fetched (see `markdown.tsx`).
 */
export function ViewerMarkdown({ source }: { source: string }) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(source)}</p>}>
      <Markdown source={source} variant="document" className="text-foreground" />
    </Suspense>
  );
}

/** Why a viewer could not read its text, with a button that tries again. */
export function ViewerFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { m } = useI18n();
  return (
    <div className="flex flex-col items-start gap-2 text-sm">
      <p role="alert" className="break-words-keep text-destructive">
        {breakAtHyphens(message)}
      </p>
      <Button size="sm" variant="secondary" className="max-md:min-h-11" label={m.common.retry} onClick={onRetry} />
    </div>
  );
}

/** The button of a viewer's header that downloads the text it shows, named `name`. */
export function ViewerDownload({ name, isDisabled, onClick }: { name: string; isDisabled?: boolean; onClick: () => void }) {
  const { m } = useI18n();
  return (
    <IconButton
      variant="ghost"
      size="sm"
      className="max-md:min-h-11 max-md:min-w-11"
      label={m.chat.downloadFile(name)}
      icon={<Download />}
      isDisabled={isDisabled}
      onClick={onClick}
    />
  );
}

/** A Markdown attachment rendered in a dialog, with a download of the file. */
export function MarkdownAttachmentViewer({ file, onClose }: { file: ChatAttachment; onClose: () => void }) {
  const { m } = useI18n();
  const text = useChatAttachmentText(file.id);
  return (
    <MarkdownViewer
      title={file.name}
      subtitle={formatSize(file.size)}
      actions={<ViewerDownload name={file.name} onClick={() => downloadLogged(file)} />}
      onClose={onClose}
    >
      {text.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          {m.chat.fileLoading}
        </p>
      ) : text.isError ? (
        <ViewerFailure message={m.chat.fileFailed(text.error.message)} onRetry={() => void text.refetch()} />
      ) : (
        <ViewerMarkdown source={text.data} />
      )}
    </MarkdownViewer>
  );
}
