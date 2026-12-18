import { useSyncExternalStore, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Ellipsis } from "lucide-react";
import { IconButton, type IconButtonProps } from "@/components/button";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { reachability, subscribeReachability } from "@/web/connection";

/** An action offered as a button, or as an item of a "More" menu. */
export type Action = {
  key: string;
  label: string;
  /** The accessible name, naming the task it acts on. */
  ariaLabel: string;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  /** Destroys data, such as deleting a task; drawn in the destructive style. */
  destructive?: boolean;
  /** Extra classes of the action drawn as a button, such as the colour of the status it leads to. */
  className?: string;
  /** Changes data, so it waits while the web app cannot reach the server (see `Button`). */
  changesData?: boolean;
};

/**
 * A "More" (`...`) button opening a menu of secondary actions, in the order given; `variant` and `className` style the button.
 * `open` and `onOpenChange` control the menu, for a caller that also opens it from elsewhere, such as a long-press.
 * On a phone the button is big enough to tap (44px square).
 */
export function MoreMenu({
  label,
  actions,
  variant,
  className,
  open,
  onOpenChange,
}: {
  label: string;
  actions: Action[];
  variant?: IconButtonProps["variant"];
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const m = useMessages();
  const state = useSyncExternalStore(subscribeReachability, reachability);
  const serverDown = state === "unreachable" || state === "retrying";
  return (
    <DropdownMenu
      alignment="end"
      isMenuOpen={open}
      onOpenChange={onOpenChange}
      renderTrigger={(trigger) => (
        <IconButton {...trigger} label={label} tooltip={m.app.moreActions} size="sm" variant={variant} className={cn("max-md:min-h-11 max-md:min-w-11", className)} icon={<Ellipsis />} />
      )}
    >
      {actions.map((action) => (
        <DropdownMenuItem
          key={action.key}
          aria-label={action.ariaLabel}
          // Menu items take no title, so the explanation (such as why Start waits) is described instead.
          aria-description={action.title}
          icon={action.icon}
          label={action.label}
          isDisabled={action.disabled || (action.changesData && serverDown)}
          variant={action.destructive ? "destructive" : "default"}
          onClick={action.onSelect}
        />
      ))}
    </DropdownMenu>
  );
}
