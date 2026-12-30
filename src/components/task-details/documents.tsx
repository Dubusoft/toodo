import { FileText } from "lucide-react";
import { useState } from "react";
import { Spinner } from "@astryxdesign/core/Spinner";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { MarkdownViewer, ViewerDownload, ViewerFailure, ViewerMarkdown } from "@/components/markdown-viewer";
import { DetailField } from "@/components/task-common";
import { When } from "@/components/when";
import type { DocumentId, Task, TaskDocument } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { useTaskDocuments, useTaskDocumentText } from "@/lib/queries";
import type { Messages } from "@/locales/en";
import { platform } from "@/platform";

/** Where a document came from, in words: the lane that wrote it, or the file attached to the task it copies. */
function documentSource(source: string, m: Messages): string | null {
  if (source === "") return null;
  if (source.startsWith("lane:")) return m.details.lane.label(source.slice("lane:".length));
  if (source.startsWith("attachment:")) return m.details.documents.fromFile;
  return source;
}

/** A document's source, length, and when it was last written. */
function DocumentFacts({ document }: { document: TaskDocument }) {
  const m = useMessages();
  const source = documentSource(document.source, m);
  return (
    <>
      {source !== null && <>{breakAtHyphens(source)} &middot; </>}
      {m.details.documents.length(document.length)} &middot; <When className="whitespace-nowrap" at={document.updatedAt} />
    </>
  );
}

/**
 * The documents of the task, such as its lanes' reports, each opening in the app's Markdown viewer. Agents write
 * them, so a task without any shows none, and they show once they are known, as files do.
 */
export function TaskDocuments({ task }: { task: Task }) {
  const m = useMessages();
  const documents = useTaskDocuments(task.id);
  const [viewing, setViewing] = useState<DocumentId | null>(null);
  const list = documents.data ?? [];
  if (documents.isPending || (list.length === 0 && !documents.isError)) return null;
  const viewed = list.find((document) => document.id === viewing);
  return (
    <DetailField label={m.details.documents.count(list.length)}>
      {list.length > 0 && (
        <ul aria-label={m.details.documents.ofTask(task.id)} className="flex flex-col gap-1">
          {list.map((document) => (
            <li key={document.id} className="flex min-w-0">
              <button
                type="button"
                title={document.name}
                className="group flex min-w-0 items-start gap-1.5 rounded-sm text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11"
                onClick={() => setViewing(document.id)}
              >
                <FileText aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="flex min-w-0 flex-col">
                  {/* A phone's row is narrower, so the name gets a third line there before it is cut. */}
                  <span className="break-words-keep line-clamp-2 group-hover:underline max-md:line-clamp-3">
                    {breakAtHyphens(document.name)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <DocumentFacts document={document} />
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {documents.isError && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-xs text-destructive">
            {errorMessage(documents.error, m)}
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            label={m.common.retry}
            isLoading={documents.isFetching}
            onClick={() => void documents.refetch()}
          />
        </div>
      )}
      {viewed !== undefined && <TaskDocumentViewer document={viewed} onClose={() => setViewing(null)} />}
    </DetailField>
  );
}

/**
 * Saves a document's whole `text` as a file of its name, or shows it in the mobile app's system viewer. Agents may
 * name a document without an extension, which the file then gets.
 */
function download(name: string, text: string) {
  const file = new File([text], /\.(md|markdown|txt)$/i.test(name) ? name : `${name}.md`, { type: "text/markdown" });
  void platform.saveFile(file).catch((error: unknown) => console.error("toodo: download failed", error));
}

/**
 * A document of a task in the app's Markdown viewer, read in parts until its end, each shown as it comes in. A part
 * that could not be read waits for Retry, the text before it still shown. It can be downloaded once all of it is read.
 */
export function TaskDocumentViewer({ document, onClose }: { document: TaskDocument; onClose: () => void }) {
  const m = useMessages();
  const copy = m.details.documents;
  const { text, complete, percent, failure, retry } = useTaskDocumentText(document);
  return (
    <MarkdownViewer
      title={document.name}
      subtitle={<DocumentFacts document={document} />}
      actions={
        <ViewerDownload
          name={document.name}
          isDisabled={!complete}
          onClick={() => text !== null && download(document.name, text)}
        />
      }
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {text !== null && <ViewerMarkdown source={text} />}
        {failure !== null ? (
          <ViewerFailure message={(text === null ? copy.failed : copy.restFailed)(errorMessage(failure, m))} onRetry={retry} />
        ) : (
          !complete && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden className="shrink-0" />
              {text === null ? copy.loading : copy.loadingRest(percent)}
            </p>
          )
        )}
      </div>
    </MarkdownViewer>
  );
}
