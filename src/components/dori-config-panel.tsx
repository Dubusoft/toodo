import { type ComponentProps, useLayoutEffect, useRef, useState } from "react";
import { type UseQueryResult, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@astryxdesign/core/Badge";
import { Selector } from "@astryxdesign/core/Selector";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import koKR from "@astryxdesign/core/locales/ko-KR.generated.js";
import { Button } from "@/components/button";
import {
  DORI_LANGUAGE_KEY,
  DORI_MODEL_KEYS,
  DORI_THINKING_KEY,
  DORI_THINKING_LEVELS,
  DORI_TIME_ZONE_KEY,
  type DoriConfigEdit,
  type DoriConfigEntry,
  type DoriConfigSaved,
  type DoriConfigView,
  type DoriModelList,
} from "@/lib/dori-config";
import { commands } from "@/lib/bindings";
import { appLanguageKey, fill, useAppLanguage, useI18n, useMessages } from "@/lib/i18n";
import { doriConfigKey } from "@/lib/queries/keys";
import type { Messages } from "@/locales/en";
import { fetchDoriConfig, fetchDoriModels, saveDoriConfig } from "@/web/dori-config";
import { ApiFailure } from "@/web/session";

/** The languages the account menu offers for Dori, beside leaving it unset. */
const LANGUAGES = ["Korean", "English"] as const;
const UNSET = "";
const controlMessages = { "ko-KR": koKR };

function savedNotice(saved: DoriConfigSaved, m: Messages): string {
  return saved.restart ? m.settings.savedAfterRestart : m.settings.savedNow;
}

function useSave(onSaved: (saved: DoriConfigSaved) => void, beforeSave?: () => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (edit: DoriConfigEdit) => {
      await beforeSave?.();
      return saveDoriConfig(edit);
    },
    onSuccess: (saved) => {
      queryClient.setQueryData<DoriConfigView>(doriConfigKey, saved.view);
      onSaved(saved);
    },
  });
}

/**
 * The server's answer that it runs without Dori: `/api/dori/config` is 404 when the host hands it
 * no Dori config store. Any other failure (the network, a 5xx, a timeout) says nothing about Dori.
 */
export const isWithoutDori = (error: unknown): boolean => error instanceof ApiFailure && error.status === 404;

/** How many times a failed read of the Dori config is retried at once, and how often it is asked again after that. */
const DORI_CONFIG_RETRIES = 3;
const DORI_CONFIG_RECHECK_MS = 30_000;

/**
 * The Dori config of the server's host, shared by every setting that shows a key of it. A setting
 * that mounts later reads the answer already given instead of asking again: asking again would
 * clear a refusal (a server without Dori) while it waits, and whether the Dori sections show
 * would flip with it. A failure other than that refusal is retried with backoff, then asked again
 * every 30 seconds until the server answers, so a passing error does not stay for the session.
 */
export function useDoriConfig() {
  return useQuery({
    queryKey: doriConfigKey,
    queryFn: fetchDoriConfig,
    retry: (failures, error) => !isWithoutDori(error) && failures < DORI_CONFIG_RETRIES,
    retryOnMount: false,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchInterval: (query) => (query.state.error && !isWithoutDori(query.state.error) ? DORI_CONFIG_RECHECK_MS : false),
  });
}

/**
 * Whether Dori is set up on the server: true once the host has a Dori config file, false when it
 * has none or the server answers that it runs without Dori (`isWithoutDori`), and null while that
 * is unknown: before the server answers, and while reading it fails for another reason.
 */
export function useDoriConnected(): boolean | null {
  const config = useDoriConfig();
  if (config.data) return config.data.present;
  return isWithoutDori(config.error) ? false : null;
}

export type ChoiceOption = { readonly value: string; readonly label: string };

/**
 * One Dori config key picked from `options` and saved as soon as it is picked. A value the
 * options do not name (set on the host) is offered as it is, so picking leaves nothing unseen;
 * an unset key no option stands for shows `placeholder`.
 */
