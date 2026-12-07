import { Fragment, useState, type FormEvent } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/button";
import { laneStatus } from "@/components/lane-view";
import { MoreMenu } from "@/components/more-menu";
import { useCloseOnBack } from "@/lib/close-on-back";
import { useMessages } from "@/lib/i18n";
import { HOST_MACHINE, MACHINE_NAME_LIMIT } from "@/lib/machines";
import { useNarrow } from "@/lib/narrow";
import type { SupervisorLane, SupervisorMachine } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { useRenameMachine, useRevokeMachine } from "@/web/machines";

/**
 * A machine's state, when it is not connected, and its last reading as Dori reported it: its OS, load, free memory and
 * free disk, or that it has none yet. Each fact stays on one line, so a narrow column wraps between facts, never inside one.
 */
export function MachineFacts({ machine, className }: { machine: SupervisorMachine | null; className?: string }) {
  const t = useMessages().app.machines;
  const sample = machine?.sample;
  const facts = [
    machine !== null && machine.state !== "connected" ? t.states[machine.state] : undefined,
    ...(!sample
      ? [t.noSample]
      : [
          sample.os,
          sample.load1 === undefined ? undefined : t.load(sample.load1.toFixed(1)),
          sample.memFreePct === undefined ? undefined : t.memoryFree(sample.memFreePct),
          sample.diskFreeGb === undefined ? undefined : t.diskFree(sample.diskFreeGb.toFixed(0)),
        ]),
  ].filter((fact) => fact !== undefined);
  return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      {facts.map((fact, index) => (
        <Fragment key={index}>
          {index > 0 && " · "}
          <span className="whitespace-nowrap">{fact}</span>
        </Fragment>
      ))}
    </p>
  );
}

/** A machine name short enough for a dialog's title and question: at most 40 characters. */
const shortName = (name: string) => ([...name].length > 40 ? `${[...name].slice(0, 39).join("")}…` : name);

/**
 * A machine's menu: Rename gives it a name of its own, shown in place of its label here and in
 * Dori, and Remove, for an added machine only, removes it: refused, saying so, while a lane that
 * is not closed runs there, and otherwise confirmed first. Its workspaces are then left with no machine set.
 */
export function MachineMenu({ label, name, custom, lanes, removable, className }: {
  label: string;
  /** The name shown for it. */
  name: string;
  /** The name the owner gave it, "" when it has none. */
  custom: string;
  lanes: readonly SupervisorLane[];
  removable: boolean;
  /** Extra classes of the menu's button. */
  className?: string;
}) {
  const m = useMessages();
  const t = m.app.machines;
  const revoke = useRevokeMachine();
  const [open, setOpen] = useState<"rename" | "remove" | null>(null);
  const running = lanes.filter((lane) => laneStatus(lane) !== "closed").length;
  const close = () => !revoke.isPending && setOpen(null);
  return (
    <>
      <MoreMenu
        label={t.more(name)}
        variant="ghost"
        className={className}
        actions={[
          {
            key: "rename",
            label: t.rename,
            ariaLabel: t.renameName(name),
            icon: <Pencil />,
            changesData: true,
            onSelect: () => setOpen("rename"),
          },
          ...(removable ? [{
            key: "remove",
            label: running > 0 ? t.removeBlocked(running) : t.remove,
            ariaLabel: t.removeName(name),
            title: running > 0 ? t.removeRefused(name, running) : undefined,
            disabled: running > 0,
            icon: <Trash2 />,
            destructive: true,
            changesData: true,
            onSelect: () => {
              revoke.reset();
              setOpen("remove");
            },
          }] : []),
        ]}
      />
      {open === "rename" && <RenameMachineDialog label={label} name={name} custom={custom} onClose={() => setOpen(null)} />}
      {open === "remove" && (
        <AlertDialog
          isOpen
          onOpenChange={(isOpen) => !isOpen && close()}
          title={t.removeTitle(shortName(name))}
          description={revoke.error?.message ?? t.removeQuestion(shortName(name))}
          actionLabel={revoke.isPending ? t.removing : t.remove}
          actionVariant="destructive"
          cancelLabel={m.common.cancel}
          isActionLoading={revoke.isPending}
          onAction={() => revoke.mutate(label, { onSuccess: () => setOpen(null) })}
        />
      )}
    </>
  );
}

/**
 * Renames machine `label`, shown as `name`: the field holds the name the owner gave it (`custom`), and saved empty, the
 * machine goes back to its label (the server to Local or Server). Its label stays, so its lanes and workspaces keep it.
 */
function RenameMachineDialog({ label, name, custom, onClose }: { label: string; name: string; custom: string; onClose: () => void }) {
  const m = useMessages();
  const t = m.app.machines;
  const rename = useRenameMachine();
  const narrow = useNarrow();
  const [value, setValue] = useState(custom);
  const busy = rename.isPending;
  const tooLong = [...value.trim()].length > MACHINE_NAME_LIMIT;
  const close = () => {
    if (!busy) onClose();
  };
  useCloseOnBack(true, close);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    rename.mutate({ machine: label, name: value.trim() }, { onSuccess: onClose });
  };
  return (
    <Dialog isOpen onOpenChange={(isOpen) => !isOpen && close()} purpose="form" variant={narrow ? "fullscreen" : "standard"} width={448}>
      <DialogHeader title={t.renameTitle(name)} onOpenChange={busy ? undefined : (isOpen) => !isOpen && close()} />
      <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col break-words-keep">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-4">
          <TextInput
            label={t.nameLabel}
            description={t.nameHint(label)}
            placeholder={label === HOST_MACHINE ? undefined : label}
            hasSpellCheck={false}
            status={tooLong ? { type: "error", message: t.nameTooLong(MACHINE_NAME_LIMIT) } : undefined}
            value={value}
            onChange={setValue}
            hasAutoFocus
          />
          {rename.isError && (
            <p role="alert" className="text-xs break-words text-destructive">
              {rename.error.message}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t pt-3">
          <Button variant="ghost" label={m.common.cancel} isDisabled={busy} onClick={close} />
          <Button
            type="submit"
            variant="primary"
            className="ml-auto"
            changesData
            label={busy ? t.renaming : m.common.save}
            isDisabled={busy || tooLong}
          />
        </div>
      </form>
    </Dialog>
  );
}
