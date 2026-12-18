import { useState, type FormEvent } from "react";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Heading } from "@astryxdesign/core/Heading";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import koKR from "@astryxdesign/core/locales/ko-KR.generated.js";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import type { BackupEntry, BackupSettings } from "@/lib/bindings";
import { onServerHost } from "@/components/machine-state";
import { errorMessage } from "@/lib/error-messages";
import { serverText } from "@/lib/server-text";
import { formatFull, formatWhen } from "@/lib/timeline";
import {
  useBackupSettings,
  useBackupStatus,
  useBackups,
  useDownloadBackup,
  useDownloadExport,
  useRestoreBackup,
  useSaveBackupSettings,
  useUploadRestore,
} from "@/lib/queries";

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** t.failed while the latest automatic backup failed, for the Settings button and tab. */
export function BackupStatusLabel() {
  const m = useMessages();
  const t = m.settings.backupPanel;
  const status = useBackupStatus();
  if (!status.data?.lastFailure) return null;
  return <span className="text-destructive">{t.failed}</span>;
}

function BackupFailureAlert() {
  const { locale, m } = useI18n();
  const t = m.settings.backupPanel;
  const status = useBackupStatus();
  const failure = status.data?.lastFailure;
  if (!failure) return null;
  return (
    <p role="alert" aria-label={t.autoFailed} className="break-words rounded-md border border-destructive/40 p-2 text-destructive">
      {fill(t.failure, { at: <time dateTime={new Date(failure.at * 1000).toISOString()} title={formatFull(failure.at, locale)}>{formatWhen(failure.at, undefined, locale, m)}</time>, message: breakAtHyphens(serverText(failure.message, m, locale)) })}
    </p>
  );
}

/** What a confirmed restore replaces the data with. */
type RestoreSource = { kind: "backup"; path: string } | { kind: "upload"; file: File };

function sourceName(source: RestoreSource): string {
  return source.kind === "upload" ? source.file.name : fileName(source.path);
}

