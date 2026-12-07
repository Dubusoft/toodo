import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Folder, FolderOpen, Plus, Trash2 } from "lucide-react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { MachineSelector, WorkingCount, workingCount } from "@/components/machine-tree";
import { MoreMenu } from "@/components/more-menu";
import { useServerDown } from "@/components/task-common";
import type { NewWorkspace, TaskId, Workspace, WorkspaceId } from "@/lib/bindings";
import { useCloseOnBack } from "@/lib/close-on-back";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { useCreateWorkspace, useDeleteWorkspace, useTasks, useWorkspaces } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { unreachableCause } from "@/web/connection";
import { useSupervisorStatus } from "@/web/supervisor-status";

export const inputClass =
  "h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2.5 text-sm outline-none max-md:h-11 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

type WorkspaceListProps = {
  selectedId: WorkspaceId | null;
  onSelect: (id: WorkspaceId) => void;
};

/**
 * The workspaces, flat in the workspace list's order, each with the count of its working lanes;
 * the heading's button adds a workspace. Machines and lanes live in Settings > Machines and on the
 * Agents and Work pages. The counts follow the Dori status without counting as a status panel, so
 * Dori reads no lane screens or quota for them.
 */
export function WorkspaceList({ selectedId, onSelect }: WorkspaceListProps) {
  const m = useMessages();
  const copy = m.app.workspace;
  const workspaces = useWorkspaces();
  const serverDown = useServerDown();
  const [adding, setAdding] = useState(false);
  // The new workspace dialog gives the focus back to the button that opened it.
  const addButton = useRef<HTMLButtonElement>(null);
  const stopAdding = () => {
    setAdding(false);
    addButton.current?.focus();
  };
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  const lanes = snapshot?.lanes ?? [];
  const tasks = useTasks(lanes.map((lane) => lane.task as TaskId | null));
  const workspaceOf = new Map((tasks.data ?? []).map((task) => [task.id, task.workspaceId]));
  const working = (id: WorkspaceId) =>
    workingCount(lanes.filter((lane) => lane.task !== null && workspaceOf.get(lane.task as TaskId) === id));

  return (
    <section aria-labelledby="workspaces-heading" className="flex shrink-0 flex-col gap-2">
      <div className="flex items-center gap-1">
        <h2 id="workspaces-heading" className="min-w-0 flex-1 text-xs font-medium uppercase text-muted-foreground">
          {copy.title}
        </h2>
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          label={m.app.add}
          icon={<Plus />}
          aria-label={copy.add}
          tooltip={copy.addTooltip}
          aria-haspopup="dialog"
          ref={addButton}
          onClick={() => setAdding(true)}
        />
      </div>
      {workspaces.isPending && !serverDown && (
        <p className="text-sm text-muted-foreground">{copy.loading}</p>
      )}
      <WorkspaceLoadError />
      {workspaces.data?.length === 0 && !adding && (
        <p className="text-sm text-muted-foreground">{copy.empty}</p>
      )}
      {workspaces.data && workspaces.data.length > 0 && (
        <ul className="flex flex-col gap-1">
          {workspaces.data.map((workspace) => (
            <WorkspaceItem
              key={workspace.id}
              workspace={workspace}
              selected={workspace.id === selectedId}
              working={working(workspace.id)}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
      {adding && (
        <NewWorkspaceDialog
          onCreated={(workspace) => {
            stopAdding();
            onSelect(workspace.id);
          }}
          onClose={stopAdding}
        />
      )}
    </section>
  );
}

/**
 * Why the workspaces did not load, with a button to retry: a failed load, or a first load the
 * server does not answer; nothing otherwise. It follows the workspaces query itself, so it shows
 * the same wherever it is placed.
 */
export function WorkspaceLoadError() {
  const m = useMessages();
  const copy = m.app.workspace;
  const workspaces = useWorkspaces();
  const serverDown = useServerDown();
  if (!(workspaces.isError || (workspaces.isPending && serverDown))) return null;
  return (
    <div role="alert" className="flex flex-col items-start gap-2">
      {/* Coloured and sized on the <p>: the Astryx reset gives every <p> the body text's, over what it would inherit. */}
      <p className="break-words-keep text-sm text-destructive">
        {copy.loadFailed(workspaces.error ? errorMessage(workspaces.error, m) : unreachableCause(m) || copy.noReply)}
      </p>
      <Button
        size="sm"
        variant="secondary"
        className="max-md:min-h-11"
        label={m.app.retryNow}
        onClick={() => void workspaces.refetch()}
      />
    </div>
  );
}

type WorkspaceItemProps = {
  workspace: Workspace;
  selected: boolean;
  /** How many of its lanes work, counted on its row. */
  working: number;
  onSelect: (id: WorkspaceId) => void;
};

/**
 * A workspace in the list, with a folder icon and the count of its working lanes. The selected one is tinted, with its folder open in
 * the primary colour, so it reads apart from a hovered row. Its "More" button, holding Remove,
 * shows on the selected row, and on another row only while it is hovered or has the focus within
 * (or its menu is open), on every device; Remove asks for confirmation inline first.
 */
function WorkspaceItem({ workspace, selected, working, onSelect }: WorkspaceItemProps) {
  const m = useMessages();
  const copy = m.app.workspace;
  const deleteWorkspace = useDeleteWorkspace();
  const [confirming, setConfirming] = useState(false);
  const Icon = selected ? FolderOpen : Folder;

  return (
    <li className="flex flex-col gap-1">
      <div
        className={cn(
          "group flex items-center rounded-lg hover:bg-sidebar-accent",
          selected && "bg-sidebar-primary/10 hover:bg-sidebar-primary/15",
        )}
      >
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          onClick={() => onSelect(workspace.id)}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:items-center"
        >
          <Icon
            aria-hidden
            className={cn("mt-0.5 size-4 shrink-0 max-md:mt-0", selected ? "text-sidebar-primary" : "text-muted-foreground")}
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-semibold" title={workspace.name}>
              {workspace.name}
            </span>
            {workspace.repository && (
              <span className="truncate text-xs text-muted-foreground" title={workspace.repository}>
                {workspace.repository}
              </span>
            )}
          </span>
        </button>
        <WorkingCount count={working} />
        {!confirming && (
          <MoreMenu
            label={copy.more(workspace.name)}
            variant="ghost"
            className={cn(
              "mr-1 shrink-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 max-md:min-h-11 max-md:min-w-11",
              selected ? "opacity-100" : "opacity-0",
            )}
            actions={[
              {
                key: "remove",
                label: copy.remove,
                ariaLabel: copy.removeName(workspace.name),
                title: copy.archiveTooltip,
                icon: <Trash2 />,
                destructive: true,
                changesData: true,
                onSelect: () => {
                  deleteWorkspace.reset();
                  setConfirming(true);
                },
              },
            ]}
          />
        )}
      </div>
      {confirming && (
        <div
          role="group"
          aria-label={copy.removeName(workspace.name)}
          className="flex flex-col gap-1.5 rounded-lg border p-2"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !deleteWorkspace.isPending) {
              event.preventDefault();
              setConfirming(false);
            }
          }}
        >
          <p className="break-words-keep text-xs text-muted-foreground">
            {copy.removeQuestion(workspace.name)}
          </p>
          {deleteWorkspace.isError && (
            <p role="alert" className="text-xs text-destructive">
              {errorMessage(deleteWorkspace.error, m)}
            </p>
          )}
          <div className="flex gap-1">
            <Button
              changesData
              size="sm"
              variant="destructive"
              className="max-md:min-h-11"
              label={deleteWorkspace.isPending ? copy.removing : copy.remove}
              aria-label={copy.confirmRemove(workspace.name)}
              isDisabled={deleteWorkspace.isPending}
              onClick={() => deleteWorkspace.mutate(workspace.id)}
            />
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              label={m.app.back}
              autoFocus
              onClick={() => setConfirming(false)}
            />
          </div>
        </div>
      )}
    </li>
  );
}

/** Calls `close` when Escape is pressed inside an inline form, unless it is busy. */
export function escapeCloses(close: () => void, busy = false) {
  return (event: KeyboardEvent) => {
    if (event.key === "Escape" && !busy && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
  };
}

type NewWorkspaceDialogProps = {
  /** The machine it starts on; none when absent. */
  machine?: string | null;
  onCreated: (workspace: Workspace) => void;
  onClose: () => void;
};

/**
 * Adds a workspace: a name, an optional Markdown description, an optional repository reference,
 * and the machine it lives on, if any.
 */
export function NewWorkspaceDialog({ machine: initialMachine = null, onCreated, onClose }: NewWorkspaceDialogProps) {
  const m = useMessages();
  const copy = m.app.workspace;
  const createWorkspace = useCreateWorkspace();
  const narrow = useNarrow();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repository, setRepository] = useState("");
  const [machine, setMachine] = useState(initialMachine);
  const busy = createWorkspace.isPending;
  useCloseOnBack(true, () => close());

  function close() {
    if (!busy) onClose();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const workspace: NewWorkspace = {
      name: name.trim(),
      description: description.trim() || null,
      repository: repository.trim() || null,
      machine,
    };
    createWorkspace.mutate(workspace, { onSuccess: onCreated });
  }

  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && close()}
      purpose="form"
      variant={narrow ? "fullscreen" : "standard"}
      width={576}
      maxHeight="min(40rem, calc(100dvh - 4rem))"
    >
      <DialogHeader title={copy.newWorkspace} onOpenChange={busy ? undefined : (open) => !open && close()} />
      {/* Escape is handled here too, so it closes the dialog (unless busy) wherever the focus is in it. */}
      <form onSubmit={submit} onKeyDown={escapeCloses(onClose, busy)} className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain py-4">
          <TextInput label={copy.name} value={name} onChange={setName} hasAutoFocus />
          <TextArea label={copy.description} description={copy.descriptionHint} rows={4} value={description} onChange={setDescription} />
          <TextInput
            label={copy.repository}
            description={copy.repositoryHint}
            value={repository}
            onChange={setRepository}
          />
          <MachineSelector value={machine} onChange={setMachine} />
          {createWorkspace.isError && (
            <p role="alert" className="text-xs break-words text-destructive">
              {errorMessage(createWorkspace.error, m)}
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
            label={busy ? copy.adding : copy.add}
            isDisabled={busy || name.trim() === ""}
          />
        </div>
      </form>
    </Dialog>
  );
}
