import { useState, type ReactNode } from "react";
import { Bell, BellOff, Pencil, Trash2 } from "lucide-react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { firstChannel } from "@/components/chat/storage";
import type { ChatChannel, ChatMessage } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useDeleteChatChannel, useDeleteChatMessage, useUpdateChatChannel } from "@/lib/queries";
import { useI18n, useMessages } from "@/lib/i18n";
import { useCloseOnBack } from "@/lib/close-on-back";

/**
 * Asks before deleting something of the chat for good: `title` asks it, `children` say what goes with
 * it, and `onConfirm` deletes it while `pending`. Back, Cancel, and the close button close the dialog
 * without deleting anything, except while the deletion is on its way.
 */
function ConfirmDeleteDialog({
  title,
  confirmLabel,
  pending,
  error,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  confirmLabel: string;
  pending: boolean;
  error: Error | null;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { locale, m } = useI18n();
  useCloseOnBack(true, () => close());
  const close = () => {
    if (!pending) onClose();
  };
  const dialog = (
    <Dialog isOpen onOpenChange={(open) => !open && close()} width={420}>
      <DialogHeader title={<span className="break-words-keep">{breakAtHyphens(title)}</span>} onOpenChange={(open) => !open && close()} />
      <div className="flex flex-col gap-2 py-3 text-sm break-words-keep">
        {children}
        {error !== null && (
          <p role="alert" className="text-xs break-words-keep text-destructive">
            {breakAtHyphens(errorMessage(error, m))}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t pt-3">
        <Button variant="ghost" label={m.common.cancel} isDisabled={pending} onClick={close} />
        <Button
          variant="destructive"
          className="ml-auto"
          label={pending ? m.chat.deleting : confirmLabel}
          changesData
          isDisabled={pending}
          onClick={onConfirm}
        />
      </div>
    </Dialog>
  );
  return (
    <InternationalizationProvider locale={locale} overrides={{ [locale]: { "@astryx.dialog.close": m.common.close } }}>
      {dialog}
    </InternationalizationProvider>
  );
}

/** Asks before deleting a channel, saying that its threads and messages go with it for good. */
function DeleteChannelDialog({ channel, onClose }: { channel: ChatChannel; onClose: () => void }) {
  const m = useMessages();
  const remove = useDeleteChatChannel();
  return (
    <ConfirmDeleteDialog
      title={m.chat.confirmDeleteChannel(channel.name)}
      confirmLabel={m.chat.deleteChannel}
      pending={remove.isPending}
      error={remove.error}
      onConfirm={() => remove.mutate(channel.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      <p>{m.chat.deleteChannelExplanation(channel.name)}</p>
    </ConfirmDeleteDialog>
  );
}

/** Asks before deleting one of the person's own messages, quoting it, since it goes for good with its attachments. */
export function DeleteMessageDialog({ message, onClose }: { message: ChatMessage; onClose: () => void }) {
  const m = useMessages();
  const remove = useDeleteChatMessage();
  return (
    <ConfirmDeleteDialog
      title={m.chat.confirmDeleteMessage}
      confirmLabel={m.chat.deleteMessage}
      pending={remove.isPending}
      error={remove.error}
      onConfirm={() => remove.mutate(message.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      {message.body !== "" && (
        <blockquote className="line-clamp-3 border-l-2 pl-2 whitespace-pre-wrap break-words-keep text-muted-foreground">
          {breakAtHyphens(message.body)}
        </blockquote>
      )}
      <p>{m.chat.deleteMessageExplanation}</p>
    </ConfirmDeleteDialog>
  );
}

/** Renames, deletes, or mutes the shown channel; the default room is never deleted. */
export function ChannelActions({
  channel,
  onRename,
}: {
  channel: ChatChannel;
  onRename: () => void;
}) {
  const m = useMessages();
  const updateChannel = useUpdateChatChannel();
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <IconButton variant="ghost" size="sm" label={m.chat.renameChannel(channel.name)} icon={<Pencil />} changesData onClick={onRename} />
      {channel.id !== firstChannel && (
        <IconButton
          variant="ghost"
          size="sm"
          label={m.chat.deleteNamedChannel(channel.name)}
          icon={<Trash2 />}
          changesData
          onClick={() => setDeleting(true)}
        />
      )}
      <IconButton
        variant="ghost"
        size="sm"
        label={channel.push ? m.chat.muteChannel(channel.name) : m.chat.unmuteChannel(channel.name)}
        icon={channel.push ? <Bell /> : <BellOff />}
        aria-pressed={channel.push}
        changesData
        onClick={() => updateChannel.mutate({ id: channel.id, edit: { push: !channel.push } })}
      />
      {updateChannel.error && (
        <p
          role="alert"
          className="absolute right-2 top-full z-10 mt-1 max-w-[calc(100%-1rem)] rounded-md border bg-background px-2 py-1 text-xs break-words-keep text-destructive shadow"
        >
          {breakAtHyphens(m.chat.notificationsFailed(channel.name, updateChannel.error.message))}
        </p>
      )}
      {deleting && <DeleteChannelDialog channel={channel} onClose={() => setDeleting(false)} />}
    </>
  );
}
