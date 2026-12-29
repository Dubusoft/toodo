import { Suspense, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, Lock } from "lucide-react";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { ItemPanel } from "@/components/chat/form-dialog";
import { Markdown } from "@/components/task-common";
import { commands, type ChatFormAnswer, type ChatFormItem, type ChatMessage, type ChatPlace } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { queryKeys, unwrap, useChooseChatAction } from "@/lib/queries";
import { randomId } from "@/lib/random-id";

/**
 * The longest answer in the owner's own words a Dori decision takes, in UTF-16 code units: Dori's DECISION_TEXT_MAX
 * (decision-store.ts), which holds such an answer to it.
 */
export const DECISION_TEXT_MAX = 2000;

/** A Dori decision card's button key, as Dori writes it (TOODO_CHOICE_KEY): `d17:2`, for option 2 of decision d17. */
const DECISION_KEY = /^d(\d{1,9}):[1-9]$/;

/** An answer in the owner's own words to a Dori decision, as Dori reads it (parseAnswerForm): `d17: <text>`. */
const OWN_WORDS = /^d(\d{1,9}):\s*(\S[\s\S]*)$/i;

/** The id of decision `digits` as Dori names it, by their number: `017` is `d17`. */
const decisionId = (digits: string) => `d${Number(digits)}`;

/** The decision a Dori decision card `message` asks, such as `d17`, named by its buttons' keys; else `null`. */
export function decisionOf(message: ChatMessage): string | null {
  for (const action of message.actions) {
    const key = DECISION_KEY.exec(action.key);
    if (key !== null) return decisionId(key[1]);
  }
  return null;
}

/**
 * The option a Dori decision card's button offers, as the decision dialog lists it: Dori puts the option's number
 * before it (toodoCardActions, `N. <option>`), and the dialog numbers its options itself, so `2. Redis` is `Redis`.
 */
const optionOf = (label: string, option: number) =>
  label.startsWith(`${option}. `) ? label.slice(`${option}. `.length) : label;

/** Dori's marker after the recommended option in a decision card's text (toodoCardText): ` \u2190 <recommended>`. */
const RECOMMENDED_MARK = /\s*\u2190 \uCD94\uCC9C$/;

const collapseSpace = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The text `body` of a decision card without the paragraph that is the card's own options list: Dori writes the options
 * into the text as a numbered list, one line per option (`N. <option>`, the recommended one marked), and the panel
 * shows the options from the card's buttons `actions`, whose labels are those lines with spaces collapsed and cut to
 * a length ending with an ellipsis. Only a paragraph whose lines match the labels one for one goes; a text with no
 * such list stays whole.
 */
function withoutOptionsList(body: string, actions: ChatMessage["actions"]): string {
  const labels = actions.map((action) => action.label);
  const isList = (paragraph: string) => {
    const lines = paragraph.split("\n");
    return (
      lines.length === labels.length &&
      lines.every((line, index) => {
        const text = collapseSpace(line.replace(RECOMMENDED_MARK, ""));
        const label = labels[index];
        return label.endsWith("\u2026") ? text.startsWith(label.slice(0, -1)) : text === label;
      })
    );
  };
  const paragraphs = body.split(/\n\s*\n/);
  const found = paragraphs.findIndex(isList);
  return found === -1 || labels.length === 0 ? body : paragraphs.filter((_, index) => index !== found).join("\n\n");
}

/**
 * Dori's head of a request card, as it writes it (decision-toodo.ts, `tag` and `toodoCardText`): `[<tag> d17]`, where
 * the tag is the Korean word for request (\uC694\uCCAD), with the request's id as for a decision.
 */
export const REQUEST_TAG = "\uC694\uCCAD";
const REQUEST_HEAD = new RegExp(`^\\[${REQUEST_TAG} d(\\d{1,9})\\]`);

/**
 * The request a Dori request card `message` makes, such as `d17`: an agent message with no buttons and no form (a
 * request takes only words, so Dori gives its card none) whose first line starts with the request's head; else `null`.
 */
