import { Ban, CircleCheck, CircleDashed, CircleMinus, CircleX, type LucideIcon } from "lucide-react";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { toneText, type Tone } from "@/lib/status-styles";
import type { SupervisorMachine } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";

type MachineState = SupervisorMachine["state"];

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
 * shows in a tooltip on hover or tap.
 */
export function MachineStateIcon({ state, label, className }: { state: MachineState; label: string; className?: string }) {
  const Icon = machineIcons[state];
  return (
    <Tooltip content={label} touchTrigger="tap" hasHoverIndication={false}>
      <span
        role="img"
        aria-label={label}
        data-machine-state={state}
        className={cn("inline-flex size-5 shrink-0 items-center justify-center", toneText[machineTones[state]], className)}
      >
        <Icon aria-hidden className="size-3.5" />
      </span>
    </Tooltip>
  );
}
