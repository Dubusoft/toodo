import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useDoriConnected } from "@/components/dori-config-panel";
import { commands, type AppLanguage } from "@/lib/bindings";
import { appLanguageKey, useAppLanguage, useMessages } from "@/lib/i18n";

const UNSET = "";

/**
 * The App language setting, which the account menu edits: the language of the app's screens on
 * every device, kept on the server, with the languages offered, the one saved (`null` until it is
 * read), and `choose` to save one. Unset, the screens follow Dori's language.
 */
export function useAppLanguageChoice() {
  const m = useMessages();
  const queryClient = useQueryClient();
  const app = useAppLanguage();
  const doriConnected = useDoriConnected();
  const save = useMutation({
    mutationFn: (language: AppLanguage | null) => commands.setAppLanguage(language),
    onSuccess: (saved) => queryClient.setQueryData(appLanguageKey, saved),
  });
  const options = [
    { value: UNSET, label: doriConnected ? m.settings.appLanguageFollowsDori : m.settings.appLanguageUnset },
    { value: "en", label: m.settings.languageNames.English },
    { value: "ko", label: m.settings.languageNames.Korean },
  ];
  return {
    options,
    value: app.data === undefined ? null : (app.data ?? UNSET),
    choose: (value: string) => save.mutate(value === "en" || value === "ko" ? value : null),
  };
}
