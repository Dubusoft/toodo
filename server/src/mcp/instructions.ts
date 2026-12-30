// The texts the MCP server gives agents: the `initialize` instructions, the skill
// `read_toodo_skill` returns (`toodo-skill.md`), and the shorter instructions chat apps
// connected over OAuth get. Rules they share are kept once in `shared/` and put where a
// template says `{{name}}`.

import completion from "./shared/completion.md" with { type: "text" };
import documents from "./shared/documents.md" with { type: "text" };
import fields from "./shared/fields.md" with { type: "text" };
import notes from "./shared/notes.md" with { type: "text" };
import otherTasks from "./shared/other-tasks.md" with { type: "text" };
import reading from "./shared/reading.md" with { type: "text" };
import reviewTiming from "./shared/review-timing.md" with { type: "text" };
import taskDescription from "./shared/task-description.md" with { type: "text" };
import toodoSkill from "./toodo-skill.md" with { type: "text" };

const SHARED: ReadonlyArray<readonly [string, string]> = [
  ["completion", completion],
  ["documents", documents],
  ["fields", fields],
  ["notes", notes],
  ["other-tasks", otherTasks],
  ["task-description", taskDescription],
  ["reading", reading],
  ["review-timing", reviewTiming],
];

/** `template` with every `{{name}}` replaced by the shared fragment `name`, without its
 * trailing whitespace. */
function render(template: string): string {
  return SHARED.reduce((text, [name, fragment]) => text.split(`{{${name}}}`).join(fragment.trimEnd()), template);
}

// Every agent reads this on each start, and a client may cut its end: keep it short, the rules that matter most first.
const INSTRUCTIONS_TEMPLATE = `Toodo records tasks and their history. Read read_toodo_skill before managing tasks.

{{reading}} current_task finds a task by one of its refs.

{{fields}}

{{notes}}

{{task-description}}

depends_on names a task's prerequisites, without cycles; add_related links context that blocks nothing. Adding an unfinished prerequisite pauses active work.

{{other-tasks}}

{{completion}}

{{review-timing}}`;

const CHAT_TEMPLATE = `Plan tasks and record progress, decisions and blockers in Toodo. {{reading}}

{{fields}}

{{notes}}

{{task-description}}

{{documents}}`;

/** The instructions `initialize` and `server/discover` return. */
export const INSTRUCTIONS = render(INSTRUCTIONS_TEMPLATE);

/** The skill `read_toodo_skill` returns. */
export const SKILL = render(toodoSkill);

/** The instructions for chat apps connected over OAuth, which `read_toodo_skill` returns to
 * them too. */
export const CHAT_INSTRUCTIONS = render(CHAT_TEMPLATE);