export function requestOf(message: ChatMessage): string | null {
  if (message.author !== "agent" || message.actions.length > 0 || message.form !== null) return null;
  const head = REQUEST_HEAD.exec(message.body.split("\n", 1)[0]);
  return head === null ? null : decisionId(head[1]);
}

/**
 * The decision the owner's chat `message` answers in their own words, and those words, as Dori reads them
 * (parseAnswerForm): a message with no attachments whose whole trimmed body is `d17: <text>`, the text trimmed and at
 * most DECISION_TEXT_MAX characters; `null` for another.
 */
export function ownWordsOf(message: ChatMessage): { readonly decision: string; readonly text: string } | null {
  const match = message.attachments.length === 0 ? OWN_WORDS.exec(message.body.trim()) : null;
  if (match === null) return null;
  const text = match[2].trim();
  return text.length <= DECISION_TEXT_MAX ? { decision: decisionId(match[1]), text } : null;
}

/**
 * Posts the owner's answer in their own words to Dori's decision or request `decision` (`d17`) to `place`, as the
 * message Dori takes for that answer: `d17: <text>` (`ownWordsOf`). `post` takes the text trimmed, and calls
 * `onPosted` once the chat was read again, as the chat reads it after a send, so that the answer shows by then. Posted
 * again unchanged, an answer goes under the same client id, so the chat stores it once should the first try have
 * reached the server.
 */
