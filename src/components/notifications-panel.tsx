import { useEffect, useRef, useState } from "react";
import { useI18n, useMessages } from "@/lib/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Switch } from "@astryxdesign/core/Switch";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { serverText } from "@/lib/server-text";
import { formatFull, formatWhen } from "@/lib/timeline";
import { platform } from "@/platform";
import {
  askPermission,
  clearSettledNotifications,
  disablePush,
  enablePush,
  getPushState,
  promptPushAfterSignIn,
  pushSupport,
  saveSettings,
  sendTest,
  type PushFailure,
  type PushSettings,
  type DeviceSubscription,
  type PushState,
  PushSetupError,
} from "@/web/push";
import { forgetToken, isSignedIn, subscribeToken } from "@/web/session";

const pushKey = ["push"];

/** What the chat choices save: all chat messages include the important ones, so "all" turns both on. */
const chatSettings = {
  all: { messages: true, important: true },
  important: { messages: false, important: true },
  off: { messages: false, important: false },
} as const satisfies Record<string, Pick<PushSettings, "messages" | "important">>;

type ChatChoice = keyof typeof chatSettings;

const chatChoices = Object.keys(chatSettings) as ChatChoice[];

function chatChoiceOf({ messages, important }: PushSettings): ChatChoice {
  return messages ? "all" : important ? "important" : "off";
}

/** The task settings, each one notification the server decides to send. */
const taskKeys = ["started", "completion", "finished"] as const satisfies readonly (keyof PushSettings)[];

/** A failure in an alert; a setup failure keeps its internal cause behind a disclosure. */
function ErrorAlert({ error, text }: { error: Error; text: string }) {
  const t = useMessages().settings.pushPanel;
  return (
    <>
      <p role="alert" className="break-words text-destructive">
        {breakAtHyphens(text)}
      </p>
      {error instanceof PushSetupError && (
        <details>
          <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-1 pointer-coarse:py-3">{t.details}</summary>
          <p className="break-words text-muted-foreground">{breakAtHyphens(error.detail)}</p>
        </details>
      )}
    </>
  );
}

/** Why notifications stopped reaching this device, and what to try. */
function LastFailure({ failure }: { failure: PushFailure }) {
  const { locale, m } = useI18n();
  const t = m.settings.pushPanel;
  return (
    <div role="note" aria-label={t.deliveryNote} className="flex flex-col gap-0.5 rounded-md border border-destructive/40 p-2">
      <p className="font-medium">{t.notDelivered}</p>
      <p className="break-words text-muted-foreground">
        <time dateTime={new Date(failure.at * 1000).toISOString()} title={formatFull(failure.at, locale)}>
          {formatWhen(failure.at, undefined, locale, m)}
        </time>
        : {serverText(failure.message, m, locale)}
      </p>
      <p className="text-muted-foreground">
        {t.retryHelp}
      </p>
    </div>
  );
}

