import { useCallback, useState, useSyncExternalStore, type Ref } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import {
  DropdownMenu,
  DropdownMenuDivider,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSubMenu,
  type DropdownMenuTriggerProps,
} from "@astryxdesign/core/DropdownMenu";
import { Item } from "@astryxdesign/core/Item";
import { Gauge, Languages, LogOut, Settings } from "lucide-react";
import { useAppLanguageChoice } from "@/components/app-language-setting";
import { BackupStatusLabel } from "@/components/backup-panel";
import { useDoriLanguageChoice } from "@/components/dori-config-panel";
import { Quota } from "@/components/supervisor-status-panel";
import { useServerDown } from "@/components/task-common";
import { ThemeToggle } from "@/components/theme-toggle";
import { AstryxI18n, useI18n, useMessages } from "@/lib/i18n";
import { useBackupStatus } from "@/lib/queries";
import { devicesKey } from "@/lib/queries/keys";
import { listDevices, localizeDeviceLabel, signOutThisDevice } from "@/web/devices";
import { useSupervisorNotice } from "@/web/host-status";
import { useRemoteAccess } from "@/web/remote-access";
import { forgetToken } from "@/web/session";
import { useSupervisorStatus } from "@/web/supervisor-status";

const WIDE_QUERY = "(min-width: 768px)";

/** Whether the screen is phone-width, below the md breakpoint; a browser without matchMedia counts as wide. */
function usePhone() {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia?.(WIDE_QUERY);
      query?.addEventListener("change", notify);
      return () => query?.removeEventListener("change", notify);
    },
    () => window.matchMedia?.(WIDE_QUERY).matches === false,
  );
}

/** The title of a drilled-in submenu, in the small text of the root menu's header, which it replaces. */
function SubMenuHeader({ title }: { title: string }) {
  return <div className="px-2 pt-2 pb-1 text-xs font-medium">{title}</div>;
}

/** Who is signed in here: the toodo.dev handle once this machine has one, and this browser's device name. */
function useAccount() {
  const m = useMessages();
  const remote = useRemoteAccess(true);
  const devices = useQuery({ queryKey: devicesKey, queryFn: listDevices });
  const handle = remote.data && "handle" in remote.data ? remote.data.handle : null;
  const label = devices.data?.find((entry) => entry.current)?.label;
  const device = label === undefined ? null : localizeDeviceLabel(label, m);
  return { name: handle ?? device ?? m.app.account.fallbackName, device: handle === null ? null : device };
}

/**
 * One ref for the menu's trigger and the caller's. It stays the same between renders, so the
 * trigger is never detached for a moment while Settings, closing, return the focus to it.
 */
function useTriggerRef(menu: (element: HTMLElement | null) => void, caller: Ref<HTMLButtonElement>) {
  return useCallback(
    (element: HTMLButtonElement | null) => {
      menu(element);
      if (typeof caller === "function") caller(element);
      else if (caller) caller.current = element;
    },
    [menu, caller],
  );
}

