import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import { EndLaneButton } from "@/components/lane-end";
import type { Task } from "@/lib/bindings";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { en } from "@/locales/en";

const loaded = vi.hoisted(() => ({ tasks: undefined as unknown }));
vi.mock("@/lib/queries/tasks", () => ({ useTasks: () => ({ data: loaded.tasks }) }));

/** Gives jsdom the modal dialogs it lacks: Astryx AlertDialog opens its <dialog> with showModal. */
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

const t = en.details.lane.endOutcome;
const lane: SupervisorLane = {
  key: "ap-7-1", status: "working", task: 7, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
};
const task = { id: 7, status: "in_progress", autopilot: true, wait: null, refs: ["lane:ap-7-1"] } as unknown as Task;

/** What the confirmation of ending `shown` says. */
function asked(shown: SupervisorLane, tasks: Partial<Task>[] | undefined, others: SupervisorLane[] = []): HTMLElement {
  loaded.tasks = tasks?.map((patch) => ({ ...task, ...patch }));
  render(<EndLaneButton lane={shown} lanes={[shown, ...others]} onEnding={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: en.details.lane.endLane }));
  return screen.getByRole("alertdialog");
}

it.each<[string, SupervisorLane, Partial<Task>[] | undefined, SupervisorLane[], string]>([
  ["an autopilot task in progress", lane, [{}], [], t.taskPausedOffAutopilot(7)],
  ["an autopilot task in review", lane, [{ status: "in_review" }], [], t.taskPausedOffAutopilot(7)],
  ["a task not on autopilot", lane, [{ autopilot: false }], [], t.taskPaused(7)],
  ["a paused autopilot task", lane, [{ status: "planned" }], [], t.taskOffAutopilot(7)],
  ["a paused task not on autopilot", lane, [{ status: "planned", autopilot: false }], [], t.taskStays(7)],
  ["a done task", lane, [{ status: "done" }], [], t.taskStays(7)],
  ["a task linked to another lane", lane, [{ refs: ["lane:ap-7-2"] }], [], t.taskStays(7)],
  ["a task another open lane works on", lane, [{}], [{ ...lane, key: "ap-7-1-c1" }], t.taskInOtherLane(7)],
  ["a task that has not loaded", lane, undefined, [], t.taskIfOpen(7)],
  ["no task", { ...lane, task: null }, [], [], t.noTask],
])("says before the end what becomes of %s, its pull request and its work", (_name, shown, tasks, others, outcome) => {
  const dialog = asked(shown, tasks, others);
  for (const text of [t.agent, outcome, t.pullRequest, t.work]) expect(dialog).toHaveTextContent(text);
  expect(dialog).not.toHaveTextContent(t.merged);
  expect(dialog).not.toHaveTextContent(t.conversation);
});

it("says the conversation stays readable only when the lane has one", () => {
  expect(asked({ ...lane, omoSession: "ses_1" }, [{}])).toHaveTextContent(t.conversation);
});

it("says a claimed lane's merged pull request finishes its task instead", () => {
  expect(asked({ ...lane, status: "done-claimed" }, [{ status: "in_review" }])).toHaveTextContent(t.merged);
});
