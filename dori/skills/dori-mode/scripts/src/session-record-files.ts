import { basename } from "node:path";

import type { FlowDeps } from "./done-flow.ts";
import { FILE_LIMITS } from "./lane-file-contract.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { attachTaskFiles, isReportFile } from "./lane-toodo.ts";
import { errLine } from "./line-text.ts";
import { factLanguage, type Language } from "./owner-post.ts";
import { redactSecrets } from "./redact.ts";
import type { Lane } from "./registry.ts";
import type { LaneOutputList } from "./runner/protocol.ts";
import { type ToodoFile, ToodoWriter } from "./toodo-client.ts";

/*
 * The result files of a closed web-manual lane, attached to the tasks its record was written to (session-record.ts); a
 * report is stored as a document instead.
 * The lane's runner lists its output folder before the recording lane starts, the recording lane says which topic made
 * each file, and once the text is in Toodo the supervisor fetches the files one at a time and attaches them. What
 * became of each file is kept in the record, so a later try goes on with the files that are still open.
 */

/**
 * Why a file is not attached. `unreachable` and `upload` are tried again until the record's tries run out; `scratch` is
 * what the recording lane took for a draft or working file, named all the same so that a wrong guess shows.
 */
type LeftWhy = "scratch" | "secret" | "size" | "count" | "unsafe" | "unreadable" | "unplaced" | "unreachable" | "upload";

/** One file of the lane's output folder: the index of the topic that made it, and what became of it. */
export type RecordOutput = LaneOutputList["files"][number] & { readonly topic: number; readonly outcome?: "attached" | LeftWhy };

/** Why files may be missing from the list altogether: the folder could not be read, or it holds too many. */
export type OutputsMissing = "unlisted" | "more";

export type ListedOutputs = { readonly files: LaneOutputList["files"]; readonly missing?: OutputsMissing };

/**
 * The files of `lane`'s output folder. A runner that is away throws, as its conversation cannot be read either; any
 * other failure costs the record its files, never its text.
 */
export const listOutputs = async (deps: Pick<FlowDeps, "ops">, lane: Lane): Promise<ListedOutputs> => {
  try {
    const { files, more } = await deps.ops.outputs(lane);
    return { files, ...(more ? { missing: "more" as const } : {}) };
  } catch (e) {
    if (e instanceof LaneOpsError && e.code === "RUNNER_UNAVAILABLE") throw e;
    console.error(`LANE_RECORD_FILES_UNLISTED ${lane.key}: ${errLine(e)}`);
    return { files: [], missing: "unlisted" };
  }
};

/** The attachment name of `path`: its file name, or its whole path when another file of the lane has the same name. */
const nameOf = (path: string, outputs: readonly RecordOutput[]): string => {
  const own = (p: string): string => basename(p).toLowerCase();
  return outputs.filter((other) => own(other.path) === own(path)).length > 1 ? path.replaceAll("/", "-") : basename(path);
};

/** The media type of a file. Text of a type the app would only download, such as SQL, is plain text, which it opens. */
const typeOf = (name: string, data: Uint8Array): string => {
  const { type } = Bun.file(name);
  if (/^(?:text|image|video)\/|^application\/(?:pdf|json)\b/.test(type)) return type;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data).includes("\0") ? type : "text/plain;charset=utf-8";
  } catch { return type; }
};

/** The most scratch files a note names; the rest are counted. */
const SCRATCH_NAMED_MAX = 10;

type Words = { readonly title: string; readonly rest: (n: number) => string; readonly why: Readonly<Record<LeftWhy | OutputsMissing, string>> };
const KIB = 1024;
const WORDS: Readonly<Record<Language, Words>> = {
  en: {
    title: "Files that are not attached", rest: (n) => `${n} more drafts or working files`,
    why: {
      scratch: "a draft or working file",
      secret: "it holds a password, key or other secret", size: `it is larger than ${FILE_LIMITS.fileBytes / KIB} KB`,
      count: `a lane attaches at most ${FILE_LIMITS.files} files`, unsafe: "it is a link or not the lane's own file",
      unreadable: "it could not be read", unplaced: "it is not clear which work made it",
      unreachable: "the computer the lane ran on could not be reached", upload: "the upload failed",
      unlisted: "The lane's output folder could not be read, so its files are missing.", more: "The lane's output folder holds too many files; the rest are missing.",
    },
  },
  ko: {
    title: "첨부하지 않은 파일", rest: (n) => `그 밖의 초안이나 작업용 파일 ${n}개`,
    why: {
      scratch: "초안이나 작업용 파일",
      secret: "비밀번호나 키 같은 비밀값이 들어 있음", size: `${FILE_LIMITS.fileBytes / KIB}KB보다 큼`,
      count: `한 레인에서 ${FILE_LIMITS.files}개까지만 첨부함`, unsafe: "링크이거나 레인이 만든 파일이 아님",
      unreadable: "파일을 읽지 못함", unplaced: "어느 작업에서 만든 파일인지 알 수 없음",
      unreachable: "레인이 실행된 컴퓨터에 연결하지 못함", upload: "업로드에 실패함",
      unlisted: "레인의 결과 폴더를 읽지 못해 파일을 첨부하지 못했습니다.", more: "레인의 결과 폴더에 파일이 너무 많아 나머지는 첨부하지 못했습니다.",
    },
  },
  ja: {
    title: "添付していないファイル", rest: (n) => `その他の下書きや作業用ファイル ${n}件`,
    why: {
      scratch: "下書きまたは作業用ファイル",
      secret: "パスワードやキーなどの秘密情報が含まれている", size: `${FILE_LIMITS.fileBytes / KIB}KBを超えている`,
      count: `1つのレーンで添付できるのは${FILE_LIMITS.files}件まで`, unsafe: "リンクであるか、レーンが作ったファイルではない",
      unreadable: "ファイルを読み取れなかった", unplaced: "どの作業で作られたか分からない",
      unreachable: "レーンを実行したコンピューターに接続できなかった", upload: "アップロードに失敗した",
      unlisted: "レーンの出力フォルダーを読み取れず、ファイルを添付できませんでした。", more: "レーンの出力フォルダーのファイルが多すぎるため、残りは添付できませんでした。",
    },
  },
  zh: {
    title: "未附加的文件", rest: (n) => `其他 ${n} 个草稿或工作文件`,
    why: {
      scratch: "草稿或工作文件",
      secret: "包含密码、密钥等机密信息", size: `超过 ${FILE_LIMITS.fileBytes / KIB} KB`,
      count: `每个通道最多附加 ${FILE_LIMITS.files} 个文件`, unsafe: "是链接或不是通道自己的文件",
      unreadable: "无法读取文件", unplaced: "无法确定由哪项工作产生",
      unreachable: "无法连接运行通道的电脑", upload: "上传失败",
      unlisted: "无法读取通道的输出文件夹，因此未附加其中的文件。", more: "通道的输出文件夹中文件过多，其余文件未附加。",
    },
  },
};