/** Dori's usage of its AI accounts, the same as Settings > Dori shows, following the supervisor's snapshots while it is shown. */
function UsageDialog({ onClose }: { onClose: () => void }) {
  const { m } = useI18n();
  const { snapshot, error } = useSupervisorStatus(true);
  const notice = useSupervisorNotice(true);
  const problem = notice?.message ?? (snapshot === null ? error : null);
  const dialog = (
    // Its close button, the only visible way out, is big enough to tap on a phone. It bleeds 6px above and below,
    // so the header keeps the height its title is centred in.
    <Dialog
      isOpen
      onOpenChange={(isOpen) => !isOpen && onClose()}
      width={560}
      className="max-md:[&_.astryx-dialog-header-end-content_button]:-my-1.5 max-md:[&_.astryx-dialog-header-end-content_button]:min-h-11 max-md:[&_.astryx-dialog-header-end-content_button]:min-w-11"
    >
      <DialogHeader title={m.app.account.usage} onOpenChange={(isOpen) => !isOpen && onClose()} />
      {/* The dialog keeps to the screen's height, so the accounts scroll inside it rather than run off its foot. */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain py-4 text-sm">
        <p className="break-words-keep text-muted-foreground">{m.settings.doriPanel.usageIntro}</p>
        {problem !== null ? (
          <p role="alert" className="break-words-keep text-destructive">
            {problem}
          </p>
        ) : snapshot === null ? (
          <p className="text-muted-foreground">{m.settings.supervisorPanel.waiting}</p>
        ) : (
          <Quota quota={snapshot.quota} />
        )}
      </div>
    </Dialog>
  );
  return (
    <AstryxI18n overrides={{ "@astryx.dialog.close": m.common.close }}>
      {dialog}
    </AstryxI18n>
  );
}

/** The row that opens the account menu: this account's avatar and name, and a failed backup. */
function AccountButton({
  trigger,
  triggerRef,
  account,
}: {
  trigger: DropdownMenuTriggerProps;
  triggerRef: Ref<HTMLButtonElement>;
  account: ReturnType<typeof useAccount>;
}) {
  const m = useMessages();
  const backupFailed = Boolean(useBackupStatus().data?.lastFailure);
  return (
    <button
      {...trigger}
      ref={useTriggerRef(trigger.ref, triggerRef)}
      type="button"
      aria-label={[m.app.account.button(account.name), backupFailed && m.settings.backupPanel.failed].filter(Boolean).join(", ")}
      className="mt-auto shrink-0 rounded-md text-left outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-sidebar-accent max-md:min-h-11"
    >
      <Item
        as="span"
        density="compact"
        startContent={<Avatar name={account.name} size="sm" tooltip={false} />}
        label={account.name}
        labelLines={1}
        description={account.device ?? undefined}
        descriptionLines={1}
        endContent={
          <span className="text-xs">
            <BackupStatusLabel />
          </span>
        }
      />
    </button>
  );
}

/**
 * The account row at the foot of the sidebar: who is signed in, opening a menu of the theme, one Language
 * submenu for the languages of the app's screens and of Dori, Settings, Dori's usage, and logging this browser out.
 * Settings > General offers the theme and both languages too, and Settings > Dori the usage; this
 * menu is the shortcut.
 */
export function AccountMenu({ onOpenSettings, triggerRef }: { onOpenSettings: () => void; triggerRef: Ref<HTMLButtonElement> }) {
  const m = useMessages();
  const t = m.app.account;
  const account = useAccount();
  const language = useAppLanguageChoice();
  const agentLanguage = useDoriLanguageChoice();
  const serverDown = useServerDown();
  const phone = usePhone();
  // The Agent language waits for the App language to be read too: its first change sets the App language when unset.
  const languagesDisabled = language.value === null || serverDown;
  const [usageOpen, setUsageOpen] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const signOut = useMutation({ mutationFn: signOutThisDevice, onSuccess: forgetToken });
  return (
    <>
      {/* A drilled-in language names itself in its header, so its Back row needs no "to <menu>", which would read
          the trigger's name ("Account: <name>"); and it says Back in the app's language. */}
      <AstryxI18n overrides={{ "@astryx.dropdownMenu.backTo": m.app.back }}>
        <DropdownMenu
          placement="above"
          menuWidth={232}
          // Under a finger its rows are 44px tall, past Astryx's default 300px cap, which would scroll Log out
          // out of view.
          menuMaxHeight={480}
          header={
            <div className="flex flex-col gap-2 px-2 pt-2 pb-1 text-xs">
              <div className="flex flex-col">
                <span className="truncate font-medium">{account.name}</span>
                {account.device !== null && <span className="truncate text-muted-foreground">{t.thisBrowser(account.device)}</span>}
              </div>
              {/* The theme is a control rather than a row, so it sits above the rows, next to Language. */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{m.settings.theme}</span>
                <ThemeToggle />
              </div>
            </div>
          }
          renderTrigger={(trigger) => <AccountButton trigger={trigger} triggerRef={triggerRef} account={account} />}
        >
          {/* One Language submenu holds the screens' language (App) and, on a server with Dori, the one Dori
              writes to the owner in (Agent), each under a visible group title. Beside the menu a flyout fits, but
              on a phone only about 130px remain to its right, so a wide one slid over the menu and cut its rows.
              There it drills in and replaces the whole menu, with a Back row. Its header, the submenu's title,
              makes the menu's own header (the account and the theme) step aside, so the choices do not sit under
              the theme as if it were part of them. */}
          <DropdownMenuSubMenu
            icon={<Languages />}
            label={m.settings.language}
            presentation={phone ? "drill-in" : "flyout"}
            header={phone ? <SubMenuHeader title={m.settings.language} /> : undefined}
            isDisabled={languagesDisabled}
          >
            <DropdownMenuGroup title={m.settings.appLanguage}>
              <DropdownMenuRadioGroup label={m.settings.appLanguage} value={language.value ?? undefined} onChange={language.choose}>
                {language.options.map((option) => (
                  <DropdownMenuRadioItem key={option.value} value={option.value} label={option.label} />
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            {agentLanguage && (
              <>
                <DropdownMenuDivider />
                <DropdownMenuGroup title={m.settings.agentLanguage}>
                  <DropdownMenuRadioGroup label={m.settings.agentLanguage} value={agentLanguage.value} onChange={agentLanguage.choose}>
                    {agentLanguage.options.map((option) => (
                      <DropdownMenuRadioItem key={option.value} value={option.value} label={option.label} isDisabled={!agentLanguage.editable} />
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </>
            )}
          </DropdownMenuSubMenu>
          <DropdownMenuItem icon={<Settings />} label={m.settings.title} onClick={onOpenSettings} />
          <DropdownMenuItem icon={<Gauge />} label={t.usage} onClick={() => setUsageOpen(true)} />
          <DropdownMenuDivider />
          <DropdownMenuItem icon={<LogOut />} label={t.signOut} isDisabled={serverDown} onClick={() => setConfirmingSignOut(true)} />
        </DropdownMenu>
      </AstryxI18n>
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {usageOpen && <UsageDialog onClose={() => setUsageOpen(false)} />}
      {/* On a phone the two actions stack, so each keeps a 44px target under a finger. */}
      {confirmingSignOut && (
        <AlertDialog
          className="max-md:[&_button]:min-h-11"
          isOpen
          onOpenChange={(isOpen) => !signOut.isPending && setConfirmingSignOut(isOpen)}
          title={t.signOutTitle}
          description={signOut.error?.message ?? m.settings.devicesPanel.revokeCurrent}
          actionLabel={t.signOut}
          cancelLabel={m.common.cancel}
          isActionLoading={signOut.isPending}
          onAction={() => signOut.mutate()}
        />
      )}
    </>
  );
}
