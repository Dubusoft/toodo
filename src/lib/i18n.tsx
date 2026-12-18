// The web app's UI language. The App language setting, kept on the server for every device,
// picks it; until it is set the screens follow the browser's language: Korean for a Korean
// browser, English for any other. Dori's language (`ownerLanguage`) never decides it. The
// catalogs live in `src/locales/<locale>/`, one module per area; a key the Korean catalog lacks
// shows its English text.
import { createContext, Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import koKR from "@astryxdesign/core/locales/ko-KR.generated.js";
import { useQuery } from "@tanstack/react-query";
import { en, type Messages } from "@/locales/en";
import { ko } from "@/locales/ko";
import { commands, type AppLanguage } from "@/lib/bindings";
import { DORI_TIME_ZONE_KEY } from "@/lib/dori-config";
import { unwrap } from "@/lib/queries/command";
import { doriConfigKey } from "@/lib/queries/keys";
import { setDisplayTimeZone } from "@/lib/timeline";
import { platform } from "@/platform";
import { fetchDoriConfig } from "@/web/dori-config";

export type Locale = AppLanguage;

/** A partial catalog: each area may leave out keys, which then show in English. */
export type Catalog = { readonly [Area in keyof Messages]?: Partial<Messages[Area]> };

const catalogs: Record<Locale, Catalog> = { en, ko };

/** The messages of `locale`, each missing key filled with its English text. */
export function messagesFor(locale: Locale): Messages {
  const catalog = catalogs[locale];
  if (catalog === en) return en;
  const merged = {} as Record<keyof Messages, unknown>;
  for (const area of Object.keys(en) as (keyof Messages)[]) merged[area] = { ...en[area], ...catalog[area] };
  return merged as Messages;
}

/**
 * A message with elements in it: each `{name}` in `text` is replaced by `values[name]`, so a
 * catalog keeps whole sentences, and a language orders their parts as it needs.
 */
export function fill(text: string, values: Readonly<Record<string, ReactNode>>): ReactNode {
  return text.split(/\{(\w+)\}/).map((part, index) => (
    <Fragment key={index}>{index % 2 === 1 ? (values[part] ?? `{${part}}`) : part}</Fragment>
  ));
}

const STORAGE_KEY = "toodo-locale";

/** The browser's language: Korean when its primary subtag is `ko` (`ko`, `ko-KR`), English otherwise or when it is unknown. */
function browserLocale(): Locale {
  const language: unknown = typeof navigator === "undefined" ? undefined : navigator.language;
  return typeof language === "string" && language.split("-")[0].toLowerCase() === "ko" ? "ko" : "en";
}

/** The language this browser last showed, which a chosen App language keeps; without one (or with one no longer offered), the browser's. */
function storedLocale(): Locale {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Private mode without storage: the browser's language.
  }
  return stored === "en" || stored === "ko" ? stored : browserLocale();
}

/** The messages of the UI language, for text built outside React, such as browser notifications. */
export function currentMessages(): Messages {
  return messagesFor(storedLocale());
}

type I18n = {
  locale: Locale;
  messages: Messages;
  /** The time zone dates are shown in, so that a change shows every date again in it; null is this device's. */
  timeZone: string | null;
  setLocale: (locale: Locale) => void;
  setTimeZone: (zone: string | null) => void;
};

// Without a provider (as in component tests) the app is in English, in this device's time zone.
const I18nContext = createContext<I18n>({ locale: "en", messages: en, timeZone: null, setLocale: () => {}, setTimeZone: () => {} });

