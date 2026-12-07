import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Selector } from "@astryxdesign/core/Selector";
import { Activity, Bell, ChevronDown, ChevronLeft, ChevronRight, CircleArrowUp, DatabaseBackup, Plug, ScrollText, SlidersHorizontal, Trash2, UserRound, Wrench, X } from "lucide-react";
import { AdvancedSettings } from "@/components/advanced-settings";
import { AiConnectionsPanel } from "@/components/ai-connections-panel";
import { useAppLanguageChoice } from "@/components/app-language-setting";
import { ArchivePanel } from "@/components/archive-panel";
import { BackupPanel, BackupStatusLabel } from "@/components/backup-panel";
import { DevicesPanel, DevicesStatus } from "@/components/devices-panel";
import { useDoriConfig, useDoriConnected, useDoriLanguageChoice } from "@/components/dori-config-panel";
import { DoriPanel } from "@/components/dori-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { NotificationsPanel, NotificationsStatus } from "@/components/notifications-panel";
import { Button, IconButton } from "@/components/button";
import { useServerDown } from "@/components/task-common";
import { ThemeToggle } from "@/components/theme-toggle";
import { Guidelines } from "@/components/workspace-guidelines";
import { commands } from "@/lib/bindings";
import { useGuidelines, useMcpServerInfo } from "@/lib/queries";
import { DORI_TIME_ZONE_KEY, type DoriConfigView } from "@/lib/dori-config";
import { displayTimeZoneKey, fill, useDisplayTimeZone, useI18n, useMessages } from "@/lib/i18n";
import { unwrap } from "@/lib/queries/command";
import { appInfoKey, doriConfigKey, updateCheckKey } from "@/lib/queries/keys";
import { en, type Messages } from "@/locales/en";
import { useCloseOnBack } from "@/lib/close-on-back";
import { keepFocusIn } from "@/lib/focus-trap";
import { useNarrow } from "@/lib/narrow";
import { serverText } from "@/lib/server-text";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";
import { platform } from "@/platform";
import { saveDoriConfig } from "@/web/dori-config";

export type SettingsSection =
  | "general"
  | "notifications"
  | "devices"
  | "connections"
  | "dori"
  | "guidelines"
  | "backups"
  | "trash"
  | "advanced";

type Section = {
  id: SettingsSection;
  icon: ReactNode;
  status?: ReactNode;
};

/** A run of sections under a heading; the Advanced run is collapsed in the list until opened. */
type Group = { id: keyof Messages["settings"]["groups"]; sections: Section[] };

const SECTIONS = {
  general: { id: "general", icon: <SlidersHorizontal /> },
  notifications: { id: "notifications", icon: <Bell />, status: <NotificationsStatus /> },
  devices: { id: "devices", icon: <UserRound />, status: <DevicesStatus /> },
  connections: { id: "connections", icon: <Plug /> },
  dori: { id: "dori", icon: <Activity /> },
  guidelines: { id: "guidelines", icon: <ScrollText /> },
  backups: { id: "backups", icon: <DatabaseBackup />, status: <BackupStatusLabel /> },
  trash: { id: "trash", icon: <Trash2 /> },
  advanced: { id: "advanced", icon: <Wrench /> },
} satisfies Record<string, Section>;

/**
 * The sections in three groups, most used first: My settings; Data; and Advanced, which holds the
 * connections, Dori's section only once the server has Dori (Advanced says how to turn it on once
 * it is known not to), the AI guidelines only once an agent is connected, and Advanced. My settings
 * holds General, which ends with the server's version, and Account & devices, which in the app
 * built for the relay also carries the toodo.dev account and its deletion.
 */
function groupsFor(doriConnected: boolean | null, agentConnected: boolean): Group[] {
  return [
    {
      id: "mine",
      sections: [SECTIONS.general, SECTIONS.notifications, SECTIONS.devices],
    },
    { id: "data", sections: [SECTIONS.backups, SECTIONS.trash] },
    {
      id: "advanced",
      sections: [
        SECTIONS.connections,
        ...(doriConnected ? [SECTIONS.dori] : []),
        ...(agentConnected ? [SECTIONS.guidelines] : []),
        SECTIONS.advanced,
      ],
    },
  ];
}

