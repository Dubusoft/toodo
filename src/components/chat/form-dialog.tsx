import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, Clock, Lock } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextArea } from "@astryxdesign/core/TextArea";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { AnswerFiles, FormFilesLane, withPath } from "@/components/lane-conversation/lane-files";
import { toneBadges } from "@/components/task-common";
import { When } from "@/components/when";
import type { ChatForm, ChatFormAnswer, ChatFormItem, ChatFormState, ChatMessage } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { fill, useMessages } from "@/lib/i18n";
import { useDismissChatForm, useSaveChatFormDraft, useSubmitChatForm } from "@/lib/queries";
import { randomId } from "@/lib/random-id";
import { toneText } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/** How long the form waits after the last change before it saves the answers as its draft. */
const DRAFT_DELAY_MS = 600;
/**
 * The most characters a text answer takes. The field counts UTF-16 units, never fewer than the characters the server
 * counts, so no text the field takes is refused for its length.
 */
const TEXT_LIMIT = 1000;
/** The value of the review tab, which no item can take: an item's id has no colon. */
const REVIEW = ":review";

// A row of the review, as the chat's other lists draw theirs.
const reviewRow =
  "flex w-full min-w-0 items-baseline gap-3 rounded-md px-2 py-1.5 text-left hover:bg-muted pointer-coarse:min-h-11 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/** The answers given so far, by item id. A text answer keeps what was typed, spaces and all, until it is sent. */
type Answers = Readonly<Record<string, ChatFormAnswer>>;

function byItem(answers: readonly ChatFormAnswer[]): Answers {
  return Object.fromEntries(answers.map((answer) => [answer.item, answer]));
}

/** What `answer` sends for `item`: its option, or its text trimmed; nothing while it has neither. A one-time value the
 * server erased is still an answer. */
function sentAnswer(item: ChatFormItem, answer: ChatFormAnswer | undefined): ChatFormAnswer | null {
  if (answer === undefined) return null;
  if (answer.choice !== null) return { item: item.id, choice: answer.choice, text: null };
  const text = answer.text?.trim() ?? "";
  return text === "" && !isErased(item, answer) ? null : { item: item.id, choice: null, text };
}

/** Whether `answer` was a one-time value, which the server empties when the form closes. */
function isErased(item: ChatFormItem, answer: ChatFormAnswer): boolean {
  return item.oneTime === true && answer.text === "";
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
 * One item of the form: its question, the details that explain it, and its options with the suggested one marked and
 * each one's description, when it has one, under it, then, when the item takes one, a text in the person's own words.
 * Choosing an option clears the text and writing a text clears the option, so an item has one answer. Read-only, it
 * shows the text field only for a text answer. An item with no options, which takes only a text, shows no option list;
 * in an open lane's conversation (`FormFilesLane`) it takes files too, unless it asks for a one-time value: each goes to
 * the lane's machine at once, and its path there into the text.
 * Dori's decision card asks its one question with it too (`DecisionPanel`), the card's text in the question's place.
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
  const filesLane = useContext(FormFilesLane);
  // Files are added while the owner types on, so a path joins the text as it is by then.
  const latest = useRef(text);
  latest.current = text;
  const addPath = (path: string) => {
    latest.current = withPath(latest.current, path);
    onAnswer({ item: item.id, choice: null, text: latest.current });
  };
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
      {item.options.length > 0 && (
        <RadioList
          label={item.question}
          isLabelHidden
          value={choice === null ? "" : String(choice)}
          isDisabled={readOnly}
          onChange={(value) => onAnswer({ item: item.id, choice: Number(value), text: null })}
        >
          {item.options.map((_, index) => {
            const description = item.optionDescriptions?.[index] ?? null;
            return (
              <RadioListItem
                key={index}
                value={String(index + 1)}
                label={<OptionLabel item={item} choice={index + 1} />}
                // The row's muted second line, which also describes the option's radio to a screen reader.
                description={
                  description === null ? undefined : (
                    <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(description)}</span>
                  )
                }
                align="first-line"
                // Under a finger each option row is 44px tall, as the form's tabs and review rows are.
                className="pointer-coarse:py-3"
              />
            );
          })}
        </RadioList>
      )}
      {item.allowText && (!readOnly || text !== "") && (
        <TextArea
          label={t.ownAnswer}
          // The hint says a text clears the option chosen above, which an item with no options has none of.
          description={
            readOnly ? undefined : item.oneTime ? t.oneTimeHint : item.options.length === 0 ? undefined : t.ownAnswerHint
          }
          value={text}
          rows={3}
          htmlMaxLength={textLimit}
          isReadOnly={readOnly}
          onChange={(value) => onAnswer(value === "" ? null : { item: item.id, choice: null, text: value })}
        />
      )}
      {filesLane !== null && item.allowText && !readOnly && item.options.length === 0 && !item.oneTime && (
        <AnswerFiles laneKey={filesLane} onPath={addPath} />
      )}
    </div>
  );
}

