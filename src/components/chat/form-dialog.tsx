import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, ClipboardList, Lock } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import koKR from "@astryxdesign/core/locales/ko-KR.generated.js";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextArea } from "@astryxdesign/core/TextArea";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { toneBadges } from "@/components/task-common";
import { When } from "@/components/when";
import type { ChatForm, ChatFormAnswer, ChatFormItem, ChatFormState, ChatMessage } from "@/lib/bindings";
import { useCloseOnBack } from "@/lib/close-on-back";
import { errorMessage } from "@/lib/error-messages";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import { useSaveChatFormDraft, useSubmitChatForm } from "@/lib/queries";
import { randomId } from "@/lib/random-id";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/** How long the dialog waits after the last change before it saves the answers as the form's draft. */
const DRAFT_DELAY_MS = 600;
/**
 * The most characters a text answer takes. The field counts UTF-16 units, never fewer than the characters the server
 * counts, so no text the field takes is refused for its length.
 */
const TEXT_LIMIT = 1000;
/** The value of the review tab, which no item can take: an item's id has no colon. */
const REVIEW = ":review";

// Astryx's own Korean strings for the dialog's controls, such as the tabs' keyboard hint.
const controlMessages = { "ko-KR": koKR };

// A row of the review, as the chat's other lists draw theirs.
const reviewRow =
  "flex w-full min-w-0 items-baseline gap-3 rounded-md px-2 py-1.5 text-left hover:bg-muted pointer-coarse:min-h-11 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/** The answers given so far, by item id. A text answer keeps what was typed, spaces and all, until it is sent. */
type Answers = Readonly<Record<string, ChatFormAnswer>>;

function byItem(answers: readonly ChatFormAnswer[]): Answers {
  return Object.fromEntries(answers.map((answer) => [answer.item, answer]));
}

/** What `answer` sends for `item`: its option, or its text trimmed; nothing while it has neither. */
function sentAnswer(item: ChatFormItem, answer: ChatFormAnswer | undefined): ChatFormAnswer | null {
  if (answer === undefined) return null;
  if (answer.choice !== null) return { item: item.id, choice: answer.choice, text: null };
  const text = answer.text?.trim() ?? "";
  return text === "" ? null : { item: item.id, choice: null, text };
}

/** The answers to send, in the form's order, without the items not answered. */
function sentAnswers(form: ChatForm, answers: Answers): ChatFormAnswer[] {
  return form.items.flatMap((item) => sentAnswer(item, answers[item.id]) ?? []);
}

/** A tab's mark of whether its item is answered, named for a screen reader as the criteria's marks are. */
function AnswerMark({ answered }: { answered: boolean }) {
  const t = useMessages().chat.form;
  const Icon = answered ? CircleCheck : Circle;
  return (
    <span
      role="img"
      aria-label={answered ? t.answeredMark : t.notAnswered}
      className={cn("flex", answered ? toneText.success : toneText.neutral)}
    >
      <Icon aria-hidden className="size-3.5" />
    </span>
  );
}

/** An option as the form numbers it, `2. Postgres`, marked when it is the one the agent suggests. */
function OptionLabel({ item, choice }: { item: ChatFormItem; choice: number }) {
  const t = useMessages().chat.form;
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="break-words-keep">
        <span className="tabular-nums">{choice}.</span> {breakAtHyphens(item.options[choice - 1])}
      </span>
      {choice === item.recommend && <Badge variant={toneBadges.info} label={t.recommended} />}
    </span>
  );
}

/**
 * One item of the form: its question, the details that explain it, and its options with the suggested one marked,
 * then, when the item takes one, a text in the person's own words. Choosing an option clears the text and writing a
 * text clears the option, so an item has one answer. Read-only, it shows the text field only for a text answer. A
 * lane's conversation asks a decision card's one question with it too, the card's text in the question's place.
 */