const sectionLabel = (id: SettingsSection, m: Messages) => m.settings.sections[id];

/**
 * Whether an AI agent reads the AI guidelines, which only agents read, through MCP: Dori is set up,
 * an agent has reached the MCP server, or guidelines were already written, so they stay reachable.
 */
function useAgentConnected(doriConnected: boolean | null) {
  const lastAgentAt = useMcpServerInfo().data?.lastAgentAt;
  const guidelines = useGuidelines(null).data;
  return doriConnected === true || lastAgentAt != null || (guidelines?.length ?? 0) > 0;
}

/** Whether a newer Toodo is published; the server asks the npm registry, so once in a while is enough. */
function useUpdateCheck() {
  return useQuery({ queryKey: updateCheckKey, queryFn: () => commands.checkUpdate(), staleTime: 6 * 60 * 60 * 1000 });
}

function GeneralSettings() {
  const m = useMessages();
  const language = useAppLanguageChoice();
  const doriLanguage = useDoriLanguageChoice();
  const serverDown = useServerDown();
  return (
    <section aria-label={m.settings.sections.general} className="break-words-keep flex flex-col gap-5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{m.settings.theme}</span>
        <ThemeToggle />
      </div>
      <Selector
        label={m.settings.appLanguage}
        options={language.options}
        value={language.value ?? undefined}
        isDisabled={language.value === null || serverDown}
        onChange={(value) => value !== undefined && language.choose(value)}
      />
      {doriLanguage && (
        <Selector
          label={m.settings.doriLanguage}
          options={doriLanguage.options}
          value={doriLanguage.value}
          isDisabled={!doriLanguage.editable || serverDown}
          onChange={(value) => value !== undefined && doriLanguage.choose(value)}
        />
      )}
      <DisplayTimeZoneField />
      <VersionSettings />
    </section>
  );
}

/**
 * The Date display time zone: the zone the app shows dates in on every device, a server setting.
 * While it is unset the app follows Dori's `displayTimeZone` (set before the server kept this
 * setting), so that is what shows then. A save goes to the server and, when Dori's config has the
 * key and lets the app edit it, to Dori too, so the times Dori writes match the app's.
 */
function DisplayTimeZoneField() {
  const m = useMessages();
  const queryClient = useQueryClient();
  const serverDown = useServerDown();
  const saved = useDisplayTimeZone();
  const dori = useDoriConfig().data?.entries.find((entry) => entry.key === DORI_TIME_ZONE_KEY);
  const save = useMutation({
    mutationFn: async (zone: string | null) => {
      const set = await unwrap(commands.setDisplayTimeZone(zone));
      queryClient.setQueryData(displayTimeZoneKey, set);
      if (dori?.access === "edit" && dori.value !== (set ?? "")) {
        const doriSaved = await saveDoriConfig({ key: DORI_TIME_ZONE_KEY, value: set ?? "" });
        queryClient.setQueryData<DoriConfigView>(doriConfigKey, doriSaved.view);
      }
      return set;
    },
  });
  const shown = saved.data ?? dori?.value ?? "";
  const zones = Intl.supportedValuesOf("timeZone");
  const options = [
    { value: "", label: m.settings.timeZoneUnset },
    ...(shown === "" || zones.includes(shown) ? zones : [...zones, shown]).map((zone) => ({ value: zone, label: zone.replaceAll("_", " ") })),
  ];
  return (
    <div className="flex flex-col gap-1">
      <Selector
        label={m.settings.displayTimeZone}
        description={m.settings.displayTimeZoneDescription}
        options={options}
        hasSearch
        searchPlaceholder={m.settings.timeZoneSearch}
        emptySearchText={m.settings.timeZoneNoMatches}
        value={shown}
        isDisabled={saved.data === undefined || save.isPending || serverDown}
        onChange={(value) => save.mutate(value || null)}
      />
      {save.error && <p role="alert" className="break-words text-destructive">{save.error.message}</p>}
    </div>
  );
}

/** The command that updates the Toodo server, run on the computer the server runs on. */
const UPDATE_COMMAND = "toodo update";

