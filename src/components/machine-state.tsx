import { Ban, CircleCheck, CircleDashed, CircleMinus, CircleX, type LucideIcon } from "lucide-react";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { useMessages } from "@/lib/i18n";
import { HOST_MACHINE } from "@/lib/machines";
import { toneText, type Tone } from "@/lib/status-styles";
import type { SupervisorMachine } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { useSavedMachineNames } from "@/web/machines";

type MachineState = SupervisorMachine["state"];

/**
 * Whether a page at `hostname` was opened on the server's own host: only a loopback address
 * says so for sure, since a proxy in front of the main listener can make every peer look local.
 */
export function onServerHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * A machine's shown name: the one the owner gave it (as Dori reports it in `machine`, or as this page just saved it),
 * else, for the server, Local when this page was opened on its host and Server otherwise, and the label for any other machine.
 */
export function useMachineName(): (label: string, machine: SupervisorMachine | null | undefined) => string {
  const t = useMessages().app.machines;
  const saved = useSavedMachineNames();
  const serverName = onServerHost(location.hostname) ? t.local : t.server;
  return (label, machine) => saved(label, machine?.name) ?? (label === HOST_MACHINE ? serverName : label);
}

/** An offline runner is not an error by itself: it is grey, and only a lost or revoked one is red. */
export const machineTones: Record<MachineState, Tone> = {
  connected: "success",
  stale: "attention",
  offline: "neutral",
  lost: "danger",
  revoked: "danger",
};

/** Each state has its own shape, so the states differ without their colour too. */
const machineIcons: Record<MachineState, LucideIcon> = {
  connected: CircleCheck,
  stale: CircleDashed,
  offline: CircleMinus,
  lost: CircleX,
  revoked: Ban,
};

/**
 * A runner's connection state as a small icon: the state's name is its accessible name and
 * shows in a tooltip on hover, tap or keyboard focus. With the tooltip the icon is a Tab stop
 * with a focus ring, and a 44 px touch box on a phone around its 20 px footprint.
 */
export function MachineStateIcon({
  state,
  label,
  className,
  tooltip = true,
}: {
  state: MachineState;
  label: string;
  className?: string;
  /** Off for an icon inside a button, or one shown beside the state's name as text. */
  tooltip?: boolean;
}) {
  const Icon = machineIcons[state];
  const icon = (
    <span
      role="img"
      aria-label={label}
      data-machine-state={state}
      tabIndex={tooltip ? 0 : undefined}
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center",
        tooltip && "group/state outline-none pointer-coarse:-m-3 pointer-coarse:size-11",
        toneText[machineTones[state]],
        className,
      )}
    >
      {/* The ring hugs the glyph, not the phone's 44 px touch box, so it stays clear of the name and the tooltip. */}
      <Icon
        aria-hidden
        className="size-3.5 rounded-full group-focus-visible/state:outline-2 group-focus-visible/state:outline-offset-2 group-focus-visible/state:outline-ring"
      />
    </span>
  );
  return tooltip ? (
    <Tooltip content={label} touchTrigger="tap" hasHoverIndication={false}>
      {icon}
    </Tooltip>
  ) : (
    icon
  );
}