export function useOwnWords(decision: string, place: ChatPlace) {
  const queryClient = useQueryClient();
  // The body last sent and its client id, which sending that body again reuses.
  const sent = useRef<{ readonly body: string; readonly clientId: string } | null>(null);
  const answer = useMutation({
    mutationFn: (body: string) => {
      const clientId = sent.current?.body === body ? sent.current.clientId : randomId();
      sent.current = { body, clientId };
      return unwrap(commands.sendChatMessage(place, body, clientId, [], null));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
  const post = (text: string, onPosted: () => void) =>
    answer.mutate(`${decision}: ${text}`, {
      onSuccess: () => {
        sent.current = null;
        onPosted();
      },
    });
  return { post, sending: answer.isPending, error: answer.error };
}

/**
 * Under a field for the owner's own words, `text` as it would be posted: that it is longer than DECISION_TEXT_MAX
 * characters, which holds it back, else why the last post failed (`error`).
 */
export function OwnWordsNote({ text, error }: { text: string; error: Error | null }) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  if (text.length > DECISION_TEXT_MAX) {
    return (
      <p role="status" className="text-xs break-words-keep text-destructive">
        {t.tooLong(text.length, DECISION_TEXT_MAX)}
      </p>
    );
  }
  return error === null ? null : (
    <p role="alert" className="text-xs break-words-keep text-destructive">
      {breakAtHyphens(t.answerFailed(errorMessage(error, m)))}
    </p>
  );
}

/**
 * The mark of a decision the lead settled itself, no one having chosen on its card, and the answer the lead sent to
 * the lane (`note`) as Markdown under its label, all muted as a closed card's lines are.
 */
function LeadDecision({ note }: { note: string | null }) {
  const m = useMessages();
  return (
    <div className="flex flex-col gap-2 text-muted-foreground">
      <p className="flex items-center gap-1 text-xs">
        <Bot aria-hidden className="size-3 shrink-0" />
        {m.chat.decidedByLead}
      </p>
      {note !== null && (
        <dl className="flex flex-col gap-1">
          <dt className="text-xs font-medium">{m.chat.leadAnswer}</dt>
          <dd>
            <Suspense fallback={<span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(note)}</span>}>
              <Markdown source={note} variant="chat" />
            </Suspense>
          </dd>
        </dl>
      )}
    </div>
  );
}

/**
 * Dori's decision card `card`, which asks decision `decision` (`d17`), as the decision dialog asks one question
 * (`ItemPanel`): the card's text as Markdown in the question's place, left without its own list of the options since
 * they show below (`withoutOptionsList`), the labels of its buttons as the options with the one Dori recommends
 * marked, and, while the decision takes answers where it shows (`open`), a field for the owner's own words and one
 * button that answers with the option chosen, as the card's buttons do, or with the words, posted to `place`
 * (`useOwnWords`). The option chosen on the card shows chosen at first. Once the decision is closed, or where it takes
 * no answers, the options show read only with the one chosen on the card, and a closed decision says that its choice
 * was applied. A decision the lead settled itself while no one chose on the card (`decided`) shows the lead's option
 * as the one chosen, marked as the lead's, with the answer the lead sent to the lane (`LeadDecision`); a choice on the
 * card wins over the lead's.
 */
export function DecisionPanel({
  card,
  decision,
  place,
  open,
}: {
  card: ChatMessage;
  decision: string;
  place: ChatPlace;
  open: boolean;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const choose = useChooseChatAction();
  const words = useOwnWords(decision, place);
  // What the lead decided itself on the card, shown only while no one chose on the card: the owner's choice wins.
  const decided = card.chosen === null ? (card.decided ?? null) : null;
  // The option chosen on the card, else the one the lead decided, by its number among the options; 0 while none is.
  const chosen = card.actions.findIndex((action) => action.key === (card.chosen?.key ?? decided?.key)) + 1;
  const recorded: ChatFormAnswer | undefined =
    chosen === 0 ? undefined : { item: decision, choice: chosen, text: null };
  const [given, setGiven] = useState(recorded);
  // A closed decision takes no answer, nor does a card that takes no other choice once one is chosen.
  const readOnly = !open || card.actionsClosed !== null || (chosen !== 0 && !card.changeable);
  const answer = readOnly ? recorded : given;
  const recommended = card.actions.findIndex((action) => action.style === "primary") + 1;
  const question = withoutOptionsList(card.body, card.actions);
  const item: ChatFormItem = {
    id: decision,
    // It names the options for a screen reader, as the chat names a card's buttons; the card's text shows in its place.
    question: m.chat.choices,
    details: [],
    options: card.actions.map((action, index) => optionOf(action.label, index + 1)),
    recommend: recommended === 0 ? null : recommended,
    allowText: !readOnly,
  };
  const choice = answer?.choice ?? null;
  const text = answer === undefined || choice !== null ? "" : (answer.text ?? "").trim();
  const sending = choose.isPending || words.sending;
  // An option other than the one chosen on the card, or words short enough to post.
  const ready = choice === null ? text !== "" && text.length <= DECISION_TEXT_MAX : choice !== chosen;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || sending) return;
        if (choice !== null) {
          choose.mutate({ messageId: card.id, key: card.actions[choice - 1].key, clientId: randomId() });
        } else {
          // The field empties once the words went, unless the owner changed the answer meanwhile.
          words.post(text, () => setGiven((current) => (current === answer ? undefined : current)));
        }
      }}
    >
      <ItemPanel
        item={item}
        answer={answer}
        readOnly={readOnly}
        question={
          <Suspense fallback={<span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(question)}</span>}>
            <Markdown source={question} variant="chat" className="text-inherit" />
          </Suspense>
        }
        onAnswer={(value) => setGiven(value ?? undefined)}
      />
      {decided !== null && <LeadDecision note={decided.note} />}
      {!readOnly && (
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="primary"
            className="max-md:min-h-11"
            label={t.answer}
            isLoading={sending}
            isDisabled={!ready}
          />
        </div>
      )}
      <OwnWordsNote text={text} error={words.error} />
      {choose.isError && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {breakAtHyphens(m.chat.chooseFailed(choose.error.message))}
        </p>
      )}
      {card.actionsClosed !== null && (
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          <Lock aria-hidden className="size-3 shrink-0" />
          {m.chat.choiceApplied}
        </p>
      )}
    </form>
  );
}
