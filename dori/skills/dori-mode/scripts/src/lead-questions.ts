import { join } from "node:path";
import { readJsonState, replaceFileDurable } from "./durable-write.ts";
import { sha256 } from "./hash.ts";
import { parseToodoRef, TOODO_THREAD_REF, type ToodoChat, toodoRef } from "./messenger/toodo-chat.ts";
import type { OwnerDecision } from "./decision-store.ts";
import { parseAnswerForm } from "./decision-inbound.ts";
import { answeredLine, type DecisionContext, openOwnerDecision, toolQuestionsSpec } from "./owner-decisions.ts";
import { redactSecrets } from "./redact.ts";
import { DECISION_OPTIONS_MIN, LEAD_QUESTION_TOOL_DOC, toolQuestionChoices, toolQuestionItems } from "./runner/decision-text.ts";
import type { OmoWatch } from "./runner/omo-watch.ts";

type Calls = ReturnType<OmoWatch["questions"]>;
type Context = Omit<DecisionContext, "toodo"> & { readonly toodo: () => ToodoChat };
type Steer = (text: string, key: string, current: (session: string) => boolean) => Promise<boolean>;

/** Only the supervisor writes this ref. The normal decision post reopens a closed thread before sending its card. */
const questionThread = async (dir: string, chat: ToodoChat): Promise<string> => {
  const path = join(dir, "lead-question-thread.json");
  const saved = readJsonState(path, "LEAD_QUESTION_THREAD",
    (value): value is string => typeof value === "string" && TOODO_THREAD_REF.test(value), "no thread");
  const ref = toodoRef(await chat.leadQuestionThread(saved ? parseToodoRef(saved).id : undefined));
  if (ref !== saved) replaceFileDurable(path, JSON.stringify(ref), 0o600);
  return ref;
};

/**
 * Keep the watch's live view: a tool end invalidates a steer even during session lookup. The card outlives the call.
 * One question tool call is one decision: one question is a single-item card, several questions are one form with an
 * item per question, and a call that cannot be shown whole is refused whole.
 */
export class LeadQuestions {
  private session?: string;
  private calls: Calls = new Map();
  /** The decision each call opened, or null once the call was refused. */
  private readonly decisions = new Map<string, string | null>();

  constructor(private readonly steer: Steer) {}

  get asking(): boolean { return this.calls.size > 0; }

  /** Session resolution can race a new call, a timeout or a lead restart. */
  matches(session: string, decision: string | undefined): boolean {
    return decision ? this.session === session && this.pending === decision : !this.asking;
  }

  get pending(): string | undefined {
    for (const call of this.calls.keys()) {
      const id = this.decisions.get(call);
      if (id) return id;
    }
    return undefined;
  }

  /** The inbox event survives a timeout or restart. Only a call still waiting for this card gets an extra steer. */
  async answer(d: OwnerDecision, typed?: string): Promise<void> {
    if (d.source !== "lead" || d.doc !== LEAD_QUESTION_TOOL_DOC || !d.answers) return;
    const session = this.session;
    const call = [...this.calls.keys()].find((key) => this.decisions.get(key) === d.id);
    if (!session || !call) return;
    const current = (id: string) => id === session && id === this.session && this.calls.has(call)
      && this.decisions.get(call) === d.id;
    // A form decision (a call with several questions) answers every item at once; its answer text lists them all.
    if (d.options.length === 0) {
      if (!d.answers.some((a) => a.form !== undefined)) return;
      const text = `[dori] Owner answered ${redactSecrets(answeredLine(d))}`;
      await this.steer(text, `decision-${d.id}-r${d.answers.length}`, current);
      return;
    }
    // A typed reply is stored by reference only. Include its value in this steer without persisting its body.
    const last = d.answers.at(-1);
    if (!last) return;
    const parsed = typed === undefined ? undefined : parseAnswerForm({ content: typed, attachments: [] });
    const choice = parsed && "choice" in parsed ? parsed.choice : undefined;
    const value = typed === undefined ? last : choice && choice <= d.options.length
      ? { ...last, choice } : { ...last, text: typed };
    const text = `[dori] Owner answered ${redactSecrets(answeredLine({ ...d, answers: [value] }))}`;
    await this.steer(text, `decision-${d.id}-r${d.answers.length}`, current);
  }

  async sample(ctx: Context, session: string | undefined, calls: Calls): Promise<void> {
    if (session !== this.session) this.decisions.clear();
    this.session = session;
    this.calls = calls;
    for (const call of this.decisions.keys()) if (!calls.has(call)) this.decisions.delete(call);
    if (!session) return;
    for (const [call, questions] of calls) {
      if (this.decisions.has(call)) continue;
      const [only] = questions;
      const whole = questions.length > 1;
      // A single question keeps its per-index source ref, so a decision an older supervisor opened is still found.
      const sourceRef = sha256(JSON.stringify(whole ? [session, call] : [session, call, 0]));
      const items = whole ? toolQuestionItems(questions, "lead") : undefined;
      const spec = whole
        ? items && toolQuestionsSpec({ doc: LEAD_QUESTION_TOOL_DOC, items })
        : only && !only.truncated && only.options.length >= DECISION_OPTIONS_MIN ? toolQuestionChoices(only, "lead") : undefined;
      if (!spec) {
        const delivered = await this.steer(
          "[dori] Not sent to the owner: a question needs 2-9 options. Ask again with options, or use dori decision open.",
          `lead-question:${sourceRef}`, (id) => id === session && id === this.session && this.calls.has(call),
        );
        if (delivered) this.decisions.set(call, null);
        continue;
      }
      const thread = await questionThread(ctx.config.stateDir, ctx.toodo());
      const { decision } = await openOwnerDecision(ctx, { ...spec, source: "lead", sourceRef, thread });
      this.decisions.set(call, decision.id);
    }
  }
}