/** How long the copy button says it copied before it offers to copy again. */
const COPIED_MS = 2_000;

/** The update command with a button that copies it, as the Show command disclosure holds it. */
function UpdateCommand() {
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  function copy() {
    navigator.clipboard.writeText(UPDATE_COMMAND).then(
      () => setCopied(true),
      (failure: unknown) => console.error("Failed to copy the update command", failure),
    );
  }
  return (
    <div className="flex items-center gap-2 pt-2">
      <code className="min-w-0 flex-1 select-all rounded-md bg-muted px-2 py-1 font-mono text-xs">{UPDATE_COMMAND}</code>
      {/* A page served over plain HTTP has no clipboard: there the command is selected and copied by hand. */}
      {typeof navigator.clipboard?.writeText === "function" && (
        <Button size="sm" variant="secondary" label={copied ? m.settings.copiedCommand : m.settings.copyCommand} onClick={copy} />
      )}
    </div>
  );
}

/**
 * The version the server runs, at the foot of Settings > General. Once a newer one is out it says
 * so, with how the server gets it from the app this is (the web app, the desktop app, or the mobile
 * app) and the command folded away; otherwise that this is the latest one, or why the check failed.
 */
function VersionSettings() {
  const { locale, m } = useI18n();
  const appInfo = useQuery({ queryKey: appInfoKey, queryFn: () => commands.appInfo() });
  const update = useUpdateCheck().data;
  const instance = useMcpServerInfo().data?.instance;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{m.settings.version}</span>
        <span className="text-muted-foreground">{appInfo.data ? `v${appInfo.data.version}` : m.settings.connecting}</span>
      </div>
      {instance && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{m.settings.agentAccess.instance}</span>
          <code aria-label={m.settings.agentAccess.instance}>{instance}</code>
        </div>
      )}
      {update?.newer ? (
        <div className="flex flex-col gap-1">
          <p role="status" className="flex items-start gap-1.5 font-medium">
            <CircleArrowUp aria-hidden className={cn("mt-0.5 size-4 shrink-0", toneText.info)} />
            {m.settings.newVersion(`v${update.latest}`, update.channel)}
          </p>
          <p className="text-muted-foreground">
            {fill(m.settings.updateHow[platform.kind], {
              menu: <span className="font-medium text-foreground">{m.app.desktopShell.checkForUpdates}</span>,
            })}
          </p>
          <details>
            {/* Under a finger the folded line takes a 44px touch box without moving its neighbours; opened, the command below takes its lower part, where the Copy button's own touch band then reaches. */}
            <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.showCommand}</summary>
            <UpdateCommand />
          </details>
        </div>
      ) : (
        update && !update.error && <p className="text-muted-foreground">{m.settings.upToDate}</p>
      )}
      {update?.error && <p className="break-words text-muted-foreground">{m.settings.updateCheckFailed(serverText(update.error, m, locale))}</p>}
    </div>
  );
}

const tabId = (id: SettingsSection) => `settings-tab-${id}`;
const panelId = (id: SettingsSection) => `settings-panel-${id}`;

/**
 * The settings, as a modal dialog: a tab list at the left and the chosen section at the right
 * from `md` up; below it, the full screen with the list first and a section in its place once
 * chosen. Each opening starts at the list there, and at General from `md` up.
 *
 * It stays mounted while closed, so the sections keep their state and the tray's update check
 * still reaches it. The chosen section is its own state, so switching sections re-renders only
 * the dialog, not the app behind it with its timeline. Escape, a click beside it, and the close button close it; an inner form that
 * handles Escape itself goes first. Closing returns the focus to `returnFocus()`.
 */