/** The note that names the files of one task which are not attached, or undefined when there are none. */
const leftNote = (language: Language, outputs: readonly RecordOutput[], missing: OutputsMissing | undefined): string | undefined => {
  const { title, rest, why } = WORDS[language];
  const scratch = outputs.filter((o) => o.outcome === "scratch");
  const named = [...outputs.filter((o) => o.outcome !== "scratch"), ...scratch.slice(0, SCRATCH_NAMED_MAX)];
  const rows = named.flatMap(({ path, outcome }) => (outcome === undefined || outcome === "attached" ? [] : [`- \`${redactSecrets(path)}\`: ${why[outcome]}`]));
  if (scratch.length > SCRATCH_NAMED_MAX) rows.push(`- ${rest(scratch.length - SCRATCH_NAMED_MAX)}`);
  if (missing) rows.push(`- ${why[missing]}`);
  return rows.length ? `### ${title}\n\n${rows.join("\n")}` : undefined;
};

export type RecordedOutputs = { readonly outputs: readonly RecordOutput[]; readonly missing?: OutputsMissing; readonly tasks: readonly number[] };

/**
 * Attaches each open file of `record` to the task of its topic, a report as a document (attachTaskFiles), handing every
 * change to `save`, then names those left out in a note on their task. While a file could not be fetched or uploaded it
 * throws, for another try later; on the `last` try such a file is left out as well.
 */
export const attachOutputs = async (
  deps: FlowDeps, lane: Lane, { outputs, missing, tasks }: RecordedOutputs, last: boolean, save: (outputs: readonly RecordOutput[]) => void,
): Promise<void> => {
  const now = [...outputs];
  // The files past the limit, counted over results alone.
  const over = new Set(outputs.filter((o) => o.outcome !== "scratch" && o.outcome !== "unplaced").slice(FILE_LIMITS.files).map((o) => o.path));
  let failure: string | undefined;
  let away = false;
  const take = async (output: RecordOutput): Promise<"attached" | LeftWhy> => {
    if (output.unsafe) return "unsafe";
    if (redactSecrets(output.path) !== output.path) return "secret";
    if (output.bytes > FILE_LIMITS.fileBytes) return "size";
    if (over.has(output.path)) return "count";
    if (away) return "unreachable";
    let data: Uint8Array<ArrayBuffer>;
    try { data = new Uint8Array(Buffer.from((await deps.ops.output(lane, output.path)).base64, "base64")); } catch (e) {
      failure = errLine(e);
      console.error(`LANE_RECORD_FILE_UNREAD ${lane.key} ${JSON.stringify(redactSecrets(output.path))}: ${failure}`);
      away = e instanceof LaneOpsError && (e.code === "RUNNER_UNAVAILABLE" || e.code === "RUNNER_OUTDATED");
      return away ? "unreachable" : "unreadable";
    }
    const name = nameOf(output.path, outputs);
    const file: ToodoFile = { name, data, contentType: typeOf(name, data) };
    const [left] = await attachTaskFiles(deps, tasks[output.topic]!, lane, [file], isReportFile(output.path) ? [file] : []);
    if (left?.why === "upload") failure = `${name} could not be uploaded`;
    return left?.why ?? "attached";
  };
  let open = false;
  for (const [index, output] of now.entries()) {
    if (output.outcome !== undefined) continue;
    const outcome = await take(output);
    if (!last && (outcome === "unreachable" || outcome === "upload")) { open = true; continue; }
    now[index] = { ...output, outcome };
    save(now);
  }
  if (open) throw new Error(`result files are not attached yet: ${failure}`);
  const writer = new ToodoWriter(deps.tunables.toodoWriter);
  for (const task of new Set(tasks)) {
    const note = leftNote(factLanguage(deps.config.ownerLanguage), now.filter((o) => tasks[o.topic] === task), task === tasks[0] ? missing : undefined);
    if (note) await writer.addProgressNote(task, note);
  }
};
