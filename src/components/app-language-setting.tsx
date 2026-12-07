import { useMutation, useQueryClient } from "@tanstack/react-query";
import { commands, type AppLanguage } from "@/lib/bindings";
import { appLanguageKey, useAppLanguage, useI18n } from "@/lib/i18n";

/**
 * The App language setting, which Settings > General and the account menu both edit: the language
 * of the app's screens on every device, kept on the server, with the languages offered (Korean and English), the one
 * checked (`null` until it is read), and `choose` to save one. Unset, the screens show English,
 * and the language they show is the one checked.
 */
export function useAppLanguageChoice() {
  const { locale, m } = useI18n();
  const queryClient = useQueryClient();
  const app = useAppLanguage();
  const save = useMutation({
    mutationFn: (language: AppLanguage) => commands.setAppLanguage(language),
    onSuccess: (saved) => queryClient.setQueryData(appLanguageKey, saved),
  });
  const options = [
    { value: "ko", label: m.settings.languageNames.Korean },
    { value: "en", label: m.settings.languageNames.English },
  ];
  return {
    options,
    value: app.data === undefined ? null : (app.data ?? locale),
    choose: (value: string) => {
      if (value === "en" || value === "ko") save.mutate(value);
    },
  };
}
