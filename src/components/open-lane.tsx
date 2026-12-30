import { useState } from "react";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Selector } from "@astryxdesign/core/Selector";
import { SquareTerminal } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { useDoriConnected } from "@/components/dori-config-panel";
import { useMachineName } from "@/components/machine-state";
import { MachineIcon } from "@/components/machine-tree";
import { Progress } from "@/components/progress";
import type { LaneMachineBlock, Workspace, WorkspaceId, WorkspaceLaneFailure, WorkspaceLaneMachines } from "@/lib/bindings";
import { errorMessage, LocalizedError } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { showLaneScreen } from "@/lib/lane-screen";
import { useLaneMachines, useLaneOpening, useOpenLane } from "@/lib/queries";
import { ApiFailure } from "@/web/session";
import { useSupervisorStatus } from "@/web/supervisor-status";

/** The choice to open each workspace's lane where Dori places it; no runner label starts with a colon. */
const PLACED = ":placed";

const blockOn = (at: WorkspaceLaneMachines, label: string): LaneMachineBlock | null =>
  at.machines.find((machine) => machine.label === label)?.blocked ?? null;

/**
 * Shows the machine the next lane opens on and picks another: `null` leaves it where Dori places it, which with one
 * workspace is a machine to name. One that can open a lane in none of the workspaces cannot be picked, and says why.
 */
function LaneMachineSelector({
  places,
  name,
  picked,
  onPick,
}: {
  places: readonly WorkspaceLaneMachines[];
  name: (label: string) => string;
  picked: string | null;
  onPick: (machine: string | null) => void;
}) {
  const t = useMessages().app.openLane;
  const [first] = places;
  const placed = places.length === 1 ? first?.machine : undefined;
  const block = placed !== undefined && first !== undefined ? blockOn(first, picked ?? placed) : null;
  return (
    <Selector
      label={t.machine}
      isLabelHidden
      size="sm"
      variant="ghost"
      presentation="adaptive"
      placement="below"
      controlClassName="max-w-44 max-md:min-h-11"
      status={block ? { type: "warning", message: t.blocked[block.code] } : undefined}
      options={[
        ...(placed === undefined ? [{ value: PLACED, label: t.placed }] : []),
        ...(first?.machines ?? []).map(({ label }) => {
          const blocks = places.map((at) => blockOn(at, label));
          const blocked = blocks.every((one) => one !== null) ? blocks[0] : null;
          return {
            value: label,
            label: name(label),
            icon: <MachineIcon label={label} />,
            description: blocked ? t.blocked[blocked.code] : label === placed ? t.default : undefined,
            disabled: Boolean(blocked),
          };
        }),
      ]}
      value={picked ?? placed ?? PLACED}
      onChange={(value) => onPick(value === PLACED || value === placed ? null : value)}
    />
  );
}

/**
 * Opens a lane to work in one of `workspaces` without a task and moves to its conversation once its agent waits: at
 * once with one workspace, else through a menu of them. Only the view that asked moves, and only while it still shows:
 * a lane that opens after the owner went elsewhere waits on the Agents page. The machine it opens on shows beside it,
 * where the owner may pick another. Shown while Dori, whose agents work, is connected.
 */
export function OpenLaneButton({ workspaces }: { workspaces: readonly Workspace[] }) {
  const t = useMessages().app.openLane;
  const connected = useDoriConnected() === true;
  const { mutate } = useOpenLane();
  const { snapshot } = useSupervisorStatus(connected, { watch: false });
  const machineName = useMachineName();
  const name = (label: string) => machineName(label, snapshot?.machines?.find((machine) => machine.label === label));
  const [picked, setPicked] = useState<string | null>(null);
  const places = useLaneMachines(workspaces, snapshot?.machines, connected && workspaces.length > 0)?.filter((at) =>
    workspaces.some(({ id }) => id === at.workspace),
  );
  const only = workspaces.length === 1 ? workspaces[0] : undefined;
  const pending = useLaneOpening(only?.id)?.status === "pending";
  if (!connected || workspaces.length === 0) return null;
  const open = (workspace: WorkspaceId) =>
    mutate({ workspace, machine: picked }, { onSuccess: (laneKey) => showLaneScreen({ laneKey, task: null, start: true, workspace }) });
  const button = {
    size: "sm",
    variant: "secondary",
    className: "shrink-0 max-md:min-h-11",
    label: t.action,
    icon: <SquareTerminal />,
    changesData: true,
    isLoading: pending,
  } as const;
  /** Where the lane of a workspace in the menu opens, and why it cannot; only a picked machine rules the row out. */
  const row = (workspace: WorkspaceId) => {
    const at = places?.find((place) => place.workspace === workspace);
    if (!at) return {};
    const label = picked ?? at.machine;
    const block = blockOn(at, label);
    return {
      description: block ? t.blockedOn(name(label), t.blocked[block.code]) : name(label),
      isDisabled: picked !== null && block !== null,
    };
  };
  return (
    <div className="flex shrink-0 items-start gap-1">
      {places !== undefined && places.length > 0 && <LaneMachineSelector places={places} name={name} picked={picked} onPick={setPicked} />}
      {only !== undefined ? (
        <Button {...button} tooltip={t.hint} onClick={() => open(only.id)} />
      ) : (
        <DropdownMenu
          presentation="adaptive"
          alignment="end"
          items={workspaces.map((workspace) => ({
            id: String(workspace.id),
            label: workspace.name,
            onClick: () => open(workspace.id),
            ...row(workspace.id),
          }))}
          renderTrigger={(trigger) => <Button {...trigger} {...button} />}
        />
      )}
    </div>
  );
}

const isPreparation = (code: string | null): code is NonNullable<WorkspaceLaneFailure["code"]> =>
  code === "worktree-failed" || code === "install-failed";

/**
 * What became of the last lane opened in `workspace`, or in any: it is being prepared, or why it did not open and what
 * to do next. When its folder could not be prepared, what git or the package manager said is folded under that, as it
 * may run over many lines.
 */
export function OpenLaneNote({ workspace }: { workspace?: WorkspaceId }) {
  const m = useMessages();
  const t = m.app.openLane;
  const opening = useLaneOpening(workspace);
  if (opening?.status === "pending") {
    return (
      <div className="py-2">
        <Progress>{t.preparing}</Progress>
      </div>
    );
  }
  if (opening?.status !== "error" || opening.error === null) return null;
  const { error } = opening;
  if (error instanceof ApiFailure && isPreparation(error.code)) {
    const { why, next } = t.preparation[error.code];
    return (
      <div role="alert" className="flex flex-col gap-1 py-2 text-sm break-words-keep">
        <p className="text-destructive">{t.failed(why)}</p>
        <p>{next}</p>
        <details>
          <summary className="flex cursor-pointer items-center text-muted-foreground max-md:min-h-11">{t.details}</summary>
          <pre className="max-h-60 overflow-y-auto rounded-md border bg-card p-2 text-xs whitespace-pre-wrap wrap-anywhere">
            {error.message}
          </pre>
        </details>
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-col gap-1 py-2 text-sm break-words-keep">
      <p className="text-destructive wrap-anywhere">{breakAtHyphens(t.failed(errorMessage(error, m)))}</p>
      {/* The app's own reasons, such as no free machine, say what to do themselves; an agent may even have started. */}
      {!(error instanceof LocalizedError) && <p className="text-muted-foreground">{t.next}</p>}
    </div>
  );
}
