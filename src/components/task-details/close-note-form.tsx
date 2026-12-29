import type { FormEvent } from "react";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Button } from "@/components/button";
import { DiscardConfirm, useDiscardGuard } from "@/components/discard-guard";
import type { NoteKind } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";

/** The notes a person can close: an open blocker is resolved, a decision in force withdrawn. */
export type ClosableKind = Exclude<NoteKind, "progress">;

/** Resolves a blocker or withdraws a decision, with how or why as optional text. */
export function CloseNoteForm({
  kind,
  text,
  onTextChange,
  isPending,
  error,
  onSubmit,
  onCancel,
}: {
  kind: ClosableKind;
  text: string;
  onTextChange: (text: string) => void;
  isPending: boolean;
  error: Error | null;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  const copy = m.details.notes.close[kind];
  const guard = useDiscardGuard(text.trim() !== "", onCancel, isPending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }

  return (
    <form onSubmit={submit} aria-label={copy.submit} className="mt-1 flex flex-col gap-1 break-words-keep" onKeyDown={guard.onKeyDown}>
      <p className="text-xs text-muted-foreground">{copy.description}</p>
      <TextArea
        rows={2}
        label={copy.text}
        isLabelHidden
        placeholder={copy.text}
        value={text}
        onChange={onTextChange}
        hasAutoFocus
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.notes.close.discard}
          question={m.details.notes.close.discardQuestion}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            label={copy.submit}
            isLoading={isPending}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.common.cancel}
            isDisabled={isPending}
            onClick={guard.request}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error.message}
        </p>
      )}
    </form>
  );
}
