import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Plus, SendHorizontal, SquareTerminal } from "lucide-react";
import { ChatComposerInput, type ChatComposerInputHandle } from "@astryxdesign/core/Chat";
import { Button, IconButton } from "@/components/button";
import { hasTouchKeyboard, namedPaste, useTriggerMenuAboveComposer } from "@/components/chat/composer";
import { laneCommandTrigger, mayNameCommand } from "@/components/lane-conversation/commands";
import { laneDirTrigger } from "@/components/lane-conversation/mention";
import { QuestionCard } from "@/components/lane-conversation/question-card";
import { type LaneSends } from "@/components/lane-conversation/sends";
import { Progress } from "@/components/progress";
import { errorMessage, LocalizedError } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { LANE_FILE_MAX_BYTES, LANE_SEND_TEXT_MAX } from "@/lib/lane-conversation";
import { shrinkImage } from "@/lib/shrink-image";
import { toneText } from "@/lib/status-styles";
import type { SupervisorLaneQuestion } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { reachability, subscribeReachability } from "@/web/connection";
import { sendLaneFile } from "@/web/lane-conversation";

/**
 * The composer under lane `laneKey`'s conversation sends to the open lane, or, under a closed lane's (`closed`), to the
 * new lane that continues it, which its placeholder says.
 * Enter or Send sends it and Shift+Enter starts a new line, though on a touch keyboard, as in the chat, Enter starts a
 * new line and only Send sends. Its text is `draft`, which its caller keeps. Nothing is sent while the text is empty,
 * while it is longer than a lane takes (LANE_SEND_TEXT_MAX, which it says), or while the server is unreachable. A sent
 * text leaves the input for the conversation at once (`onSend`), which delivers it to the lane and says there what
 * became of it, so the next one can be typed and sent meanwhile.
 * An `@` opens a menu just above the input box that completes the path of a file or folder in the lane's working
 * folder (`laneDirTrigger`); while it lists any, Enter or Tab picks the one highlighted. A `/` typed first opens one of
 * the commands the lane's agent takes the same way (`laneCommandTrigger`). A closed lane has neither the folder nor the
 * agent any more, and so no menu.
 * While the lane waits on a question or approval prompt that the status lists (`question`), a card that answers it
 * takes the composer's place (`QuestionCard`). While it waits on one the status does not list (`asking` from an older
 * supervisor, or a send refused for one until the lane lists the prompt answered, `refusedAsking`), a hint to answer it
 * in the Terminal tab, with a button that opens the tab (`onShowTerminal`), takes that place instead. While the lane's
 * own question tool waits on an answer its form card in the conversation takes (`questionInForm`), a line pointing at
 * that form takes the place, so the question has one answer path. While the owner holds the lane's terminal
 * (`takeover`), a note says the lane takes no messages.
 * A lane without a task takes files (`direct`), picked with a button or pasted or dropped on the input: each goes to
 * the lane's machine at once, an image made small enough first, and its path there goes into the text, where the owner
 * says what to do with it. One that did not go says why under the input.
 */