export function ItemPanel({
  item,
  answer,
  readOnly,
  question,
  textLimit,
  onAnswer,
}: {
  item: ChatFormItem;
  answer: ChatFormAnswer | undefined;
  readOnly: boolean;
  /** What shows in place of the item's question, which then only names its options for a screen reader. */
  question?: ReactNode;
  /** The most characters the text takes as typed; unset, it takes any, and the caller says when one is too long. */
  textLimit?: number;
  /** Sets the item's answer; null leaves it unanswered. */
  onAnswer: (answer: ChatFormAnswer | null) => void;
}) {
  const t = useMessages().chat.form;
  const choice = answer?.choice ?? null;
  const text = answer !== undefined && choice === null ? (answer.text ?? "") : "";
  return (
    <div className="flex flex-col gap-4 break-words-keep">
      {question ?? <h3 className="text-base font-medium whitespace-pre-wrap break-words-keep">{breakAtHyphens(item.question)}</h3>}
      {item.details.length > 0 && (
        <dl className="flex flex-col gap-3 text-sm">
          {item.details.map((detail, index) => (
            <div key={index} className="flex flex-col gap-0.5">
              <dt className="text-xs font-medium text-muted-foreground">{detail.label}</dt>
              <dd className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(detail.text)}</dd>
            </div>
          ))}
        </dl>
      )}
      <RadioList
        label={item.question}
        isLabelHidden
        value={choice === null ? "" : String(choice)}
        isDisabled={readOnly}
        onChange={(value) => onAnswer({ item: item.id, choice: Number(value), text: null })}
      >
        {item.options.map((_, index) => (
          <RadioListItem
            key={index}
            value={String(index + 1)}
            label={<OptionLabel item={item} choice={index + 1} />}
            align="first-line"
            // Under a finger each option row is 44px tall, as the dialog's tabs and review rows are.
            className="pointer-coarse:py-3"
          />
        ))}
      </RadioList>
      {item.allowText && (!readOnly || text !== "") && (
        <TextArea
          label={t.ownAnswer}
          description={readOnly ? undefined : t.ownAnswerHint}
          value={text}
          rows={3}
          htmlMaxLength={textLimit}
          isReadOnly={readOnly}
          onChange={(value) => onAnswer(value === "" ? null : { item: item.id, choice: null, text: value })}
        />
      )}
    </div>
  );
}

/** How the review shows an item's answer: its option, its text in quotes, or that it has none yet. */
function ReviewAnswer({ item, answer }: { item: ChatFormItem; answer: ChatFormAnswer | null }) {
  const t = useMessages().chat.form;
  if (answer === null)
    return (
      <span className={cn("flex items-center gap-1", toneText.attention)}>
        <CircleAlert aria-hidden className="size-3.5 shrink-0" />
        {t.notAnswered}
      </span>
    );
  if (answer.choice === null)
    return <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(t.ownAnswerShown(answer.text ?? ""))}</span>;
  return <OptionLabel item={item} choice={answer.choice} />;
}

/**
 * Every item's answer, each opening its item's tab, an unanswered one flagged. While the form takes answers, a line
 * says how many are left, beside a button that answers the rest with what the agent suggests; an item it suggests
 * nothing for stays unanswered. A submitted form says when, a closed one that its answers no longer change.
 */
