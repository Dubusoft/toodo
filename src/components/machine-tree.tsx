import { Selector } from "@astryxdesign/core/Selector";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { Laptop, Monitor, Server } from "lucide-react";
import { laneStatus, laneTones } from "@/components/lane-view";
import { onServerHost, useMachineName } from "@/components/machine-state";
import { useMessages } from "@/lib/i18n";
import { HOST_MACHINE } from "@/lib/machines";
import { toneChip } from "@/lib/status-styles";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { useSupervisorStatus } from "@/web/supervisor-status";

/** Dori's name for the runner on the host it runs on, which is the Toodo server's host. */
const SERVER_RUNNER = HOST_MACHINE;

/**
 * The icon of the machine `label`: the server's host is a server, or a laptop when this page was
 * opened on it (named Local), and every other machine a monitor.
 */
export function MachineIcon({ label, className }: { label: string; className?: string }) {
  const Icon = label !== SERVER_RUNNER ? Monitor : onServerHost(location.hostname) ? Laptop : Server;
  return <Icon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/** How many of `lanes` are working. */
export const workingCount = (lanes: readonly SupervisorLane[]): number =>
  lanes.filter((lane) => laneStatus(lane) === "working").length;

/**
 * A workspace's count of working lanes, a small pill in the working tone that stays still;
 * nothing when none works.
 */
export function WorkingCount({ count, className }: { count: number; className?: string }) {
  const t = useMessages().app.machines;
  if (count === 0) return null;
  return (
    <Tooltip content={t.working(count)} placement="end" touchTrigger="tap" hasHoverIndication={false}>
      <span
        role="img"
        data-working-count={count}
        aria-label={t.working(count)}
        className={cn("flex h-4.5 shrink-0 items-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums", toneChip[laneTones.working], className)}
      >
        {count}
      </span>
    </Tooltip>
  );
}

/** The option of a workspace with no machine set; no runner label starts with a colon. */
const NO_MACHINE = ":none";

/**
 * Picks the machine a workspace lives on: the server and each runner Dori knows, plus `value`
 * when Dori no longer knows it, or none. It follows the Dori status without making Dori read
 * anything.
 */
export function MachineSelector({
  value,
  onChange,
  size,
}: {
  value: string | null;
  onChange: (machine: string | null) => void;
  size?: "sm" | "md";
}) {
  const t = useMessages().app.workspace;
  const machineName = useMachineName();
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  const labels = [SERVER_RUNNER];
  for (const { label } of snapshot?.machines ?? []) if (!labels.includes(label)) labels.push(label);
  if (value !== null && !labels.includes(value)) labels.push(value);
  return (
    <Selector
      size={size}
      label={t.machine}
      description={t.machineHint}
      options={[
        { value: NO_MACHINE, label: t.noMachine },
        ...labels.map((label) => ({
          value: label,
          label: machineName(label, snapshot?.machines?.find((machine) => machine.label === label)),
          icon: <MachineIcon label={label} />,
        })),
      ]}
      value={value ?? NO_MACHINE}
      onChange={(picked) => onChange(picked === null || picked === NO_MACHINE ? null : picked)}
    />
  );
}