export function Composer({
  laneKey,
  lane,
  closed = false,
  refusedAsking,
  onSend,
}: {
  laneKey: string;
  lane: Omit<OpenLane, "closed" | "working">;
  closed?: boolean;
  refusedAsking: boolean;
  onSend: (text: string) => void;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const reach = useSyncExternalStore(subscribeReachability, reachability);
  // The menus open above the input box, as the chat's `#` menu does, and keep what they read while they last.
  const box = useRef<HTMLDivElement>(null);
  useTriggerMenuAboveComposer(box);
  const { asking, question, questionInForm, draft, onDraftChange } = lane;
  const files = useMemo(() => laneDirTrigger(laneKey, m, box), [laneKey, m]);
  const commands = useMemo(() => laneCommandTrigger(laneKey, m, box), [laneKey, m]);
  // Only while the text may name a command: the `/` menu takes the `@` typed after a `/` for its own query otherwise.
  const naming = mayNameCommand(draft);
  const triggers = useMemo(
    () => (closed ? [] : naming ? [commands, files] : [files]),
    [closed, naming, commands, files],
  );
  const text = draft.trim();
  const tooLong = text.length > LANE_SEND_TEXT_MAX;
  const ready = text !== "" && !tooLong && reach !== "unreachable" && reach !== "retrying";
  const [refused, setRefused] = useState<{ name: string; error: Error } | null>(null);
  const send = () => {
    if (!ready) return;
    onSend(text);
    onDraftChange("");
    setRefused(null);
  };
  const input = useRef<ChatComposerInputHandle>(null);
  const focuses = lane.focusComposer === true;
  useEffect(() => {
    if (focuses) input.current?.focus();
  }, [focuses]);
  const picker = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(0);
  // Files are added while the owner types on, so a path joins the text as it is by then.
  const latest = useRef({ draft, onDraftChange });
  latest.current = { draft, onDraftChange };
  const attach = async (files: readonly File[]) => {
    setRefused(null);
    setAdding((count) => count + files.length);
    for (const file of files) {
      try {
        const small = await shrinkImage(file, LANE_FILE_MAX_BYTES);
        if (small === null) throw new LocalizedError((c) => c.details.lane.conversation.attachTooLarge(LANE_FILE_MAX_BYTES / 1024));
        const path = await sendLaneFile(laneKey, small);
        const written = latest.current.draft.trimEnd();
        const next = `${written}${written === "" ? "" : "\n"}${path}\n`;
        latest.current.draft = next;
        latest.current.onDraftChange(next);
      } catch (error) {
        setRefused({ name: file.name, error: error instanceof Error ? error : new Error(String(error)) });
      } finally {
        setAdding((count) => count - 1);
      }
    }
  };
  const takesFiles = lane.direct === true;

  if (question !== undefined) {
    // Keyed by the prompt, so that what became of an answer to one prompt says nothing of the next.
    return (
      <QuestionCard key={question.key} laneKey={laneKey} question={question} onShowTerminal={lane.onShowTerminal} />
    );
  }
  if (questionInForm === true) {
    // The lane's own question tool asked, and its form card in the conversation takes the answer: no second path here.
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-3 py-2">
        <p role="status" className={cn("min-w-0 flex-1 basis-48 text-xs break-words-keep", toneText.attention)}>
          {t.formQuestionHint}
        </p>
      </div>
    );
  }
  if (asking || refusedAsking) {
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-3 py-2">
        <p role="status" className={cn("min-w-0 flex-1 basis-48 text-xs break-words-keep", toneText.attention)}>
          {t.askingHint}
        </p>
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          label={t.openTerminal}
          icon={<SquareTerminal />}
          onClick={lane.onShowTerminal}
        />
      </div>
    );
  }
  return (
    <div className="shrink-0 border-t p-2">
      <div
        ref={box}
        className="relative flex items-end gap-1 rounded-2xl border border-input bg-background p-1 focus-within:border-ring"
      >
        {takesFiles && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label={t.attach}
              onChange={(event) => {
                void attach([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }}
            />
            <IconButton
              variant="ghost"
              size="sm"
              className="shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              label={t.attach}
              icon={<Plus />}
              changesData
              onClick={() => picker.current?.click()}
            />
          </>
        )}
        <ChatComposerInput
          handleRef={input}
          onFiles={
            takesFiles
              ? (files) => {
                  const at = new Date();
                  void attach(files.map((file) => namedPaste(file, at)));
                }
              : undefined
          }
          label={t.message(laneKey)}
          placeholder={closed ? t.continuePlaceholder : t.placeholder}
          triggers={triggers}
          // The composer is as tall on a phone as on a desktop. A phone's font size scales the input's text and line
          // height but not Astryx's fixed 22px minimum height, which would leave one line at the top of the input,
          // above the button's middle: there the input is as tall as its lines instead, so `self-center` centers it,
          // as in the chat. Hangul keeps whole words, as in the chat.
          className="min-w-0 flex-1 self-center max-md:min-h-0 max-md:[&>[contenteditable]]:min-h-lh break-words-keep [&>[contenteditable]]:[word-break:keep-all] [&>[contenteditable]]:[overflow-wrap:anywhere]"
          maxRows={6}
          // The lane gets the text as typed: a long paste stays text rather than becoming a token.
          pasteAsToken={false}
          value={draft}
          onChange={onDraftChange}
          onSubmit={send}
          enterKeyHint={hasTouchKeyboard() ? "enter" : "send"}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            if (hasTouchKeyboard()) {
              event.preventDefault();
              // The input's own Enter sends, so the line break is inserted here instead, as in the chat.
              document.execCommand("insertLineBreak");
            } else if (!event.shiftKey && !ready) {
              // The input empties itself as Enter sends: a text that cannot go now stays in it.
              event.preventDefault();
            }
          }}
        />
        <IconButton
          variant="primary"
          size="sm"
          className="shrink-0"
          label={t.send}
          icon={<SendHorizontal />}
          changesData
          isDisabled={text === "" || tooLong}
          onClick={send}
        />
      </div>
      {adding > 0 && (
        <div className="px-1 pt-1">
          <Progress>{t.attaching}</Progress>
        </div>
      )}
      {refused !== null && (
        <p role="alert" className="px-1 pt-1 text-xs break-words-keep wrap-anywhere text-destructive">
          {t.attachFailed(refused.name, errorMessage(refused.error, m))}
        </p>
      )}
      {tooLong ? (
        <p role="status" className="px-1 pt-1 text-xs break-words-keep text-destructive">
          {t.tooLong(text.length, LANE_SEND_TEXT_MAX)}
        </p>
      ) : (
        lane.takeover && (
          <p role="status" className="px-1 pt-1 text-xs break-words-keep text-muted-foreground">
            {t.takeoverNote}
          </p>
        )
      )}
    </div>
  );
}

/**
 * What the conversation of an open lane takes besides its key: whether the lane works, or that its status is not known
 * yet (`opening`), and what its composer takes (`Composer`).
 */
export type OpenLane = {
  closed?: false;
  working: boolean;
  /** Whether the lane's status is not known yet, as while its view awaits the first status (`LaneView`). */
  opening?: boolean;
  asking: boolean;
  /** The prompt the lane waits on, which the status lists with `asking`; absent from an older supervisor. */
  question?: SupervisorLaneQuestion;
  /** Whether the lane's question tool asked, so that its form card in the conversation takes the answer. */
  questionInForm?: boolean;
  takeover: boolean;
  draft: string;
  onDraftChange: (draft: string) => void;
  /** The texts sent from the composer, kept with `draft` (`useLaneSends`); the conversation keeps its own without. */
  sends?: LaneSends;
  onShowTerminal: () => void;
  /**
   * Whether the owner opened the lane in a workspace to work without a task (`SupervisorLane.workspace`): it takes
   * files here, and rests until its owner writes.
   */
  direct?: boolean;
  /** Whether the composer takes the focus as it first shows, as for a lane the owner just opened. */
  focusComposer?: boolean;
};
