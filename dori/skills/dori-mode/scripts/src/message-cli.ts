import { TOODO_DEFAULT_ROOM_REF } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { reportRule } from "./lane-outcomes.ts";
import { type LaneStatus, statusOf } from "./registry.ts";
import { isToodoRef, ToodoChatError } from "./messenger/toodo-chat.ts";

type MessageCliDeps = {
  readonly flow: FlowDeps;
  readonly die: (message: string, code?: number) => never;
  /** The CLI's shared flags (parsed from the arguments after the command), with its opt/need readers and first positional. */
  readonly flags: { readonly values: { readonly [name: string]: unknown }; readonly positionals: readonly string[] };
  readonly opt: (name: string) => string | undefined;
  readonly need: (name: string) => string;
  readonly key: string | undefined;
};

/**
 * The owner message commands, `args` starting with the command: `dori reported` here, and `dori send|ack|handled|typing`
 * on the Toodo chat (toodo-chat-cli.ts). `--to alerts` is the Toodo chat's default room.
 */
export const messageMain = async (args: string[], { flow: deps, die, flags, opt, need, key }: MessageCliDeps): Promise<number> => {
  const [command = ""] = args;
  if (command !== "reported") {
    const { toodoChatMain } = await import("./toodo-chat-cli.ts");
    const to = opt("to") === "alerts" ? TOODO_DEFAULT_ROOM_REF : opt("to");
    if (command === "send" && key !== undefined && key !== "toodo") die(`unknown platform ${key}`);
    if (command === "send" && to !== undefined && !isToodoRef(to)) die(`SEND_NOT_POSTED --to ${to}: not a Toodo chat ref (alerts, toodo, toodo:channel/<id> or toodo:thread/<id>)`);
    try {
      return await toodoChatMain(args, { flow: deps, die, values: flags.values, opt: (name) => (name === "to" ? to : opt(name)), need });
    } catch (e) {
      // A flag the command's own parser does not take, or a target that is no Toodo chat ref, is a usage error, not a crash.
      if (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS_")) return die(e.message);
      if (e instanceof ToodoChatError) return die(e.message);
      throw e;
    }
  }
  // `dori reported <key> --text SUBJECT --owner ... --next ...`: lane <key>'s outcome through the owner post contract
  // (lane-state.ts publishPersonPost): the state comes from the lane's records, the receipt only from a result posted.
  // `--append SUBJECT` instead adds what a result already posted left out.
  const usage = REPORTED_USAGE;
  const subject = opt("text") ?? opt("append");
  if (!key || flags.positionals.length > 1 || Object.keys(flags.values).some((name) => !REPORTED_OPTIONS.includes(name)) || !subject?.trim()
    || opt("owner") === undefined || opt("next") === undefined || (opt("text") !== undefined && opt("append") !== undefined)) die(usage);
  const found = (await deps.registry.read(key ?? "")) ?? die(`no registered lane "${key}"`);
  // An open claim the supervisor reports once its PR merges (autoReport final) reads claimed or pr-open: a post now would
  // be a second result for the owner.
  if (found.claim?.finalReport === "owed" && FINAL_OWED_STATUSES.has(statusOf(found))) die(finalReportRefusal(found.key));
  const input = personPost(flags.values, opt, die, usage);
  const { publishPersonPost } = await import("./lane-state.ts");
  const { OwnerPostRefused } = await import("./lane-toodo.ts");
  let published;
  try {
    published = await publishPersonPost(deps, found, { ...input, subject: subject ?? "", append: opt("append") !== undefined }, opt("note"));
  } catch (e) {
    if (e instanceof OwnerPostRefused) return die(`REPORT_REFUSED ${found.key}: ${e.message}; nothing posted or recorded. Fix it and run again: ${usage}\n  e.g. ${REPORTED_EXAMPLE(found.key)}`);
    throw e;
  }
  if (published.kind !== "posted") return die(`REPORT_DUPLICATE_FACT ${found.key}${published.kind === "duplicate" && published.existing !== undefined ? ` toodo:${published.existing}` : ""}: this result is already posted; add only what it left out with dori reported ${found.key} --append SUBJECT --owner TEXT|none --next TEXT|none`);
  const ref = `${found.key} ${published.message}`;
  switch (published.receipt) {
    case "written": console.log(`REPORTED_RECORDED ${ref}`); break;
    case "already-written":
      console.log(`REPORTED_ALREADY_RECORDED ${ref}: no new receipt needed; ${reportRule(found.key)} when there is a new claim or outcome`);
      break;
    case "not-applicable":
      console.log(`REPORTED_POSTED_NO_RECEIPT ${ref}: stage ${published.stage} settles no report obligation; ${reportRule(found.key)} once the lane claims done or closes with a known outcome`);
      break;
    case "superseded":
      console.log(`REPORTED_POSTED_NO_RECEIPT ${ref}: the claim changed before its receipt was written; ${reportRule(found.key)} for the current claim`);
      break;
  }
  if (published.followUps > 0) {
    console.log(`FOLLOW_UPS_OFFERED ${found.key} ${published.followUps}: ask the owner in a plain chat message with dori send whether to create each one${found.task !== undefined ? ` (source task ${found.task})` : ""}, and create nothing before the owner says so`);
  }
  return 0;
};

/** The lane statuses in which an owed final report refuses `dori reported`: the claim is open, so its stage is claimed or pr-open. */
const FINAL_OWED_STATUSES: ReadonlySet<LaneStatus> = new Set(["done-claimed", "verified-done"]);

/** `dori reported`'s refusal for a lane whose result the supervisor posts once its PR merges (registry Claim.finalReport). */
export const finalReportRefusal = (key: string): string =>
  `REPORT_REFUSED ${key}: the supervisor posts this lane's result once its PR merges (autoReport final), and posts the claim-time report itself if the merge stalls; post nothing now, or use dori send for a conversation reply in the task thread`;

/** The flags `dori reported` takes; any other is a usage error. */
export const REPORTED_OPTIONS: readonly string[] = ["text", "append", "note", "owner", "next", "next-by", "reason", "link", "title", "follow-up"];

/**
 * `dori reported`'s usage: the subject (--text for the result, --append for what a posted result left out) and both
 * to-do lines are required; the state is never given. The summary lines
 * always come from the lane's summary.md. So do the follow-up suggestions, unless --follow-up gives them or `none`.
 */
export const REPORTED_USAGE = "usage: dori reported <key> --text|--append SUBJECT --owner TEXT|none --next TEXT|none [--next-by lead|lane|auto] [--reason TEXT] [--follow-up \"WHAT | WHY\"]...|none [--link URL]... [--title] [--note TEXT]";
const REPORTED_EXAMPLE = (key: string): string => `dori reported ${key} --text "로그인 화면의 오류 문구를 고쳤습니다" --owner none --next "병합 후 실제 화면에서 확인합니다"`;

/**
 * The public slots of a person's post from the shared flags (`none` is nothing to do); dies on a bad --next-by and on
 * a --follow-up that is not `WHAT | WHY` (or `none` given with others).
 */
export const personPost = (
  values: { readonly [name: string]: unknown }, opt: (name: string) => string | undefined, die: (message: string) => never, usage: string,
): Omit<import("./lane-state.ts").PersonPost, "subject"> => {
  const none = (v: string | undefined): string | null => (v === undefined || v.trim().toLowerCase() === "none" ? null : v.trim());
  const by = opt("next-by") ?? "lead";
  if (by !== "lead" && by !== "lane" && by !== "auto") die(`--next-by takes lead, lane or auto; ${usage}`);
  const next = none(opt("next"));
  const links = Array.isArray(values.link) ? values.link.filter((l): l is string => typeof l === "string" && l.trim() !== "").map((l) => l.trim()) : [];
  const followUps = Array.isArray(values["follow-up"]) ? values["follow-up"].filter((v): v is string => typeof v === "string").map((v) => v.trim()) : undefined;
  const explicitNone = followUps?.length === 1 && followUps[0]?.toLowerCase() === "none";
  if (followUps && !explicitNone && followUps.some((v) => !v.includes(" | "))) die(`--follow-up takes "WHAT | WHY", repeated, or none alone; ${usage}`);
  return {
    ...(followUps ? { followUps: explicitNone ? [] : followUps.map((v) => { const at = v.indexOf(" | "); return { what: v.slice(0, at).trim(), why: v.slice(at + 3).trim() }; }) } : {}),
    title: values.title === true, links, owner: none(opt("owner")), next: next === null ? null : { by, what: next },
    ...(opt("reason") !== undefined ? { reason: opt("reason") } : {}),
  };
};
