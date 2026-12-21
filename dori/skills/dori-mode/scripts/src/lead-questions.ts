import { join } from "node:path";
import { readJsonState, replaceFileDurable } from "./durable-write.ts";
import { sha256 } from "./hash.ts";
import { parseToodoRef, TOODO_THREAD_REF, type ToodoChat, toodoRef } from "./messenger/toodo-chat.ts";
import type { OwnerDecision } from "./decision-store.ts";
import { parseAnswerForm } from "./decision-inbound.ts";
import { answeredLine, type DecisionContext, openOwnerDecision } from "./owner-decisions.ts";
import { redactSecrets } from "./redact.ts";
import { DECISION_OPTIONS_MIN, LEAD_QUESTION_TOOL_DOC } from "./runner/decision-text.ts";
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

/** Keep the watch's live view: a tool end invalidates a steer even during session lookup. The card outlives the call. */
export class LeadQuestions {
  private session?: string;
  private calls: Calls = new Map();
  private readonly decisions = new Map<string, (string | null)[]>();

  constructor(private readonly steer: Steer) {}

  get asking(): boolean { return this.calls.size > 0; }

  /** Session resolution can race a new call, a timeout or a lead restart. */
  matches(session: string, decision: string | undefined): boolean {
    return decision ? this.session === session && this.pending === decision : !this.asking;
  }

  get pending(): string | undefined {
    for (const call of this.calls.keys()) {
      const id = this.decisions.get(call)?.find((entry) => entry !== null);
      if (id) return id;
    }
    return undefined;
  }

  /** The inbox event survives a timeout or restart. Only a call still waiting for this card gets an extra steer. */
  async answer(d: OwnerDecision, typed?: string): Promise<void> {
    if (d.source !== "lead" || d.doc !== LEAD_QUESTION_TOOL_DOC || !d.answers) return;
    const session = this.session;
    const call = [...this.calls.keys()].find((key) => this.decisions.get(key)?.includes(d.id));
    if (!session || !call) return;
    const current = (id: string) => id === session && id === this.session && this.calls.has(call)
      && this.decisions.get(call)?.includes(d.id) === true;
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
      const ids = this.decisions.get(call) ?? [];
      this.decisions.set(call, ids);
      for (const [index, { question, options, truncated }] of questions.entries()) {
        if (ids[index] !== undefined) continue;
        const sourceRef = sha256(JSON.stringify([session, call, index]));
        if (options.length < DECISION_OPTIONS_MIN || truncated) {
          const delivered = await this.steer(
            "[dori] Not sent to the owner: a question needs 2-9 options. Ask again with options, or use dori decision open.",
            `lead-question:${sourceRef}`, (id) => id === session && id === this.session && this.calls.has(call),
          );
          if (delivered) ids[index] = null;
          continue;
        }
        const thread = await questionThread(ctx.config.stateDir, ctx.toodo());
        const { decision } = await openOwnerDecision(ctx, {
          question, options, source: "lead", sourceRef, thread, doc: LEAD_QUESTION_TOOL_DOC,
          blocking: true, recommend: 1, reason: "Asked in the lead's question tool; the lead gave no recommendation.",
          waiting: "The lead's question tool waits for this answer.",
        });
        ids[index] = decision.id;
      }
    }
  }
}
