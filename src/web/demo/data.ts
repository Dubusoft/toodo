/**
 * The sample data the demo starts from: two workspaces whose tasks depend on each other, in every status, with notes,
 * criteria, and a document. Times are relative to `now`, so the timeline shows the work around today.
 */
import type {
  ChatChannel,
  ChatMessage,
  Criterion,
  Task,
  TaskDocument,
  TaskEvent,
  TaskNote,
  TaskRelation,
  TaskStatus,
  TaskType,
  Timestamp,
  Workspace,
} from "@/lib/api";
import { milestonesOf } from "@/web/demo/milestones";

/** A document of a sample task with its text. */
export type DemoDocument = { document: TaskDocument; body: string };

export type DemoData = {
  workspaces: Workspace[];
  tasks: Task[];
  documents: DemoDocument[];
  relations: TaskRelation[];
  channels: ChatChannel[];
  messages: ChatMessage[];
};

const HOUR = 3600;
const DAY = 24 * HOUR;

/** `YYYY-MM-DD` of the local day `days` after the one of `at`. */
function dayAfter(at: Timestamp, days: number): string {
  const date = new Date((at + days * DAY) * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

type Step = readonly [status: TaskStatus, daysAgo: number, reason?: string];

/**
 * How a note stopped standing, `daysAgo`: a blocker resolved, a decision withdrawn, or one replaced by the decision at
 * `replacedBy` in the task's notes; `note` is how or why.
 */
type NoteEnd = { daysAgo: number; replacedBy?: number; note?: string };

type Sample = {
  id: number;
  workspaceId: number;
  taskType: TaskType;
  title: string;
  description: string;
  steps: readonly Step[];
  dependsOn?: number[];
  labels?: string[];
  refs?: string[];
  dueInDays?: number;
  estimateDays?: number;
  notes?: readonly (readonly [kind: TaskNote["kind"], daysAgo: number, body: string, end?: NoteEnd])[];
  criteria?: readonly (readonly [text: string, met: boolean])[];
  completionNote?: string;
  documents?: readonly (readonly [name: string, source: string, daysAgo: number, body: string])[];
};

const STORAGE_REPORT = `# Offline storage for the mobile app

## Question

Which storage keeps the task list on the phone while it is offline, and syncs it once the connection is back?

## Options compared

| Option | Offline reads | Sync | Size limit |
| --- | --- | --- | --- |
| SQLite on the device | Yes | Written by us | None in practice |
| IndexedDB in the web view | Yes | Written by us | Set by the system |
| A hosted sync service | Yes | Built in | Set by the plan |

## Findings

- SQLite opened a sample of 5,000 tasks in 40 ms on a mid-range phone.
- IndexedDB was as fast, but the system may clear it when the phone runs low on storage.
- A hosted service would send the task data to another company.

## Decision

SQLite on the device. The server keeps its data in SQLite too, so the two can share the schema and the sync code.

## Limits

Only Android was measured. iOS should behave the same, but it was not checked.
`;

const SAMPLES: readonly Sample[] = [
  {
    id: 1,
    workspaceId: 1,
    taskType: "docs",
    title: "Write the launch announcement",
    description: "A short post for the blog and the newsletter: what Toodo is, who it is for, and how to try it.",
    steps: [["planned", 12], ["in_progress", 10, "Drafting from the product notes"], ["done", 7, "Published on the blog"]],
    labels: ["launch"],
    refs: ["https://example.com/blog/launch"],
    criteria: [["Reviewed by a second person", true]],
    completionNote: "Published with screenshots of the timeline view.",
  },
  {
    id: 2,
    workspaceId: 1,
    taskType: "feat",
    title: "Design the landing page",
    description: "Hero section, three feature blocks, and a call to action. Mobile first.",
    steps: [["planned", 12], ["in_progress", 9], ["in_review", 6], ["done", 5, "Approved after one round of feedback"]],
    labels: ["launch", "design"],
    estimateDays: 3,
    notes: [["decision", 8, "Use the timeline screenshot as the hero image: it shows the dependency view at a glance."]],
    criteria: [["Looks right on a phone and on a desktop", true]],
  },
  {
    id: 3,
    workspaceId: 1,
    taskType: "feat",
    title: "Build the landing page",
    description: "Implement the approved design as a static page with the signup form.",
    steps: [["planned", 10], ["in_progress", 4, "Design approved"]],
    dependsOn: [2],
    labels: ["launch"],
    dueInDays: 3,
    estimateDays: 2,
    refs: ["lane:landing-page"],
    notes: [
      ["progress", 3, "Hero and feature blocks done; the signup form is next."],
      ["blocker", 1, "Waiting for the final copy of the pricing section."],
    ],
    criteria: [
      ["The page loads in under one second", true],
      ["The signup form sends a confirmation email", false],
    ],
  },
  {
    id: 4,
    workspaceId: 1,
    taskType: "test",
    title: "Run a usability test with five people",
    description: "Ask five people to sign up and create their first task; note where they hesitate.",
    steps: [["planned", 9]],
    dependsOn: [3],
    labels: ["launch", "research"],
    dueInDays: 8,
    criteria: [["Findings written up", false]],
  },
  {
    id: 5,
    workspaceId: 1,
    taskType: "chore",
    title: "Set up analytics",
    description: "Count visits and signups without cookies.",
    steps: [["planned", 8], ["in_progress", 3], ["in_review", 1, "Ready for a look"]],
    labels: ["launch"],
    notes: [
      ["blocker", 2, "No access to the analytics account yet.", { daysAgo: 1, note: "The owner shared the account." }],
    ],
    criteria: [["Signups show on the dashboard", true]],
  },
  {
    id: 6,
    workspaceId: 1,
    taskType: "feat",
    title: "Launch day",
    description: "Publish the page, send the newsletter, and post the announcement.",
    steps: [["planned", 8]],
    dependsOn: [1, 3, 4, 5],
    labels: ["launch"],
    dueInDays: 12,
    criteria: [["Announcement sent", false], ["Landing page live", false]],
  },
  {
    id: 7,
    workspaceId: 2,
    taskType: "rnd",
    title: "Compare offline storage options",
    description: "Which storage keeps tasks on the phone while it is offline, and syncs when it is back?",
    steps: [["planned", 14], ["in_progress", 13], ["done", 11, "SQLite it is"]],
    labels: ["mobile"],
    notes: [
      ["decision", 13, "Keep the tasks in IndexedDB in the web view: nothing to install.", { daysAgo: 11, replacedBy: 1 }],
      ["decision", 11, "SQLite on the device: mature, fast, and the server already uses it."],
    ],
    completionNote: "SQLite on the device keeps the task list readable offline. Only Android was measured.",
    documents: [["report.md", "lane:storage-study", 11, STORAGE_REPORT]],
  },
  {
    id: 8,
    workspaceId: 2,
    taskType: "feat",
    title: "Offline task list",
    description: "Show the cached task list while the phone has no connection.",
    steps: [["planned", 11], ["in_progress", 6]],
    dependsOn: [7],
    labels: ["mobile"],
    estimateDays: 5,
    dueInDays: 6,
    notes: [
      ["decision", 5, "Sync in the background every five minutes.", { daysAgo: 2, note: "Syncing when the app opens is enough for now." }],
      ["progress", 2, "Reading from the cache works; marking stale data is next."],
    ],
    criteria: [["Works in airplane mode", false]],
  },
  {
    id: 9,
    workspaceId: 2,
    taskType: "fix",
    title: "Fix the keyboard covering the task title field",
    description: "On small phones the keyboard hides the title field of the new task form.",
    steps: [["planned", 5]],
    labels: ["mobile", "bug"],
    dueInDays: 2,
  },
  {
    id: 10,
    workspaceId: 2,
    taskType: "feat",
    title: "Push notifications for finished tasks",
    description: "Tell the owner when a task they follow is done.",
    steps: [["planned", 4]],
    dependsOn: [8],
    labels: ["mobile"],
    dueInDays: 15,
    criteria: [["A test notification arrives", false]],
  },
];

function sampleTask(sample: Sample, now: Timestamp): Task {
  const at = (daysAgo: number) => now - daysAgo * DAY;
  const timeline: TaskEvent[] = sample.steps.map(([status, daysAgo, reason]) => ({
    status,
    at: at(daysAgo),
    reopened: false,
    reason: reason ?? null,
  }));
  const status = timeline[timeline.length - 1]!.status;
  const criteria: Criterion[] = (sample.criteria ?? []).map(([text, met], index) => ({
    id: sample.id * 100 + index + 1,
    text,
    kind: "manual",
    target: null,
    state: met ? "met" : "pending",
    evidence: null,
    checkedBy: met ? "user" : null,
    checkedAt: met ? at(1) : null,
  }));
  return {
    id: sample.id,
    workspaceId: sample.workspaceId,
    taskType: sample.taskType,
    title: sample.title,
    description: sample.description,
    status,
    resolution: status === "done" ? "completed" : null,
    dependsOn: sample.dependsOn ?? [],
    estimate: sample.estimateDays === undefined ? null : { unit: "days", amount: sample.estimateDays },
    dueDate: sample.dueInDays === undefined ? null : dayAfter(now, sample.dueInDays),
    labels: [...(sample.labels ?? [])].sort(),
    refs: sample.refs ?? [],
    completionNote: sample.completionNote ?? null,
    timeline,
    milestones: milestonesOf(timeline),
    notes: (sample.notes ?? []).map(([kind, daysAgo, body, end], index) => ({
      id: sample.id * 100 + index + 1,
      kind,
      body,
      at: at(daysAgo),
      author: "agent",
      decidedBy: kind === "decision" ? "owner" : null,
      closedAt: end === undefined ? null : at(end.daysAgo),
      closedBy: end?.replacedBy === undefined ? null : sample.id * 100 + end.replacedBy + 1,
      closedNote: end?.note ?? null,
    })),
    criteria,
    wait: null,
    autopilot: false,
    autopilotAt: null,
    resumeRequestedAt: null,
  };
}

function sampleDocuments(sample: Sample, now: Timestamp): DemoDocument[] {
  return (sample.documents ?? []).map(([name, source, daysAgo, body], index) => ({
    document: {
      id: sample.id * 100 + index + 1,
      taskId: sample.id,
      name,
      source,
      revision: 1,
      // In Unicode code points, as the server counts.
      length: [...body].length,
      createdAt: now - daysAgo * DAY,
      updatedAt: now - daysAgo * DAY,
    },
    body,
  }));
}

/** A fresh copy of the sample data as of `now` (seconds since the epoch). */
export function sampleData(now: Timestamp): DemoData {
  return {
    workspaces: [
      {
        id: 1,
        name: "Website launch",
        description: "Everything for the public launch of the product website.",
        repository: null,
        machine: null,
        archivedAt: null,
      },
      {
        id: 2,
        name: "Mobile app",
        description: "The iOS and Android app.",
        repository: null,
        machine: null,
        archivedAt: null,
      },
    ],
    tasks: SAMPLES.map((sample) => sampleTask(sample, now)),
    documents: SAMPLES.flatMap((sample) => sampleDocuments(sample, now)),
    relations: [{ taskId: 5, relatedId: 10 }],
    channels: [{ id: 1, name: "general", push: false, createdAt: now - 20 * DAY, unread: 0 }],
    messages: [
      {
        id: 1,
        channelId: 1,
        threadId: null,
        author: "system",
        body: "This is the demo. On your own server, Dori, the agent that works on your tasks, answers here.",
        at: now - 20 * DAY,
        deliveredAt: null,
        ackedAt: null,
        handledAt: null,
        handledReplyId: null,
        handledTaskId: null,
        overdue: false,
        actions: [],
        chosen: null,
        choices: [],
        changeable: false,
        actionsClosed: null,
        form: null,
        formOf: null,
        choiceOf: null,
        attachments: [],
      },
    ],
  };
}