/** How the review shows an item's answer: its option, its text in quotes, that its one-time value was erased, or that
 * it has none yet. */
function ReviewAnswer({ item, answer }: { item: ChatFormItem; answer: ChatFormAnswer | null }) {
  const t = useMessages().chat.form;
  if (answer === null)
    return (
      <span className={cn("flex items-center gap-1", toneText.attention)}>
        <CircleAlert aria-hidden className="size-3.5 shrink-0" />
        {t.notAnswered}
      </span>
    );
  if (isErased(item, answer)) return <span className="text-muted-foreground">{t.oneTimeErased}</span>;
  if (answer.choice === null)
    return <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(t.ownAnswerShown(answer.text ?? ""))}</span>;
  return <OptionLabel item={item} choice={answer.choice} />;
}

/**
 * Every item's answer, each opening its item's tab, an unanswered one flagged, then a field for a note the person adds
 * to the whole submission. While the form takes answers, a line says how many are left, beside a button that answers
 * the rest with what the agent suggests; an item it suggests nothing for stays unanswered. A submitted form says when,
 * that it closes once the agent takes the answers, and that changing an answer and submitting again corrects them,
 * a closed one that its answers no longer change, or that it was closed without answering when its newest submission
 * answers nothing. Closed, the note is read-only, and shows only when the submission has one.
 */
function ReviewPanel({
  state,
  answers,
  note,
  closed,
  onShow,
  onAnswerRest,
  onNote,
}: {
  state: ChatFormState;
  answers: Answers;
  /** The note as typed, spaces and all, until it is sent; closed, the one submitted. */
  note: string;
  closed: boolean;
  onShow: (item: string) => void;
  onAnswerRest: () => void;
  onNote: (note: string) => void;
}) {
  const t = useMessages().chat.form;
  const { form, submitted } = state;
  const left = form.items.filter((item) => sentAnswer(item, answers[item.id]) === null);
  return (
    <div className="flex flex-col gap-3 text-sm">
      {closed ? (
        <p className="flex items-center gap-1.5 text-muted-foreground">
          <Lock aria-hidden className="size-3.5 shrink-0" />
          {submitted?.answers.length === 0 ? t.dismissedNote : t.closedNote}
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
              <span className="min-w-8 shrink-0 font-medium">{t.itemLabel(index + 1, form.items.length)}</span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="line-clamp-2 text-xs text-muted-foreground break-words-keep">{breakAtHyphens(item.question)}</span>
                <ReviewAnswer item={item} answer={sentAnswer(item, answers[item.id])} />
              </span>
            </button>
          </li>
        ))}
      </ol>
      {(!closed || note !== "") && (
        <TextArea
          label={t.addNote}
          // The hint says the note goes with the answers, which a closed form no longer sends.
          description={closed ? undefined : t.addNoteHint}
          value={note}
          rows={3}
          htmlMaxLength={TEXT_LIMIT}
          isReadOnly={closed}
          onChange={onNote}
        />
      )}
    </div>
  );
}