export function ChoiceSetting({
  entry,
  label,
  description,
  options,
  searchable = false,
  placeholder,
  loading,
  warning,
  beforeSave,
}: {
  entry: DoriConfigEntry;
  label: string;
  description: string;
  options: readonly ChoiceOption[];
  searchable?: boolean;
  placeholder?: string;
  /** Says what is loading while the options load; the value shows meanwhile and can still be picked. */
  loading?: string;
  /** Why the options may be incomplete; the value still shows and can be picked. */
  warning?: string;
  /** Runs before each save; a failure stops the save and shows. */
  beforeSave?: () => Promise<unknown>;
}) {
  const m = useMessages();
  // The save itself is kept, not its text, so the notice follows a later change of the language.
  const [notice, setNotice] = useState<DoriConfigSaved | null>(null);
  const save = useSave(setNotice, beforeSave);
  const listed = options.some((option) => option.value === entry.value);
  const unset = !listed && entry.value === UNSET;
  return (
    <div className="flex flex-col gap-1">
      <Selector
        label={label}
        description={description}
        options={listed || unset ? [...options] : [...options, { value: entry.value, label: entry.value }]}
        hasSearch={searchable}
        value={unset ? undefined : entry.value}
        placeholder={placeholder}
        // A value too long for the field wraps in the list and can be read whole from the trigger's title.
        renderOption={(option) => <span className="whitespace-normal break-all">{option.label}</span>}
        renderValue={(option) => <span className="block truncate" title={option.label}>{option.label}</span>}
        isLoading={loading !== undefined || save.isPending}
        status={warning === undefined ? undefined : { type: "warning", message: warning }}
        // A value only the host changes, or one being saved, stays legible rather than drawn as an inactive control.
        isReadOnly={save.isPending || entry.access !== "edit"}
        onChange={(value) => {
          setNotice(null);
          save.mutate({ key: entry.key, value: value ?? UNSET });
        }}
      />
      {loading !== undefined && <p role="status" className="text-muted-foreground">{loading}</p>}
      {notice && <p role="status" className="text-muted-foreground">{savedNotice(notice, m)}</p>}
      {save.error && <p role="alert" className="break-words text-destructive">{save.error.message}</p>}
    </div>
  );
}

/**
 * Dori's language, which Settings > General and the account menu both offer beside the App
 * language: the languages offered, the one saved, whether it can be changed here, and `choose` to save one. Null on a server without
 * Dori, which has no such setting. The app's screens follow it only while no App language is set,
 * so before the first change the App language is set to the one shown: the screens keep their
 * language.
 */
export function useDoriLanguageChoice() {
  const { locale, m } = useI18n();
  const queryClient = useQueryClient();
  const app = useAppLanguage();
  const entry = useDoriConfig().data?.entries.find((e) => e.key === DORI_LANGUAGE_KEY);
  const keepScreens = async () => {
    queryClient.setQueryData(appLanguageKey, await commands.setAppLanguage(locale));
  };
  const save = useSave(() => {}, app.data === null ? keepScreens : undefined);
  if (!entry) return null;
  const options = [
    { value: UNSET, label: m.settings.languageUnset },
    ...LANGUAGES.map((l) => ({ value: l, label: m.settings.languageNames[l] })),
  ];
  // A language set on the host that the list does not name shows as unset, the only choices being these.
  const listed = options.some((option) => option.value === entry.value);
  return {
    options,
    value: listed ? entry.value : UNSET,
    editable: entry.access === "edit" && !save.isPending,
    choose: (value: string) => save.mutate({ key: entry.key, value }),
  };
}

type KeyText = { readonly label: string; readonly description: string };

function keyText(key: string, m: Messages): KeyText | undefined {
  const keys: Readonly<Record<string, KeyText>> = m.settings.doriConfig.keys;
  return Object.hasOwn(keys, key) ? keys[key] : undefined;
}

const asSentence = (text: string) => (/[.)]$/.test(text) ? text : `${text}.`);

function hint(entry: DoriConfigEntry, m: Messages): string {
  if (entry.kind === "list") return m.settings.hintList;
  if (entry.kind === "json") return m.settings.hintJson;
  if (entry.kind === "enum") return m.settings.hintEnum(entry.values?.join(", ") ?? "");
  if (entry.kind === "bool") return m.settings.hintBool;
  return "";
}

