import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { events } from "@/lib/bindings";
import { appLanguageKey, useMessages } from "@/lib/i18n";
import { notify, taskStatusAlerts } from "@/lib/task-alerts";
import { platform } from "@/platform";
import { clearSettledNotifications } from "@/web/push";
import { queryKeys } from "./keys";
import { watchUnreadChat } from "./chat";
import { invalidateTasks } from "./archive";
import { invalidateGuidelines } from "./workspaces";
import { cachedTasks } from "./tasks";

/**
 * Applies the task, workspace, guideline, chat, and App language changes the server reports
 * while the app is mounted, so a change made on another device or by an agent shows here too. A change to the chat or
 * the sticky notes, and coming back to the app, also clear the notifications of decisions that are over.
 */
export function useServerEvents() {
  const queryClient = useQueryClient();
  const m = useMessages();
  useEffect(() => watchUnreadChat(queryClient), [queryClient]);
  useEffect(() => platform.onResume(() => void clearSettledNotifications()), []);
  useEffect(() => {
    const subscriptions = [
      events.tasksChanged.listen(async () => {
        const previous = cachedTasks(queryClient);
        await invalidateTasks(queryClient);
        // The app being in focus means the user already sees the change on the task.
        if (previous === undefined || document.hasFocus()) {
          return;
        }
        const next = cachedTasks(queryClient) ?? [];
        notify(taskStatusAlerts(previous, next, m)).catch((error: unknown) =>
          console.error("toodo: failed to show status notifications", error),
        );
      }),
      events.workspacesChanged.listen(() =>
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces, exact: true }),
      ),
      events.guidelinesChanged.listen((event) => invalidateGuidelines(queryClient, event.payload.workspaceId)),
      events.chatChanged.listen(() => {
        void clearSettledNotifications();
        return queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      }),
      events.stickyNotesChanged.listen(() => {
        void clearSettledNotifications();
        return queryClient.invalidateQueries({ queryKey: queryKeys.stickyNotes });
      }),
      events.appLanguageChanged.listen((event) => queryClient.setQueryData(appLanguageKey, event.payload)),
    ];
    return () => {
      for (const subscription of subscriptions) {
        void subscription.then((unlisten) => unlisten());
      }
    };
  }, [queryClient, m]);
}