/**
 * The form of an agent's message, which the chat and a lane's conversation show inline in place of the message's text,
 * under a plain line with the form's title: a tab for each item, named by its place in the form (`1/3`) and marked once
 * it is answered, then a review of every answer, with a note the person may add to them all, that submits them all at
 * once. Answers are saved as the form's draft once they rest for DRAFT_DELAY_MS, and when the content goes, so the form
 * opens again with them on any device, except a one-time value, which only a submission sends.
 * It opens at the first item not yet answered, or at the review once every item
 * is or the form was submitted. The note is no part of the draft: the content opens with the newest submission's note,
 * and a note written since goes only with a submission, trimmed, or as null while it is blank. A submitted form takes
 * a new submission, which corrects it, until the agent closes it, and a changed note makes one as a changed answer
 * does; closed, it shows the answers and the note submitted and takes no change. Once the answers are submitted, the
 * content stays at the review, which then says when they were. While the form takes answers, a button under every tab
 * closes it without answering, as a submission of no answers and no note that closes it too, and the content goes to
 * the review, which then says so. Until the agent closes it, the submit button reads "Submitted" and stays disabled
 * while the answers and note are those submitted, and "Submit changes" once either changes. While the form takes
 * answers, the agent's notice, when it set one, shows as plain text under the title and progress on every tab, such as
 * that it went on without the answers; a closed form shows none.
 */