/** How many badges `EntryMeta` shows for a key: masked and read-only never come together. */
const badgeCount = (entry: DoriConfigEntry) => (entry.access === "edit" ? 0 : 1) + (entry.restart ? 1 : 0);

/** Room kept at the end of the field's label line for `EntryMeta`'s badges, by how many there are. */
const LABEL_ROOM = ["", "[&_label]:pe-32", "[&_label]:pe-52"] as const;

/** A key's row: its badges sit at the end of its label line, which wraps short of them. */
const rowClass = (entry: DoriConfigEntry) =>
  `relative flex flex-col gap-1 border-b pb-3 last:border-b-0 ${LABEL_ROOM[badgeCount(entry)]}`;

function EntryMeta({ entry }: { entry: DoriConfigEntry }) {
  const m = useMessages();
  if (entry.access !== "masked" && entry.access !== "readOnly" && !entry.restart) return null;
  return (
    <div className="absolute end-0 top-0 flex items-center gap-1">
      {entry.access === "masked" && <Badge variant="warning" label={m.settings.hidden} />}
      {entry.access === "readOnly" && <Badge label={m.settings.readOnly} />}
      {entry.restart && <Badge variant="info" label={m.settings.restartToApply} />}
    </div>
  );
}

/**
 * One config key with its value, editable when its access allows: `save` stores a new value ("" to
 * unset it) and answers with the notice to show. Dori's config and a runner's runner-config.json
 * both show their keys with it; `readOnlyNote` says where a key that is not editable is changed.
 * With `text` the key shows in those words, its name beside them; without it the key's name labels
 * the row and the host's text describes it.
 */
export function ConfigEntryRow({ entry, text, save: store, readOnlyNote }: {
  entry: DoriConfigEntry;
  text?: KeyText;
  save: (value: string) => Promise<string>;
  readOnlyNote: string;
}) {
  const { locale } = useI18n();
  const m = useMessages();
  const [draft, setDraft] = useState(entry.value);
  const [base, setBase] = useState(entry.value);
  const [notice, setNotice] = useState<string | null>(null);
  // A saved or refetched value replaces the draft.
  if (entry.value !== base) {
    setBase(entry.value);
    setDraft(entry.value);
  }
  const save = useMutation({ mutationFn: store, onSuccess: setNotice });
  const editable = entry.access === "edit";
  const changed = draft !== entry.value;
  const label = text?.label ?? entry.key;
  const description = [text?.description ?? asSentence(entry.describe), editable ? hint(entry, m) : readOnlyNote].filter(Boolean).join(" ");
  const field = { label, description, value: draft, isReadOnly: !editable, isRequired: entry.required };
  // Lists and JSON wrap in a field as tall as their wrapped lines, up to 12, so a long value reads without scrolling.
  const minRows = entry.kind === "json" ? 3 : 2;
  const area = useRef<HTMLTextAreaElement>(null);
  const [rows, setRows] = useState(minRows);
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const line = parseFloat(style.lineHeight);
      if (Number.isNaN(line)) return;
      // At one row the scroll height is the height the wrapped value needs. It is a whole number of pixels while a
      // line need not be, so a quotient a hair above a whole line count is that count.
      const shown = element.rows;
      element.rows = 1;
      const lines = (element.scrollHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / line;
      element.rows = shown;
      setRows(Math.min(12, Math.max(minRows, Math.ceil(lines - 0.05))));
    };
    measure();
    // A narrower field or a larger text size wraps the value onto more lines.
    const resized = new ResizeObserver(measure);
    resized.observe(element);
    return () => resized.disconnect();
  }, [draft, minRows]);
  const onChange = (value: string) => {
    setDraft(value);
    setNotice(null);
    save.reset();
  };
  return (
    <InternationalizationProvider locale={locale === "ko" ? "ko-KR" : locale} messages={controlMessages}>
      <li aria-label={label} title={text !== undefined ? entry.key : undefined} className={rowClass(entry)}>
        <EntryMeta entry={entry} />
        {entry.kind === "json" || entry.kind === "list" ? (
          <TextArea {...field} ref={area} rows={rows} onChange={onChange} />
        ) : (
          <TextInput {...field} onChange={onChange} />
        )}
        {editable && changed && (
          // Under a finger the buttons grow toward 44px; the margin leaves them room above, clear of the field.
          <div className="flex gap-1 pointer-coarse:mt-4">
            <Button
              changesData
              size="sm"
              variant="primary"
              label={m.settings.saveKey(label)}
              isLoading={save.isPending}
              onClick={() => save.mutate(draft)}
            >
              {m.common.save}
            </Button>
            <Button size="sm" variant="ghost" label={m.settings.revertKey(label)} onClick={() => onChange(entry.value)}>
              {m.settings.revert}
            </Button>
          </div>
        )}
        {notice && !changed && <p role="status" className="text-muted-foreground">{notice}</p>}
        {save.error && <p role="alert" className="break-words text-destructive">{save.error.message}</p>}
      </li>
    </InternationalizationProvider>
  );
}

