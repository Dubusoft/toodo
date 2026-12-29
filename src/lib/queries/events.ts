import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { events } from "@/lib/bindings";
import { appLanguageKey, useMessages } from "@/lib/i18n";
import { notify, taskStatusAlerts } from "@/lib/task-alerts";
import { platform } from "@/platform";
import { clientId } from "@/web/client-id";
import { clearSettledNotifications } from "@/web/push";
import { queryKeys } from "./keys";
import { watchUnreadChat } from "./chat";
import { invalidateTasks } from "./archive";
import { cachedTasks } from "./tasks";

/**
 * Applies the task, workspace, chat, recap summary, and App language changes the server reports
 * while the app is mounted, so a change made on another device or by an agent shows here too. A change to the chat,
 * and coming back to the app, also clear the notifications of decisions that are over.
 */
export function useServerEvents() {
  const queryClient = useQueryClient();
  const m = useMessages();
  useEffect(() => watchUnreadChat(queryClient), [queryClient]);
  useEffect(() => platform.onResume(() => void clearSettledNotifications()), []);
  useEffect(() => {
    const subscriptions = [
      events.tasksChanged.listen(async ({ payload }) => {
        // The change this app made itself loads the tasks again once it is answered; loading them here too would
        // ask for everything twice.
        if (payload.client === clientId) return;
        const previous = cachedTasks(queryClient);
        await invalidateTasks(queryClient);
        // What the user changed in another app is no news to them, and the app being in focus means they already see
        // the change on the task.
        if (payload.client !== undefined || previous === undefined || document.hasFocus()) {
          return;
        }
        const next = cachedTasks(queryClient) ?? [];
        notify(taskStatusAlerts(previous, next, m)).catch((error: unknown) =>
          console.error("toodo: failed to show status notifications", error),
        );
      }),
      events.workspacesChanged.listen(({ payload }) => {
        // As with the tasks, this app loads the workspaces again after its own change without the event.
        if (payload?.client === clientId) return;
        return queryClient.invalidateQueries({ queryKey: queryKeys.workspaces, exact: true });
      }),
      events.chatChanged.listen(() => {
        void clearSettledNotifications();
        return queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      }),
      events.appLanguageChanged.listen((event) => queryClient.setQueryData(appLanguageKey, event.payload)),
      // An agent saved the summary of a period, or the lead was asked for one.
      events.reviewSummaryChanged.listen(() =>
        queryClient.invalidateQueries({ queryKey: queryKeys.reviewSummaries }),
      ),
    ];
    return () => {
      for (const subscription of subscriptions) {
        void subscription.then((unlisten) => unlisten());
      }
    };
  }, [queryClient, m]);
}