export function FormContent({ message, state }: { message: ChatMessage; state: ChatFormState }) {
  const m = useMessages();
  const t = m.chat.form;
  const save = useSaveChatFormDraft();
  const submit = useSubmitChatForm();
  const dismiss = useDismissChatForm();
  const panelId = useId();
  const { form, submitted } = state;
  const closed = message.actionsClosed !== null;
  // A server older than the notice sends none.
  const notice = closed ? "" : (state.notice?.trim() ?? "");
  const isOneTime = (answer: ChatFormAnswer) => form.items.some((item) => item.oneTime && item.id === answer.item);
  // The draft holds no one-time value; the newest submission does until the form closes.
  const [given, setGiven] = useState<Answers>(() =>
    byItem([...state.draft, ...(submitted?.answers.filter(isOneTime) ?? [])]),
  );
  // Closed, the form shows the answers submitted, even when it closed while the content showed others.
  const answers = closed ? byItem(submitted?.answers ?? state.draft) : given;
  // The note starts as the newest submission's; closed, the form shows the one submitted, as it does the answers.
  const [written, setWritten] = useState(() => submitted?.note ?? "");
  const note = closed ? (submitted?.note ?? "") : written;
  const [tab, setTab] = useState(() =>
    closed || submitted !== null
      ? REVIEW
      : (form.items.find((item) => sentAnswer(item, answers[item.id]) === null)?.id ?? REVIEW),
  );
  const sent = sentAnswers(form, answers);
  const key = JSON.stringify(sent);
  const drafted = sent.filter((answer) => !isOneTime(answer));
  const draftKey = JSON.stringify(drafted);
  // The draft the server holds, as far as the content knows: the one it opened with, then each one it saved.
  const savedKey = useRef(draftKey);
  // The draft is saved while the form takes answers: not once it is closed, nor while a person closes it without
  // answering, since the server refuses a draft once the form is closed.
  const drafting = !closed && !dismiss.isPending && !dismiss.isSuccess;
  const latest = useRef({ draftKey, drafted, drafting });
  latest.current = { draftKey, drafted, drafting };
  const saveDraft = () => {
    const { draftKey, drafted, drafting } = latest.current;
    if (!drafting || draftKey === savedKey.current) return;
    savedKey.current = draftKey;
    save.mutate({ messageId: message.id, answers: drafted });
  };
  useEffect(() => {
    if (!drafting || draftKey === savedKey.current) return;
    const timer = setTimeout(saveDraft, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draftKey, drafting]);
  // Going, the content saves the answers the delay still holds.
  useEffect(() => saveDraft, []);

  // The note sends its text trimmed, or null while it is blank, as a text answer does.
  const sentNote = note.trim() === "" ? null : note.trim();
  // Sending the same answers with the same note again keeps the submission's id, so a retry after a lost answer is
  // stored once; with another note, it is a new submission.
  const sending = JSON.stringify([sent, sentNote]);
  const submission = useRef<{ key: string; clientId: string } | null>(null);
  // A server older than the note sends none with its submission, which is no note.
  const unchanged =
    submitted !== null &&
    key === JSON.stringify(sentAnswers(form, byItem(submitted.answers))) &&
    sentNote === (submitted.note ?? null);
  const send = () => {
    const clientId = submission.current?.key === sending ? submission.current.clientId : randomId();
    submission.current = { key: sending, clientId };
    submit.mutate(
      { messageId: message.id, answers: sent, clientId, note: sentNote },
      {
        onSuccess: () => {
          // The server makes the submitted answers the draft.
          savedKey.current = draftKey;
        },
      },
    );
  };
  // Closing the form again keeps the closing's id, so a retry after a lost answer is stored once.
  const dismissal = useRef<string | null>(null);
  const dismissForm = () => {
    dismissal.current ??= randomId();
    dismiss.mutate({ messageId: message.id, clientId: dismissal.current }, { onSuccess: () => setTab(REVIEW) });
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
      <div className="flex flex-col gap-0.5 pb-1">
        <p className="font-medium break-words-keep">{breakAtHyphens(form.title)}</p>
        <div className="text-xs text-muted-foreground">{progress}</div>
        {notice !== "" && (
          <p role="status" className={cn("flex items-start gap-1.5 text-xs", toneText.attention)}>
            <Clock aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 whitespace-pre-wrap break-words-keep">{breakAtHyphens(notice)}</span>
          </p>
        )}
      </div>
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
            label={t.itemLabel(position + 1, form.items.length)}
            panelId={panelId}
            endContent={<AnswerMark answered={sentAnswer(formItem, answers[formItem.id]) !== null} />}
          />
        ))}
        <Tab value={REVIEW} label={t.review} panelId={panelId} />
      </TabList>
      {/* Keyed by the tab, so each tab opens at its top; it takes the height of what it shows. */}
      <div
        key={tab}
        id={panelId}
        role="tabpanel"
        aria-label={item === undefined ? t.review : t.itemLabel(index + 1, form.items.length)}
        className="py-4"
      >
        {item === undefined ? (
          <ReviewPanel
            state={state}
            answers={answers}
            note={note}
            closed={closed}
            onShow={setTab}
            onAnswerRest={answerRest}
            onNote={setWritten}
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
      {dismiss.isError && (
        <p role="alert" className="shrink-0 pb-2 text-xs break-words-keep text-destructive">
          {breakAtHyphens(t.dismissFailed(errorMessage(dismiss.error, m)))}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button variant="ghost" label={t.previous} isDisabled={index === 0} onClick={() => setTab(tabs[index - 1])} />
        {item !== undefined ? (
          <Button variant="secondary" className="ml-auto" label={t.next} onClick={() => setTab(tabs[index + 1])} />
        ) : (
          !closed && (
            <Button
              variant="primary"
              className="ml-auto"
              label={
                submit.isPending
                  ? t.submitting
                  : submitted === null
                    ? t.submit
                    : unchanged
                      ? t.submittedButton
                      : t.submitChanges
              }
              isDisabled={sent.length < form.items.length || unchanged || submit.isPending || dismiss.isPending}
              changesData
              onClick={send}
            />
          )
        )}
      </div>
      {/* A row of its own, so on a phone it crowds neither the way through the form nor its submission. */}
      {!closed && (
        <div className="flex shrink-0 pt-2">
          <Button
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={t.dismiss}
            isLoading={dismiss.isPending}
            isDisabled={submit.isPending}
            changesData
            onClick={dismissForm}
          />
        </div>
      )}
    </>
  );
}