const doriModelsKey = ["dori-models"];

type Models = UseQueryResult<DoriModelList>;

/** The model key that may be left unset: the lead then runs on the default model. */
const LEAD_MODEL_KEY = "leadModel";

type Choice = Pick<ComponentProps<typeof ChoiceSetting>, "options" | "searchable" | "placeholder" | "loading" | "warning">;

function choiceOf(entry: DoriConfigEntry, models: Models, m: Messages): Choice | null {
  const t = m.settings.doriConfig;
  if (DORI_MODEL_KEYS.includes(entry.key)) {
    const problem = models.error?.message ?? models.data?.error ?? undefined;
    return {
      options: [
        ...(entry.key === LEAD_MODEL_KEY ? [{ value: UNSET, label: t.sameAsDefaultModel }] : []),
        ...(models.data?.models ?? []).map((model) => ({ value: model, label: model })),
      ],
      searchable: true,
      placeholder: t.builtInDefault,
      loading: models.isLoading ? t.loadingModels : undefined,
      warning: problem === undefined ? undefined : t.modelsIncomplete(problem),
    };
  }
  if (entry.key === DORI_THINKING_KEY) {
    return {
      options: [
        { value: UNSET, label: t.agentCommandLevel },
        ...DORI_THINKING_LEVELS.map((level) => ({ value: level, label: t.thinkingLevels[level] })),
      ],
    };
  }
  const unset = entry.required ? [] : [{ value: UNSET, label: t.notSet }];
  if (entry.kind === "enum") return { options: [...unset, ...(entry.values ?? []).map((value) => ({ value, label: value }))] };
  if (entry.kind === "bool") return { options: [...unset, { value: "true", label: t.on }, { value: "false", label: t.off }] };
  return null;
}

function DoriEntryRow({ entry, models }: { entry: DoriConfigEntry; models: Models }) {
  const m = useMessages();
  const queryClient = useQueryClient();
  const text = keyText(entry.key, m);
  const choice = choiceOf(entry, models, m);
  if (choice === null) {
    const save = async (value: string) => {
      const saved = await saveDoriConfig({ key: entry.key, value });
      queryClient.setQueryData<DoriConfigView>(doriConfigKey, saved.view);
      return savedNotice(saved, m);
    };
    return <ConfigEntryRow entry={entry} text={text} readOnlyNote={m.settings.hostOnly} save={save} />;
  }
  const label = text?.label ?? entry.key;
  const description = [text?.description ?? asSentence(entry.describe), entry.access === "edit" ? "" : m.settings.hostOnly]
    .filter(Boolean)
    .join(" ");
  return (
    <li aria-label={label} title={text !== undefined ? entry.key : undefined} className={rowClass(entry)}>
      <EntryMeta entry={entry} />
      <ChoiceSetting entry={entry} label={label} description={description} {...choice} />
    </li>
  );
}

/**
 * The keys other settings show in plain words: the language in the account menu, the time zone in
 * General, how Dori works in the Dori section. The Dori config panel leaves them out.
 */
export const DORI_KEYS_SHOWN_ELSEWHERE: readonly string[] = [DORI_LANGUAGE_KEY, DORI_TIME_ZONE_KEY, "autoReport"];