function PushControls({ state }: { state: PushState }) {
  const { locale, m } = useI18n();
  const t = m.settings.pushPanel;
  const queryClient = useQueryClient();
  const show = (subscription: DeviceSubscription | null) =>
    queryClient.setQueryData<PushState>(pushKey, (current) => current && { ...current, subscription });
  // A refused permission or a lost subscription changes what the panel offers.
  const recheck = () => queryClient.invalidateQueries({ queryKey: pushKey });
  const enable = useMutation({
    mutationFn: (permission: Promise<NotificationPermission>) =>
      enablePush(permission, state.publicKey, t).catch((error: unknown) => {
        throw error instanceof DOMException ? new PushSetupError(t.enableFailed, error.message) : error;
      }),
    onSuccess: show,
    onError: recheck,
  });
  const disable = useMutation({ mutationFn: disablePush, onSuccess: () => show(null), onError: recheck });
  const save = useMutation({ mutationFn: (settings: PushSettings) => saveSettings(settings, t), onSuccess: show });
  // A test notification records its outcome as the device's last delivery failure or clears it.
  const test = useMutation({ mutationFn: () => sendTest(t), onSettled: recheck });
  // Only the outcome of the latest action shows.
  const latest = [enable, disable, save, test].reduce((last, mutation) =>
    mutation.submittedAt > last.submittedAt ? mutation : last,
  );
  // Browsers only ask for permission while a click is handled, so the change asks first.
  const toggle = (on: boolean) => (on ? enable.mutate(askPermission()) : disable.mutate());
  const { subscription } = state;
  // While a change saves, the boxes already show it.
  const settings = (save.isPending ? save.variables : undefined) ?? subscription?.settings;

  const blocked = !subscription && state.permission === "denied";

  return (
    <>
      {state.device && (
        <Switch
          label={t.switchLabel}
          value={!!subscription}
          isDisabled={enable.isPending || disable.isPending || blocked}
          onChange={toggle}
        />
      )}
      {subscription && settings ? (
        <>
          {subscription.lastFailure && <LastFailure failure={subscription.lastFailure} />}
          <RadioList
            label={t.sections.chat}
            value={chatChoiceOf(settings)}
            isDisabled={save.isPending}
            onChange={(choice) => save.mutate({ ...settings, ...chatSettings[choice as ChatChoice] })}
          >
            {chatChoices.map((choice) => (
              <RadioListItem
                key={choice}
                value={choice}
                label={t.chatChoices[choice].label}
                description={t.chatChoices[choice].description}
              />
            ))}
          </RadioList>
          <details>
            <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-1 pointer-coarse:py-3">{t.more}</summary>
            <fieldset className="flex flex-col gap-1 pt-2">
              <legend className="mb-1 font-semibold">{t.sections.tasks}</legend>
              {taskKeys.map((key) => (
                <CheckboxInput
                  key={key}
                  label={t.options[key].label}
                  description={t.options[key].description}
                  className="[&_label]:font-normal"
                  value={settings[key]}
                  isDisabled={save.isPending}
                  onChange={(checked) => save.mutate({ ...settings, [key]: checked })}
                />
              ))}
            </fieldset>
          </details>
          <Button
            changesData
            size="sm"
            variant="ghost"
            className="self-start text-muted-foreground underline"
            label={t.test}
            isDisabled={test.isPending}
            onClick={() => test.mutate()}
          />
        </>
      ) : !state.device ? (
        <>
          <p>{m.app.serverText.pushNeedsDevice}</p>
          <Button size="sm" variant="primary" className="self-start max-md:min-h-11" label={t.signInAgain} onClick={forgetToken}>
            {t.signInAgain}
          </Button>
        </>
      ) : (
        blocked && <p>{platform.kind === "web" ? t.blockedLock : t.blockedHelp}</p>
      )}
      {latest === test && test.isSuccess && (
        <p role="status" className="text-muted-foreground">
          {t.sent}
        </p>
      )}
      {latest.error && <ErrorAlert error={latest.error} text={serverText(latest.error.message, m, locale)} />}
    </>
  );
}

/**
 * Once the session is signed in, on mount, which covers people signed in before, and on each sign-in after: sets up the
 * mobile app's notifications (see `promptPushAfterSignIn`), whose outcome the Notifications settings then show, and
 * takes the notifications of decisions that are over out of the tray.
 */
export function usePushPromptAfterSignIn() {
  const queryClient = useQueryClient();
  const t = useMessages().settings.pushPanel;
  // A change of language is no reason to ask again.
  const messages = useRef(t);
  useEffect(() => {
    messages.current = t;
  }, [t]);
  useEffect(() => {
    const prompt = () => {
      if (!isSignedIn()) return;
      void promptPushAfterSignIn(messages.current).then(() => {
        // Only now: iOS lets the app read its tray once it has registered for pushes.
        void clearSettledNotifications();
        return queryClient.invalidateQueries({ queryKey: pushKey });
      });
    };
    prompt();
    return subscribeToken(prompt);
  }, [queryClient]);
}

function usePushState() {
  const m = useMessages();
  const t = m.settings.pushPanel;
  // Whether the browser can get pushes does not change while the page is open.
  const [support] = useState(pushSupport);
  const state = useQuery({ queryKey: pushKey, queryFn: () => getPushState(t), enabled: support === "supported" });
  return { support, state };
}

/** Whether notifications are on for this device, shown next to the Notifications settings once known. */
export function NotificationsStatus() {
  const m = useMessages();
  const t = m.settings.pushPanel;
  const { state } = usePushState();
  return state.data ? <>{state.data.subscription ? t.status.on : state.data.permission === "denied" ? t.status.blocked : t.status.off}</> : null;
}

export function NotificationsPanel() {
  const m = useMessages();
  const t = m.settings.pushPanel;
  const { support, state } = usePushState();

  return (
    <section aria-label={m.settings.sections.notifications} className="break-words-keep flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        {support !== "supported" ? t.unavailable[support] : platform.kind === "tauri" ? t.supportedDesktop : t.supported}
      </p>
      {state.isLoading && <p className="text-muted-foreground">{t.checking}</p>}
      {state.error && <ErrorAlert error={state.error} text={state.error.message} />}
      {state.data && <PushControls state={state.data} />}
    </section>
  );
}