export function SettingsDialog({
  open,
  openAt = null,
  onClose,
  onOpenChat,
  returnFocus,
}: {
  open: boolean;
  /** Where an opening starts; null starts at the list, or General from `md` up. */
  openAt?: SettingsSection | null;
  onClose: () => void;
  /** Closes Settings and opens the chat, for asking Dori. */
  onOpenChat: () => void;
  returnFocus: () => HTMLElement | null | undefined;
}) {
  const m = useMessages();
  const dialog = useRef<HTMLDivElement>(null);
  const contentHeading = useRef<HTMLHeadingElement>(null);
  // Null shows the list below `md`.
  const [section, setSection] = useState<SettingsSection | null>(null);
  // The Advanced group starts collapsed on each opening.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setSection(openAt);
      setAdvancedOpen(false);
    }
  }
  const doriConnected = useDoriConnected();
  const groups = groupsFor(doriConnected, useAgentConnected(doriConnected));
  const sections = groups.flatMap((group) => group.sections);
  // A section that went away (Dori's, once the server turns out to have none) or is not listed
  // (the AI guidelines while no agent is connected) shows General.
  const shown = sections.some((item) => item.id === section) ? (section ?? "general") : "general";
  // The Advanced group lists its sections while opened, and always while the shown one is its own.
  const expanded = (group: Group) => group.id !== "advanced" || advancedOpen || group.sections.some((item) => item.id === shown);
  const visible = groups.filter(expanded).flatMap((group) => group.sections);
  const close = useRef(onClose);
  close.current = onClose;
  const restore = useRef(returnFocus);
  restore.current = returnFocus;
  // Below `md` either the list or one section fills the screen.
  const narrow = useNarrow();
  // Back closes them, and below `md` it first returns from a section to the list.
  useCloseOnBack(open, onClose);
  useCloseOnBack(open && narrow && section !== null, () => setSection(null));

  useLayoutEffect(() => {
    if (!open) return;
    if (narrow && section !== null) contentHeading.current?.focus({ preventScroll: true });
    else document.getElementById(tabId(shown))?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && !dialog.current?.contains(active)) return;
      const back = restore.current();
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // An inner form or confirmation handles its own Escape first.
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        close.current();
      }
      if (event.key === "Tab") keepFocusIn(dialog.current, event);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  // Choosing a section or going back swaps the whole screen there, so the focus moves along.
  const choose = (id: SettingsSection) => {
    setSection(id);
    if (narrow) requestAnimationFrame(() => contentHeading.current?.focus({ preventScroll: true }));
  };
  const back = () => {
    setSection(null);
    requestAnimationFrame(() => document.getElementById(tabId(shown))?.focus({ preventScroll: true }));
  };

  const onTabKeyDown = (event: ReactKeyboardEvent) => {
    // Below md the list is a menu: an arrow key only moves focus from the tab that has it, because the
    // shown section is not the focused one and selecting would swap the list out from under the focus.
    const focused = visible.findIndex((item) => tabId(item.id) === document.activeElement?.id);
    const index = narrow && focused !== -1 ? focused : visible.findIndex((item) => item.id === shown);
    const next =
      event.key === "ArrowDown"
        ? (index + 1) % visible.length
        : event.key === "ArrowUp"
          ? (index - 1 + visible.length) % visible.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? visible.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    const id = visible[next].id;
    if (!narrow) setSection(id);
    document.getElementById(tabId(id))?.focus();
  };

  const current = sections.find((item) => item.id === shown) ?? sections[0];

  return (
    // They float centered over a translucent backdrop, and what was on screen, the chat too, stays in place behind it.
    <div hidden={!open} data-settings="" className="fixed inset-0 z-50">
      <div aria-hidden className="absolute inset-0 bg-black/40" onClick={() => onClose()} />
      <div
        ref={dialog}
        role="dialog"
        aria-modal
        aria-labelledby="settings-title"
        className={cn(
          "relative flex overflow-hidden bg-background text-foreground",
          "rounded-2xl border shadow-xl",
          // On a phone they fill most of the screen, leaving the backdrop in view around them.
          "max-md:absolute max-md:inset-x-3 max-md:top-[calc(env(safe-area-inset-top)+1.5rem)] max-md:bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] max-md:flex-col",
          "md:absolute md:top-1/2 md:left-1/2 md:h-[min(40rem,calc(100dvh-4rem))] md:w-[min(52rem,calc(100vw-4rem))] md:-translate-x-1/2 md:-translate-y-1/2",
        )}
      >
        <div
          className={cn(
            "flex min-h-0 flex-col gap-2 overflow-y-auto bg-sidebar p-3 text-sidebar-foreground md:w-72 md:shrink-0 md:border-r",
            "max-md:flex-1",
            section !== null && "max-md:hidden",
          )}
        >
          <div className="flex items-center gap-2 px-1">
            <h2 id="settings-title" className="text-lg font-semibold tracking-tight md:text-base">
              {m.settings.title}
            </h2>
            <IconButton
              variant="ghost"
              size="sm"
              // Fit a 44px touch box in the nav padding without relying on the measured band.
              className="ml-auto pointer-coarse:-my-2.5 pointer-coarse:-me-2.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 md:hidden"
              label={m.settings.close}
              icon={<X />}
              onClick={() => onClose()}
            />
          </div>
          <div role="tablist" aria-orientation="vertical" aria-label={m.settings.sectionsLabel} className="flex flex-col gap-0.5" onKeyDown={onTabKeyDown}>
            {groups.map((group) => (
              <Fragment key={group.id}>
                {group.id === "advanced" ? (
                  <button
                    type="button"
                    aria-expanded={expanded(group)}
                    onClick={() => setAdvancedOpen(!advancedOpen)}
                    className="mt-2 flex items-center gap-1 rounded-md px-2.5 py-1 text-left text-xs font-medium text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11 [&_svg]:size-3.5 [&_svg]:shrink-0"
                  >
                    <ChevronDown aria-hidden className={cn("transition-transform", !expanded(group) && "-rotate-90")} />
                    <span>{m.settings.groups[group.id]}</span>
                  </button>
                ) : (
                  <div role="presentation" className="px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground first:pt-0">
                    {m.settings.groups[group.id]}
                  </div>
                )}
                {expanded(group) && group.sections.map((item) => {
                  const selected = item.id === shown;
                  return (
                    <button
                      key={item.id}
                      id={tabId(item.id)}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={panelId(item.id)}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => choose(item.id)}
                      className={cn(
                        "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                        selected && "md:bg-secondary md:font-medium",
                      )}
                    >
                      {item.icon}
                      <span>{sectionLabel(item.id, m)}</span>
                      {item.status && <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground">{item.status}</span>}
                      <ChevronRight aria-hidden className={cn("md:hidden", !item.status && "ml-auto")} />
                    </button>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </div>
        <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", section === null && "max-md:hidden")}>
          <div className="flex shrink-0 items-center gap-1 border-b px-2 py-2 md:px-6 md:py-3">
            <IconButton
              variant="ghost"
              size="sm"
              // Fit a 44px touch box in the header row without growing it.
              className="pointer-coarse:-my-2.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 md:hidden"
              label={m.settings.back}
              icon={<ChevronLeft />}
              onClick={back}
            />
            <h3 ref={contentHeading} tabIndex={-1} className="text-base font-semibold outline-none">
              {sectionLabel(current.id, m)}
            </h3>
            <IconButton
              variant="ghost"
              size="sm"
              // Fit a 44px touch box in the header row without growing it.
              className="ml-auto pointer-coarse:-my-2.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              label={m.settings.close}
              tooltip={m.settings.closeTooltip}
              icon={<X />}
              onClick={() => onClose()}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:px-6">
            {sections.map((item) => (
              <div
                key={item.id}
                id={panelId(item.id)}
                role="tabpanel"
                className="break-words-keep"
                aria-labelledby={tabId(item.id)}
                hidden={item.id !== shown}
              >
                <ErrorBoundary label={`the ${en.settings.sections[item.id]} settings`}>
                  {item.id === "general" ? (
                    <GeneralSettings />
                  ) : item.id === "notifications" ? (
                    <NotificationsPanel />
                  ) : item.id === "devices" ? (
                    <DevicesPanel active={open && shown === "devices"} />
                  ) : item.id === "connections" ? (
                    <AiConnectionsPanel />
                  ) : item.id === "dori" ? (
                    <DoriPanel active={open && shown === "dori"} onOpenChat={onOpenChat} />
                  ) : item.id === "guidelines" ? (
                    <Guidelines scope="global" />
                  ) : item.id === "backups" ? (
                    <BackupPanel />
                  ) : item.id === "trash" ? (
                    <ArchivePanel />
                  ) : (
                    <AdvancedSettings />
                  )}
                </ErrorBoundary>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