/** The headed groups of the panel, each with its keys in the order shown. A key no group names goes last in the last one. */
const GROUPS = {
  models: ["defaultModel", "leadModel", "leadThinking", "agentCommand", "leadArgs"],
  lanes: [
    "laneRules",
    "reportQuietLanes",
    "laneConversation",
    "laneQuestionAckMs",
    "laneQuestionAnswerMs",
    "ownerBannedTerms",
    "ignorePanes",
    "leadCwd",
    "worktreeRoot",
  ],
  github: ["githubIssueAuthors", "ciMergeBase", "review", "autopilot"],
  advanced: ["placement", "memoryLimits", "laneSandbox", "runners", "guardMachines", "hooks", "secretCommands", "stateDir"],
} satisfies Record<keyof Messages["settings"]["doriConfig"]["groups"], readonly string[]>;

type Group = keyof typeof GROUPS;

const GROUP_ORDER = Object.keys(GROUPS) as Group[];
const LISTED: readonly string[] = Object.values(GROUPS).flat();

const groupOf = (key: string): Group => GROUP_ORDER.find((group) => GROUPS[group].includes(key)) ?? "advanced";

function position(key: string): number {
  const at = LISTED.indexOf(key);
  return at < 0 ? LISTED.length : at;
}

function EntryList({ label, entries, models }: { label: string; entries: readonly DoriConfigEntry[]; models: Models }) {
  return (
    <ul aria-label={label} className="flex flex-col gap-3">
      {entries.map((entry) => (
        <DoriEntryRow key={entry.key} entry={entry} models={models} />
      ))}
    </ul>
  );
}

/**
 * The Dori config of the server's host (`~/.dori/config.json`), key by key in plain words: every key
 * Dori reads but those other settings show, in headed groups, with the keys only the host changes
 * folded away. The model keys are picked from the models omo can run there, the lead's thinking
 * effort from its levels. It asks the server only while shown (`active`).
 */
export function DoriConfigPanel({ active }: { active: boolean }) {
  const m = useMessages();
  const config = useQuery({ queryKey: doriConfigKey, queryFn: fetchDoriConfig, enabled: active });
  const view = config.data;
  const entries = (view?.entries ?? [])
    .filter((e) => !DORI_KEYS_SHOWN_ELSEWHERE.includes(e.key))
    .sort((a, b) => position(a.key) - position(b.key));
  const editable = entries.filter((e) => e.access === "edit");
  const hostOnly = entries.filter((e) => e.access !== "edit");
  const models = useQuery({
    queryKey: doriModelsKey,
    queryFn: fetchDoriModels,
    // A list that cannot be read says why at once rather than after retries; the pickers offer the saved models meanwhile.
    retry: false,
    enabled: active && editable.some((e) => DORI_MODEL_KEYS.includes(e.key)),
  });
  return (
    <section aria-label={m.settings.advanced.doriConfig} className="flex flex-col gap-4 text-sm">
      {config.error && <p role="alert" className="break-words text-destructive">{config.error.message}</p>}
      {view && (
        <>
          <p className="text-muted-foreground">
            {fill(m.settings.configFile, { path: <code className="break-all">{view.path}</code>, env: <code>~/.dori/env</code> })}
          </p>
          {view.error && <p role="alert" className="break-words text-destructive">{view.error}</p>}
          {!view.present && <p role="alert">{fill(m.settings.configMissing, { command: <code>dori setup</code> })}</p>}
          {GROUP_ORDER.map((group) => {
            const rows = editable.filter((e) => groupOf(e.key) === group);
            if (rows.length === 0) return null;
            const title = m.settings.doriConfig.groups[group];
            return (
              <div key={group} className="flex flex-col gap-2">
                <h5 className="text-xs font-medium text-muted-foreground">{title}</h5>
                <EntryList label={title} entries={rows} models={models} />
              </div>
            );
          })}
          {hostOnly.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground pointer-coarse:-my-3 pointer-coarse:py-3">{m.settings.advanced.hostOnlyKeys(hostOnly.length)}</summary>
              <div className="pt-3">
                <EntryList label={m.settings.advanced.hostOnlyKeys(hostOnly.length)} entries={hostOnly} models={models} />
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