/**
 * Holds the UI language. It starts with the one this browser last used, so a reload does not
 * flash English, until the language setting is read (`useLocaleFromSettings`).
 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(storedLocale);
  const [timeZone, setTimeZoneState] = useState<string | null>(null);
  const value = useMemo<I18n>(
    () => ({
      locale,
      messages: messagesFor(locale),
      timeZone,
      setTimeZone: (zone) => {
        setDisplayTimeZone(zone);
        setTimeZoneState(zone);
      },
      setLocale: (next) => {
        setLocaleState(next);
        try {
          localStorage.setItem(STORAGE_KEY, next);
        } catch {
          // Private mode without storage: the language still applies until the next reload.
        }
      },
    }),
    [locale, timeZone],
  );
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  // The desktop shell shows its tray and update texts in this language, before sign-in too.
  useEffect(() => {
    platform.setShellTexts(value.messages.app.desktopShell).catch((error: unknown) => {
      console.error("Toodo: could not send the desktop shell its texts", error);
    });
  }, [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** The shown messages, and the locale for dates and numbers (`Intl`, `toLocaleString`). */
export function useI18n(): { locale: Locale; m: Messages } {
  const { locale, messages } = useContext(I18nContext);
  return { locale, m: messages };
}

export function useMessages(): Messages {
  return useContext(I18nContext).messages;
}

const astryxMessages = { "ko-KR": koKR };

/**
 * Gives the Astryx components below it their built-in strings in the app's language: the Korean catalog on Korean
 * screens, English otherwise. `overrides` are strings of this app that replace single Astryx keys. An Astryx
 * `InternationalizationProvider` replaces the context of its parent instead of merging with it, so the app wraps
 * itself in this once and every nested use must go through it again, carrying the catalog with its overrides.
 * Callers pass a stable overrides object, such as a catalog section like `m.chat.astryx`.
 */
export function AstryxI18n({
  overrides,
  children,
}: {
  overrides?: Record<string, string>;
  children: ReactNode;
}) {
  const { locale } = useI18n();
  const tag = locale === "ko" ? "ko-KR" : locale;
  const localizedOverrides = useMemo(() => (overrides ? { [tag]: overrides } : undefined), [tag, overrides]);
  return (
    <InternationalizationProvider
      locale={tag}
      messages={astryxMessages}
      overrides={localizedOverrides}
    >
      {children}
    </InternationalizationProvider>
  );
}

/** The query of Dori's secrets, which the Settings page lists and changes. */
export const doriSecretsKey = ["dori-secrets"];

/** The query of the App language setting, shared with the Settings page that edits it. */
export const appLanguageKey = ["app-language"];

/** The App language setting: the language set, null while none is set, undefined until known. */
export function useAppLanguage() {
  return useQuery({ queryKey: appLanguageKey, queryFn: () => commands.getAppLanguage(), retry: false });
}

/** The query of the Date display time zone setting, shared with Settings > General that edits it. */
export const displayTimeZoneKey = ["display-time-zone"];

/** The Date display time zone setting: the IANA zone set, null while none is set, undefined until known. */
export function useDisplayTimeZone() {
  return useQuery({ queryKey: displayTimeZoneKey, queryFn: () => unwrap(commands.getDisplayTimeZone()), retry: false });
}

/**
 * Follows the language and time zone settings: reads them once signed in and again whenever the
 * Settings page saves or refetches them. The App language wins; while it is unset (or the server
 * is older than it) the app follows the browser's language, whatever Dori's language is. Dates
 * follow the Date display time zone; while it is unset (or the server is older than it) they
 * follow Dori's `displayTimeZone`, which installs set before the server kept the setting, and
 * without that this device's time zone.
 */
export function useLocaleFromSettings(): void {
  const { setLocale, setTimeZone } = useContext(I18nContext);
  const app = useAppLanguage();
  const display = useDisplayTimeZone();
  const config = useQuery({ queryKey: doriConfigKey, queryFn: fetchDoriConfig, retry: false, staleTime: Infinity });
  const chosen = app.isError ? null : app.data;
  const saved = display.isError ? null : display.data;
  const dori = config.isPending ? undefined : config.data?.entries.find((entry) => entry.key === DORI_TIME_ZONE_KEY)?.value || null;
  const timeZone = saved === undefined ? undefined : (saved ?? dori);
  useEffect(() => {
    if (chosen) setLocale(chosen);
    else if (chosen === null) setLocale(browserLocale());
  }, [chosen]);
  useEffect(() => {
    if (timeZone !== undefined) setTimeZone(timeZone);
  }, [timeZone]);
}
