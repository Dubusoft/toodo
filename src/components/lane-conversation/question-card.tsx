import { useId, useState } from "react";
import { MessageCircleQuestion, SquareTerminal } from "lucide-react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { LANE_SEND_TEXT_MAX } from "@/lib/lane-conversation";
import { toneText } from "@/lib/status-styles";
import type { SupervisorLaneQuestion } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import { answerLaneQuestion } from "@/web/lane-conversation";

/**
 * What became of the owner's answer to the prompt a lane shows: under way, or taken by the lane, with the option it
 * picked (`null` for an answer in the owner's own words); too late, as the lane no longer showed the prompt (`stale`);
 * refused, as the owner holds the lane's terminal (`takeover`) or its runner cannot answer prompts (`unsupported`); or
 * failed, with why.
 */
type Answering =
  | { readonly state: "sending" | "answered"; readonly option: number | null }
  | { readonly state: "stale" | "takeover" | "unsupported" }
  | { readonly state: "failed"; readonly reason: string };

/**
 * The question or approval prompt lane `laneKey` waits on (`question`), as a card in its composer's place that the
 * owner answers as they would in the lane's terminal (`answerLaneQuestion`): a line with the prompt's header, else that
 * the lane waits for an answer, and how many questions it holds when it asks several in turn; the question; a button
 * for each of its options; and, when the prompt takes one, a field for an answer in the owner's own words, trimmed and
 * at most LANE_SEND_TEXT_MAX characters. An answer names the prompt by its key, so the lane's runner presses nothing
 * once its screen shows another. While an answer is under way the card takes no other. Once the lane took it, or no
 * longer showed the prompt (`stale`), the card says so and takes none until the lane shows another prompt or none:
 * callers key the card by the prompt's key, so the next prompt starts a new one. A refusal or a failure says why, and
 * the card takes an answer again. The terminal, which shows the prompt as it is, opens from the card at any time
 * (`onShowTerminal`).
 */
export function QuestionCard({
  laneKey,
  question,
  onShowTerminal,
}: {
  laneKey: string;
  question: SupervisorLaneQuestion;
  onShowTerminal: () => void;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const questionId = useId();
  const [own, setOwn] = useState("");
  const [answering, setAnswering] = useState<Answering | null>(null);
  const sending = answering?.state === "sending";
  // An answer under way, taken, or too late leaves nothing to answer here until the lane shows another prompt.
  const settled = sending || answering?.state === "answered" || answering?.state === "stale";
  const chosen = answering?.state === "sending" || answering?.state === "answered" ? answering.option : undefined;
  const text = own.trim();
  const tooLong = text.length > LANE_SEND_TEXT_MAX;
  const answer = async (choice: { readonly option: number } | { readonly text: string }) => {
    if (settled) return;
    const option = "option" in choice ? choice.option : null;
    setAnswering({ state: "sending", option });
    let outcome: Answering;
    try {
      const reply = await answerLaneQuestion(laneKey, { question: question.key, ...choice });
      outcome = reply.ok
        ? { state: "answered", option }
        : reply.code === "stale" || reply.code === "takeover" || reply.code === "unsupported"
          ? { state: reply.code }
          : { state: "failed", reason: reply.error };
    } catch (error) {
      outcome = { state: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
    }
    setAnswering(outcome);
  };
  const problem =
    answering?.state === "takeover"
      ? t.answerTakeover
      : answering?.state === "unsupported"
        ? t.answerUnsupported
        : answering?.state === "failed"
          ? t.answerFailed(answering.reason)
          : null;
  return (
    <div role="region" aria-label={t.questionLabel} className="flex shrink-0 flex-col gap-2 border-t px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {/* The space keeps the header and the count apart where the line is read as one text. */}
        <p className={cn("flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-x-1.5 text-xs", toneText.attention)}>
          <MessageCircleQuestion aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 font-medium break-words-keep">{breakAtHyphens(question.header ?? t.questionTitle)}</span>
          {question.pending > 1 && (
            <>
              {" "}
              <span className="text-muted-foreground tabular-nums">{t.questionCount(question.pending)}</span>
            </>
          )}
        </p>
        <Button
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          label={t.openTerminal}
          icon={<SquareTerminal />}
          onClick={onShowTerminal}
        />
      </div>
      {/* A long question scrolls in a box of its own, leaving the conversation its room. */}
      <p id={questionId} className="max-h-32 overflow-y-auto text-sm whitespace-pre-wrap break-words-keep">
        {breakAtHyphens(question.text)}
      </p>
      {question.options.length > 0 && (
        <div role="group" aria-labelledby={questionId} className="flex flex-wrap gap-2">
          {question.options.map((option, index) => (
            <Button
              key={index}
              changesData
              size="sm"
              // The option picked stands out while it goes and once the lane took it.
              variant={chosen === index ? "primary" : "secondary"}
              className="max-w-full max-md:min-h-11"
              label={option}
              isLoading={sending && chosen === index}
              isDisabled={settled && !(sending && chosen === index)}
              onClick={() => void answer({ option: index })}
            />
          ))}
        </div>
      )}
      {question.ownAnswer && (
        <form
          className="flex items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (text !== "" && !tooLong) void answer({ text });
          }}
        >
          <TextInput
            size="sm"
            label={t.ownAnswer}
            isLabelHidden
            placeholder={t.ownAnswerPlaceholder}
            containerClassName="min-w-0 flex-1"
            controlClassName="max-md:min-h-11"
            value={own}
            onChange={setOwn}
            isDisabled={settled}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="shrink-0 max-md:min-h-11"
            label={t.answer}
            isLoading={sending && chosen === null}
            isDisabled={text === "" || tooLong || (settled && !(sending && chosen === null))}
          />
        </form>
      )}
      {tooLong && (
        <p role="status" className="text-xs break-words-keep text-destructive">
          {t.tooLong(text.length, LANE_SEND_TEXT_MAX)}
        </p>
      )}
      {question.options.length === 0 && !question.ownAnswer && (
        <p className="text-xs break-words-keep text-muted-foreground">{t.askingHint}</p>
      )}
      {answering?.state === "answered" && (
        <p role="status" className={cn("text-xs break-words-keep", toneText.success)}>
          {t.answered}
        </p>
      )}
      {answering?.state === "stale" && (
        <p role="status" className="text-xs break-words-keep text-muted-foreground">
          {t.answerStale}
        </p>
      )}
      {problem !== null && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {breakAtHyphens(problem)}
        </p>
      )}
    </div>
  );
}