function ReviewPanel({
  state,
  answers,
  closed,
  onShow,
  onAnswerRest,
}: {
  state: ChatFormState;
  answers: Answers;
  closed: boolean;
  onShow: (item: string) => void;
  onAnswerRest: () => void;
}) {
  const t = useMessages().chat.form;
  const { form, submitted } = state;
  const left = form.items.filter((item) => sentAnswer(item, answers[item.id]) === null);
  return (
    <div className="flex flex-col gap-3 text-sm">
      {closed ? (
        <p className="flex items-center gap-1.5 text-muted-foreground">
          <Lock aria-hidden className="size-3.5 shrink-0" />
          {t.closedNote}
        </p>
      ) : (
        submitted !== null && (
          <p className="text-muted-foreground">{fill(t.submittedNote, { time: <When at={submitted.at} /> })}</p>
        )
      )}
      {!closed && (
        <div className="flex flex-wrap items-center gap-2">
          <p className={left.length > 0 ? toneText.attention : "text-muted-foreground"}>
            {left.length > 0 ? t.left(left.length) : t.allAnswered}
          </p>
          {left.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="ml-auto"
              label={t.restAsRecommended}
              isDisabled={left.every((item) => item.recommend === null)}
              onClick={onAnswerRest}
            />
          )}
        </div>
      )}
      <ol aria-label={t.review} className="flex flex-col gap-1">
        {form.items.map((item, index) => (
          <li key={item.id}>
            <button type="button" className={reviewRow} onClick={() => onShow(item.id)}>
              <span className="min-w-8 shrink-0 font-medium">{t.itemLabel(index + 1)}</span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="line-clamp-2 text-xs text-muted-foreground break-words-keep">{breakAtHyphens(item.question)}</span>
                <ReviewAnswer item={item} answer={sentAnswer(item, answers[item.id])} />
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * The form's content, which its dialog shows under the dialog's header (`onClose`) and a lane's conversation shows
 * inline, under a plain line with the form's title: a tab for each item, named by its place in the form (`Q1`) and
 * marked once it is answered, then a review of every answer that submits them all at once. Answers are saved as the
 * form's draft once they rest for DRAFT_DELAY_MS, and when the content goes, as when the dialog closes, so the form
 * opens again with them on any device. It opens at the first item not yet answered, or at the review once every item
 * is or the form was submitted. A submitted form takes a new submission, which corrects it, until the agent closes
 * it; closed, it shows the answers submitted and takes no change. Once the answers are submitted, the dialog closes;
 * inline, the content stays at the review, which then says when they were.
 */
export function FormContent({
  message,
  state,
  save,
  submit,
  onClose,
}: {
  message: ChatMessage;
  state: ChatFormState;
  /** The saving of the draft; the card's outlives the dialog, to report a save that closing it failed. */
  save: ReturnType<typeof useSaveChatFormDraft>;
  /** The submission, which the dialog waits for before it closes. */
  submit: ReturnType<typeof useSubmitChatForm>;
  /** Closes the form's dialog, which the content is then in; unset, the content shows inline. */
  onClose?: () => void;
}) {
  const m = useMessages();
  const t = m.chat.form;
  const panelId = useId();
  const { form, submitted } = state;
  const closed = message.actionsClosed !== null;
  const [given, setGiven] = useState<Answers>(() => byItem(state.draft));
  // Closed, the form shows the answers submitted, even when it closed while the content showed others.
  const answers = closed ? byItem(submitted?.answers ?? state.draft) : given;
  const [tab, setTab] = useState(() =>
    closed || submitted !== null
      ? REVIEW
      : (form.items.find((item) => sentAnswer(item, answers[item.id]) === null)?.id ?? REVIEW),
  );
  const sent = sentAnswers(form, answers);
  const key = JSON.stringify(sent);
  // The draft the server holds, as far as the content knows: the one it opened with, then each one it saved.
  const savedKey = useRef(key);
  const latest = useRef({ key, sent, closed });
  latest.current = { key, sent, closed };
  const saveDraft = () => {
    const { key, sent, closed } = latest.current;
    if (closed || key === savedKey.current) return;
    savedKey.current = key;
    save.mutate({ messageId: message.id, answers: sent });
  };
  useEffect(() => {
    if (closed || key === savedKey.current) return;
    const timer = setTimeout(saveDraft, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [key, closed]);
  // Going, as when the dialog closes, the content saves the answers the delay still holds.
  useEffect(() => saveDraft, []);

  // Sending the same answers again keeps the submission's id, so a retry after a lost answer is stored once.
  const submission = useRef<{ key: string; clientId: string } | null>(null);
  const unchanged = submitted !== null && key === JSON.stringify(sentAnswers(form, byItem(submitted.answers)));
  const send = () => {
    const clientId = submission.current?.key === key ? submission.current.clientId : randomId();
    submission.current = { key, clientId };
    submit.mutate(
      { messageId: message.id, answers: sent, clientId },
      {
        onSuccess: () => {
          // The server makes the submitted answers the draft.
          savedKey.current = key;
          onClose?.();
        },
      },
    );
  };

  const answer = (id: string, value: ChatFormAnswer | null) =>
    setGiven((current) => {
      const next = { ...current };
      if (value === null) delete next[id];
      else next[id] = value;
      return next;
    });
  const answerRest = () =>
    setGiven((current) => {
      const next = { ...current };
      for (const item of form.items) {
        if (item.recommend !== null && sentAnswer(item, current[item.id]) === null) {
          next[item.id] = { item: item.id, choice: item.recommend, text: null };
        }
      }
      return next;
    });
  const tabs = [...form.items.map((item) => item.id), REVIEW];
  const index = tabs.indexOf(tab);
  const item = form.items.find((candidate) => candidate.id === tab);
  const progress = (
    <span className="flex flex-wrap gap-x-2">
      <span>{t.answered(sent.length, form.items.length)}</span>
      {!closed && (save.isPending ? <span>{t.saving}</span> : save.isSuccess && <span>{t.saved}</span>)}
    </span>
  );

  return (
    <>
      {onClose === undefined ? (
        <div className="flex flex-col gap-0.5 pb-1">
          <p className="font-medium break-words-keep">{breakAtHyphens(form.title)}</p>
          <div className="text-xs text-muted-foreground">{progress}</div>
        </div>
      ) : (
        <DialogHeader title={<span className="break-words-keep">{breakAtHyphens(form.title)}</span>} subtitle={progress} onOpenChange={(open) => !open && onClose()} />
      )}
      <TabList
        role="tablist"
        aria-label={t.questions}
        size="sm"
        hasDivider
        value={tab}
        onChange={setTab}
        className="shrink-0 max-md:[&_[role=tab]]:min-h-11"
      >
        {form.items.map((formItem, position) => (
          <Tab
            key={formItem.id}
            value={formItem.id}
            label={t.itemLabel(position + 1)}
            panelId={panelId}
            endContent={<AnswerMark answered={sentAnswer(formItem, answers[formItem.id]) !== null} />}
          />
        ))}
        <Tab value={REVIEW} label={t.review} panelId={panelId} />
      </TabList>
      {/* Keyed by the tab, so each tab opens scrolled to its top. In the dialog, outside a phone's full-screen sheet,
          the panel keeps one height, so the dialog stays put as the tabs change; a shorter window shrinks it. Inline,
          it takes the height of what it shows. */}
      <div
        key={tab}
        id={panelId}
        role="tabpanel"
        aria-label={item === undefined ? t.review : t.itemLabel(index + 1)}
        className={cn(
          "py-4",
          onClose !== undefined && "min-h-0 flex-1 overflow-y-auto overscroll-contain md:h-120 md:flex-auto",
        )}
      >
        {item === undefined ? (
          <ReviewPanel
            state={state}
            answers={answers}
            closed={closed}
            onShow={setTab}
            onAnswerRest={answerRest}
          />
        ) : (
          <ItemPanel
            item={item}
            answer={answers[item.id]}
            readOnly={closed}
            textLimit={TEXT_LIMIT}
            onAnswer={(value) => answer(item.id, value)}
          />
        )}
      </div>
      {save.isError && (
        <p role="alert" className="shrink-0 pb-2 text-xs break-words-keep text-destructive">
          {breakAtHyphens(t.saveFailed(errorMessage(save.error, m)))}
        </p>
      )}
      {submit.isError && (
        <p role="alert" className="shrink-0 pb-2 text-xs break-words-keep text-destructive">
          {breakAtHyphens(t.submitFailed(errorMessage(submit.error, m)))}
        </p>
      )}
      {/* In the dialog, a line sets the buttons apart as its footer. */}
      <div className={cn("flex shrink-0 flex-wrap items-center gap-2", onClose !== undefined && "border-t pt-3")}>
        <Button variant="ghost" label={t.previous} isDisabled={index === 0} onClick={() => setTab(tabs[index - 1])} />
        {item !== undefined ? (
          <Button variant="secondary" className="ml-auto" label={t.next} onClick={() => setTab(tabs[index + 1])} />
        ) : (
          !closed && (
            <Button
              variant="primary"
              className="ml-auto"
              label={submit.isPending ? t.submitting : submitted === null ? t.submit : t.submitChanges}
              isDisabled={sent.length < form.items.length || unchanged || submit.isPending}
              changesData
              onClick={send}
            />
          )
        )}
      </div>
    </>
  );
}

/**
 * The form's dialog, a full-screen sheet on a phone, with the form's content (`FormContent`) under its header. It
 * waits for a submission under way before it closes.
 */
function FormDialog({
  message,
  state,
  save,
  onClose,
}: {
  message: ChatMessage;
  state: ChatFormState;
  /** The card's saving of the draft, which outlives the dialog to report a save that closing it failed. */
  save: ReturnType<typeof useSaveChatFormDraft>;
  onClose: () => void;
}) {
  const { locale, m } = useI18n();
  const narrow = useNarrow();
  const submit = useSubmitChatForm();
  const close = () => {
    if (!submit.isPending) onClose();
  };
  useCloseOnBack(true, close);
  return (
    <InternationalizationProvider
      locale={locale === "ko" ? "ko-KR" : locale}
      messages={controlMessages}
      overrides={{ [locale]: { "@astryx.dialog.close": m.common.close } }}
    >
      <Dialog
        isOpen
        onOpenChange={(open) => !open && close()}
        purpose="form"
        variant={narrow ? "fullscreen" : "standard"}
        width={640}
        maxHeight="calc(100dvh - 4rem)"
      >
        <FormContent message={message} state={state} save={save} submit={submit} onClose={close} />
      </Dialog>
    </InternationalizationProvider>
  );
}

/**
 * What an agent's message with a form shows in place of its text and choices: the form's title, how many of its
 * items are answered (by the submission, else by the draft), whether it was submitted or closed, and a button that
 * opens the form's dialog. The card keeps the draft's saving, so a save that closing the dialog failed shows here.
 */
export function FormCard({ message, state }: { message: ChatMessage; state: ChatFormState }) {
  const m = useMessages();
  const t = m.chat.form;
  const [open, setOpen] = useState(false);
  const save = useSaveChatFormDraft();
  const closed = message.actionsClosed !== null;
  const answered = (state.submitted?.answers ?? state.draft).length;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <ClipboardList aria-hidden className="mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="font-medium break-words-keep">{breakAtHyphens(state.form.title)}</p>
          <p className="text-xs text-muted-foreground">{t.answered(answered, state.form.items.length)}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {closed ? (
          <Badge variant={toneBadges.neutral} icon={<Lock aria-hidden className="size-3 shrink-0" />} label={t.closed} />
        ) : (
          state.submitted !== null && <Badge variant={toneBadges.success} label={t.submitted} />
        )}
        <Button
          size="sm"
          variant={closed || state.submitted !== null ? "secondary" : "primary"}
          className="ml-auto pointer-coarse:min-h-11"
          label={t.open}
          onClick={() => setOpen(true)}
        />
      </div>
      {save.isError && !open && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {breakAtHyphens(t.saveFailed(errorMessage(save.error, m)))}
        </p>
      )}
      {open && <FormDialog message={message} state={state} save={save} onClose={() => setOpen(false)} />}
    </div>
  );
}