export function BackupPanel() {
  const { locale, m } = useI18n();
  const t = m.settings.backupPanel;
  const backups = useBackups();
  const downloadExport = useDownloadExport();
  const downloadBackup = useDownloadBackup();
  const restoreBackup = useRestoreBackup();
  const uploadRestore = useUploadRestore();
  const [confirming, setConfirming] = useState<RestoreSource | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const exporting = downloadExport.isPending;
  const restoring = restoreBackup.isPending || uploadRestore.isPending;

  function exportToFile() {
    setNotice(null);
    // The server sends a snapshot and the browser downloads it.
    downloadExport.mutate(undefined, { onSuccess: (name) => setNotice(t.downloaded(name)) });
  }

  function pickBackup() {
    setNotice(null);
    // Keep the picker out of the document so attachment selectors cannot target it.
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".sqlite3,.db,application/vnd.sqlite3";
    input.setAttribute("aria-label", t.restorePicker);
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) setConfirming({ kind: "upload", file });
    }, { once: true });
    input.click();
  }

  function restore(source: RestoreSource) {
    setNotice(null);
    const options = {
      onSuccess: (safety: BackupEntry) => {
        setConfirming(null);
        setNotice(t.restored(sourceName(source), fileName(safety.path)));
      },
    };
    if (source.kind === "upload") uploadRestore.mutate(source.file, options);
    else restoreBackup.mutate(fileName(source.path), options);
  }

  const error =
    downloadExport.error ?? downloadBackup.error ?? restoreBackup.error ?? uploadRestore.error;

  return (
    <section aria-label={m.settings.sections.backups} className="break-words-keep flex flex-col gap-2 text-sm">
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="secondary"
          label={exporting ? t.exporting : t.export}
          onClick={exportToFile}
          isDisabled={exporting}
        />
        <Button size="sm" variant="secondary" label={t.restoreFile} onClick={pickBackup} isDisabled={restoring} />
      </div>
      {confirming && (
        <div role="alertdialog" aria-label={t.confirm} className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2">
          <p className="break-words">
            {fill(t.replacePrompt, { name: <span className="font-medium">{breakAtHyphens(sourceName(confirming))}</span> })}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              label={restoring ? t.restoring : t.restore}
              onClick={() => restore(confirming)}
              isDisabled={restoring}
            />
            <Button size="sm" variant="ghost" label={m.common.cancel} onClick={() => setConfirming(null)} isDisabled={restoring} />
          </div>
        </div>
      )}
      {notice && (
        <p role="status" className="break-words text-muted-foreground">
          {breakAtHyphens(notice)}
        </p>
      )}
      {error && (
        <p role="alert" className="break-words rounded-md border border-destructive/40 p-2 text-destructive">
          {breakAtHyphens(errorMessage(error, m))}
        </p>
      )}
      <BackupFailureAlert />
      <AutoBackupSettings />
      <div className="flex flex-col gap-1 border-t pt-3">
        <Heading level={4} accessibilityLevel={3} weight="semibold">{t.list}</Heading>
        {backups.error && (
          <p role="alert" className="break-words rounded-md border border-destructive/40 p-2 text-destructive">
            {breakAtHyphens(errorMessage(backups.error, m))}
          </p>
        )}
        {backups.isPending && <p className="text-muted-foreground">{m.common.loading}</p>}
        <ul aria-label={t.list} className="flex flex-col divide-y">
          {backups.data?.length === 0 && <li className="text-muted-foreground">{t.empty}</li>}
          {backups.data?.map((backup) => (
            <li key={backup.path} className="flex flex-col gap-1 py-1.5 first:pt-0" title={backup.path}>
              <span className="flex flex-col">
                <time className="font-medium" dateTime={new Date(backup.createdAt * 1000).toISOString()}>
                  {formatFull(backup.createdAt, locale)}
                </time>
                <span className="text-muted-foreground">
                  <time dateTime={new Date(backup.createdAt * 1000).toISOString()} title={formatFull(backup.createdAt, locale)}>{formatWhen(backup.createdAt, undefined, locale, m)}</time> · {t.kinds[backup.kind]} · {formatSize(backup.sizeBytes)}
                </span>
              </span>
              <span className="flex flex-wrap gap-2">
                <Button
                  changesData
                  size="sm"
                  variant="secondary"
                  label={t.downloadFrom(formatFull(backup.createdAt, locale))}
                  isDisabled={downloadBackup.isPending}
                  onClick={() => {
                    setNotice(null);
                    downloadBackup.mutate(fileName(backup.path), { onSuccess: (name) => setNotice(t.downloaded(name)) });
                  }}
                >
                  {t.download}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  label={t.restoreFrom(formatFull(backup.createdAt, locale))}
                  onClick={() => {
                    setNotice(null);
                    setConfirming({ kind: "backup", path: backup.path });
                  }}
                >
                  {t.restore}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function AutoBackupSettings() {
  const settings = useBackupSettings();
  if (!settings.data) return null;
  const { enabled, intervalHours, keep, directory } = settings.data;
  return <AutoBackupForm key={`${enabled}-${intervalHours}-${keep}-${directory ?? ""}`} initial={settings.data} />;
}

function AutoBackupForm({ initial }: { initial: BackupSettings }) {
  const { locale, m } = useI18n();
  const t = m.settings.backupPanel;
  const save = useSaveBackupSettings();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [intervalHours, setIntervalHours] = useState(initial.intervalHours);
  const [keep, setKeep] = useState(initial.keep);
  const [directory, setDirectory] = useState(initial.directory ?? "");
  // Astryx's Korean catalog lacks the number fields' error, which would otherwise show in English.
  const controlMessages = { "ko-KR": { ...koKR, "@astryx.numberInput.invalidNumber": t.invalidNumber } };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate({ enabled, intervalHours, keep, directory: directory.trim() || null });
  }

  // Under a finger the rows stand 28px apart: each number field's tap strips (`src/index.css`) grow 10px, and the 8px
  // left between facing strips keeps the browser's touch adjustment from moving a tap on one field onto the other,
  // which Astryx would then drop. "More options" pads its own 44px row instead of reaching into the keep row. The
  // form's own top margin keeps the same 28px from the Export row above, which the section's 8px gap would not.
  return (
    <InternationalizationProvider locale={locale === "ko" ? "ko-KR" : locale} messages={controlMessages}>
      <form onSubmit={submit} aria-label={t.auto} className="flex flex-col gap-2 pointer-coarse:mt-5 pointer-coarse:gap-7">
        <CheckboxInput size="sm" label={t.autoToggle} value={enabled} onChange={setEnabled} />
        <div className="flex items-center gap-2">
          {fill(t.intervalField, { input: (
            <NumberInput
              size="sm"
              width={80}
              statusVariant="tooltip"
              label={t.interval}
              isLabelHidden
              isIntegerOnly
              min={1}
              max={720}
              value={intervalHours}
              onChange={setIntervalHours}
              isDisabled={!enabled}
            />
          ) })}
        </div>
        <div className="flex items-center gap-2">
          {fill(t.keepField, { input: (
            <NumberInput
              size="sm"
              width={80}
              statusVariant="tooltip"
              label={t.keep}
              isLabelHidden
              isIntegerOnly
              min={1}
              max={100}
              value={keep}
              onChange={setKeep}
              isDisabled={!enabled}
            />
          ) })}
        </div>
        {/* The directory is a path on the server's disk: shown on the server's own machine, or while one is saved so it can be cleared. */}
        {(onServerHost(location.hostname) || Boolean(initial.directory)) && (
          <details open={Boolean(initial.directory)}>
            <summary className="cursor-pointer rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:py-3">{t.moreOptions}</summary>
            <TextInput
              size="sm"
              label={t.directory}
              description={t.directoryHint}
              placeholder={t.directoryPlaceholder}
              hasSpellCheck={false}
              value={directory}
              onChange={setDirectory}
            />
          </details>
        )}
        {save.isError && (
          <p role="alert" className="break-words rounded-md border border-destructive/40 p-2 text-destructive">
            {breakAtHyphens(errorMessage(save.error, m))}
          </p>
        )}
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          className="self-start"
          label={save.isPending ? t.saving : t.save}
          isDisabled={save.isPending}
        />
      </form>
    </InternationalizationProvider>
  );
}
