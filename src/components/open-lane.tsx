import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { SquareTerminal } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { useDoriConnected } from "@/components/dori-config-panel";
import { Progress } from "@/components/progress";
import type { Workspace, WorkspaceId, WorkspaceLaneFailure } from "@/lib/bindings";
import { errorMessage, LocalizedError } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { showLaneScreen } from "@/lib/lane-screen";
import { useLaneOpening, useOpenLane } from "@/lib/queries";
import { ApiFailure } from "@/web/session";

/**
 * Opens a lane to work in one of `workspaces` without a task and moves to its conversation once its agent waits: at
 * once with one workspace, else through a menu of them. Only the view that asked moves, and only while it still shows:
 * a lane that opens after the owner went elsewhere waits on the Agents page. Shown while Dori, whose agents work, is
 * connected.
 */
export function OpenLaneButton({ workspaces }: { workspaces: readonly Workspace[] }) {
  const t = useMessages().app.openLane;
  const connected = useDoriConnected() === true;
  const { mutate } = useOpenLane();
  const only = workspaces.length === 1 ? workspaces[0] : undefined;
  const pending = useLaneOpening(only?.id)?.status === "pending";
  if (!connected || workspaces.length === 0) return null;
  const open = (workspace: WorkspaceId) =>
    mutate(workspace, { onSuccess: (laneKey) => showLaneScreen({ laneKey, task: null, start: true, workspace }) });
  const button = {
    size: "sm",
    variant: "secondary",
    className: "shrink-0 max-md:min-h-11",
    label: t.action,
    icon: <SquareTerminal />,
    changesData: true,
    isLoading: pending,
  } as const;
  if (only !== undefined) return <Button {...button} tooltip={t.hint} onClick={() => open(only.id)} />;
  return (
    <DropdownMenu
      presentation="adaptive"
      alignment="end"
      items={workspaces.map(({ id, name }) => ({ id: String(id), label: name, onClick: () => open(id) }))}
      renderTrigger={(trigger) => <Button {...trigger} {...button} />}
    />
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
