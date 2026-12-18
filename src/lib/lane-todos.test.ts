import { describe, expect, it } from "vitest";
import type { LaneConversationEntry } from "@/lib/lane-conversation";
import { laneTodos, parseTodoOutput, type LaneTodoPhase } from "@/lib/lane-todos";

/** The list as omo's `todo` tool ends an output with it. */
const LIST = [
  "Overall: 2/4 done, 2 open.",
  'Active phase 1/2 "Survey" (1/2).',
  "  Survey:",
  "    - [X] Set the goal and report first progress",
  "    - [ ] Read the conversation tab and how it shows to-dos (in progress)",
  "  Build:",
  "    - [ ] Run the workflow that pins the list",
  "    - [ ] Fold the list on a phone (dropped)",
].join("\n");

/** An output of the tool: what the call printed first, then the list. */
const OUTPUT = [
  "Now: Read the conversation tab and how it shows to-dos (Survey)",
  "Next: Run the workflow that pins the list (Build)",
  "",
  "Remaining items (3):",
  "  - Read the conversation tab and how it shows to-dos [in_progress] (Survey)",
  "  - Run the workflow that pins the list [pending] (Build)",
  LIST,
].join("\n");

const PHASES: readonly LaneTodoPhase[] = [
  {
    name: "Survey",
    tasks: [
      { content: "Set the goal and report first progress", status: "completed" },
      { content: "Read the conversation tab and how it shows to-dos", status: "in_progress" },
    ],
  },
  {
    name: "Build",
    tasks: [
      { content: "Run the workflow that pins the list", status: "pending" },
      { content: "Fold the list on a phone", status: "dropped" },
    ],
  },
];

/** A call of the `todo` tool, answered with `output`. */
const todo = (
  id: string,
  output: string | null,
  more: { truncated?: true; failed?: true } = {},
): LaneConversationEntry => ({ kind: "tool", id, name: "todo", output, ...more });

describe("parseTodoOutput", () => {
  it("reads each phase's to-dos and where each stands from the list the output ends with", () => {
    expect(parseTodoOutput(OUTPUT)).toEqual(PHASES);
  });

  it("stops at the first line after the list that is neither a phase nor a to-do", () => {
    const reminded = `${OUTPUT}\n\nHandoff due: a phase closed.\n  Later:\n    - [ ] Not a to-do of the list`;
    expect(parseTodoOutput(reminded)).toEqual(PHASES);
    expect(parseTodoOutput(`${OUTPUT}\n<system-reminder>\n    - [ ] Not a to-do of the list`)).toEqual(PHASES);
  });

  it("reads the first tree of phases when no phase is active", () => {
    const finished = [
      "Overall: 2/2 done, 0 open.",
      "  Survey:",
      "    - [X] Set the goal",
      "    - [X] Read the tab",
    ].join("\n");
    expect(parseTodoOutput(finished)).toEqual([
      {
        name: "Survey",
        tasks: [
          { content: "Set the goal", status: "completed" },
          { content: "Read the tab", status: "completed" },
        ],
      },
    ]);
  });

  it("takes a cleared or empty list as no to-dos, and an output without a list as none", () => {
    expect(parseTodoOutput("Todo list cleared.")).toEqual([]);
    expect(parseTodoOutput("Overall: 0/0 done, 0 open.\nTodo list is empty.")).toEqual([]);
    expect(parseTodoOutput('Error: no task matches "Ship it".')).toBeNull();
    expect(parseTodoOutput("")).toBeNull();
  });
});

describe("laneTodos", () => {
  const brief: LaneConversationEntry = { kind: "user", id: "u1", text: "Pin the to-do list." };
  const older = todo("t1", "Overall: 0/1 done, 1 open.\n  Survey:\n    - [ ] Set the goal and report first progress");

  it("takes the list from the newest todo call", () => {
    const reply: LaneConversationEntry = { kind: "assistant", id: "a1", text: "Planned." };
    expect(laneTodos([brief, older, reply, todo("t2", OUTPUT)])).toEqual(PHASES);
  });

  it("passes over a newer call that runs, failed, was cut, or holds no list for the list before it", () => {
    const expected = [
      { name: "Survey", tasks: [{ content: "Set the goal and report first progress", status: "pending" }] },
    ];
    expect(laneTodos([older, todo("t2", null)])).toEqual(expected);
    expect(laneTodos([older, todo("t2", OUTPUT, { failed: true })])).toEqual(expected);
    expect(laneTodos([older, todo("t2", OUTPUT.slice(0, -20), { truncated: true })])).toEqual(expected);
    expect(laneTodos([older, todo("t2", 'Error: no task matches "Ship it".')])).toEqual(expected);
  });

  it("takes a list cleared since as no to-dos", () => {
    expect(laneTodos([todo("t1", OUTPUT), todo("t2", "Todo list cleared.")])).toEqual([]);
  });

  it("finds no list without a todo call, whatever other tools printed", () => {
    expect(laneTodos([])).toBeNull();
    expect(laneTodos([brief, { kind: "tool", id: "t1", name: "bash", output: OUTPUT }])).toBeNull();
  });
});
