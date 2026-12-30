import { describe, expect, it } from "vitest";
import { onServerHost } from "@/components/machine-state";
import { formatMessageTime } from "@/lib/timeline";
import { activityLine, collapsedView, isViewed, laneLine, machineTree, openLaneLine } from "@/components/machine-tree";
import { parseCollapsedMachines } from "@/lib/collapsed-machines";
import { messagesFor } from "@/lib/i18n";
import type { Task, TaskId, Workspace } from "@/lib/bindings";
import type { SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";

const workspace = (id: number, name: string, machine: string | null = null) => ({ id, name, machine }) as Workspace;
const task = (id: number, workspaceId: number) => ({ id, workspaceId }) as Task;
const lane = (key: string, machine: string, taskId: number | null): SupervisorLane => ({
  key,
  status: "working",
  task: taskId,
  machine,
  model: null,
  ageMin: 1,
  progress: null,
  screen: null,
});

const snapshot = (lanes: SupervisorLane[], machines?: SupervisorStatusSnapshot["machines"]): SupervisorStatusSnapshot => ({
  at: 0,
  status: [],
  quota: null,
  lanes,
  ...(machines ? { machines } : {}),
});

describe("machineTree", () => {
  it("puts each machine's lanes under their task's workspace, in the workspace list's order, and the rest under no workspace", () => {
    const workspaces = [workspace(1, "toodo"), workspace(2, "dori"), workspace(3, "idle")];
    const tasks = new Map<TaskId, Task>([
      [10 as TaskId, task(10, 2)],
      [11 as TaskId, task(11, 1)],
    ]);
    const { machines, unassigned } = machineTree(
      snapshot(
        [lane("a", "local", 10), lane("b", "local", 11), lane("c", "local", null), lane("d", "local", 99)],
        [
          { label: "local", state: "connected", version: null, sample: null },
          { label: "gpu", state: "offline", version: null, sample: null },
        ],
      ),
      tasks,
      workspaces,
    );
    expect(machines.map((node) => node.label)).toEqual(["local", "gpu"]);
    expect(machines[0]!.workspaces.map((group) => [group.workspace.name, group.lanes.map((l) => l.key)])).toEqual([
      ["toodo", ["b"]],
      ["dori", ["a"]],
    ]);
    expect(machines[0]!.loose.map((l) => l.key)).toEqual(["c", "d"]);
    expect(machines[1]).toMatchObject({ workspaces: [], loose: [] });
    // The workspace with no machine set that no lane works in is under no machine.
    expect(unassigned.map((w) => w.name)).toEqual(["idle"]);
  });

  it("lists a machine only a lane names, as from a supervisor that sends no machines, after the server", () => {
    const workspaces = [workspace(1, "toodo"), workspace(2, "dori")];
    const { machines, unassigned } = machineTree(
      snapshot([lane("a", "mac-mini", 10)]),
      new Map([[10 as TaskId, task(10, 1)]]),
      workspaces,
    );
    expect(machines.map((node) => [node.label, node.workspaces.map((group) => group.workspace.name)])).toEqual([
      ["local", []],
      ["mac-mini", ["toodo"]],
    ]);
    expect(unassigned.map((w) => w.name)).toEqual(["dori"]);
  });

  it("puts a workspace under the machine it is set to, also one Dori does not know, and under its lanes' machines", () => {
    const workspaces = [workspace(1, "toodo", "mac-mini"), workspace(2, "dori", "gone"), workspace(3, "site"), workspace(4, "notes", "local")];
    const { machines, unassigned } = machineTree(
      snapshot([lane("a", "local", 10)], [
        { label: "local", state: "connected", version: null, sample: null },
        { label: "mac-mini", state: "connected", version: null, sample: null },
      ]),
      new Map([[10 as TaskId, task(10, 1)]]),
      workspaces,
    );
    expect(machines.map((node) => [node.label, node.workspaces.map((group) => [group.workspace.name, group.lanes.map((l) => l.key)])])).toEqual([
      // Its lane keeps toodo under the server too.
      ["local", [["toodo", ["a"]], ["notes", []]]],
      ["mac-mini", [["toodo", []]]],
      ["gone", [["dori", []]]],
    ]);
    expect(machines[2]!.machine).toBeNull();
    // site has no machine set and no lane.
    expect(unassigned.map((w) => w.name)).toEqual(["site"]);
  });

  it("keeps the server, and the workspaces with no machine set apart from it, when Dori never reported", () => {
    const workspaces = [workspace(1, "toodo"), workspace(2, "dori", "local")];
    expect(machineTree(null, new Map(), workspaces)).toEqual({
      machines: [{ label: "local", machine: null, workspaces: [{ workspace: workspaces[1], lanes: [] }], loose: [] }],
      unassigned: [workspaces[0]],
    });
  });
});

describe("laneLine", () => {
  const en = messagesFor("en").app.machines.laneReport;
  const ko = messagesFor("ko").app.machines.laneReport;

  it("shows the latest report, else the progress line, else nothing", () => {
    const report = { kind: "milestone", text: "tests green", at: 1 };
    expect(laneLine({ progress: "porting", report }, en)).toBe("Progress updated");
    expect(laneLine({ progress: "porting" }, en)).toBe("porting");
    expect(laneLine({ progress: null }, en)).toBeNull();
  });

  it("shows a report kind's status line in the app's language, whatever language Dori wrote it in", () => {
    expect(laneLine({ progress: null, report: { kind: "progress", text: "작업 중", at: 1 } }, en)).toBe("Working");
    expect(laneLine({ progress: null, report: { kind: "progress", text: "Working", at: 1 } }, ko)).toBe("작업 중");
  });

  it("shows a result by how the lane ended", () => {
    const result = (state: { stage: string }) => ({ progress: null, report: { kind: "result", text: "x", at: 1, state } });
    expect(laneLine(result({ stage: "report" }), en)).toBe("The investigation is finished.");
    expect(laneLine(result({ stage: "merged" }), ko)).toBe("병합했습니다.");
  });

  it("falls back to the report's own text for a kind or stage it does not know", () => {
    expect(laneLine({ progress: "porting", report: { kind: "question", text: "asked the lead", at: 1 } }, en)).toBe("asked the lead");
    expect(laneLine({ progress: null, report: { kind: "result", text: "Merged.", at: 1 } }, ko)).toBe("Merged.");
    const later = { kind: "result", text: "Checks were skipped.", at: 1, state: { stage: "pr-open" } };
    expect(laneLine({ progress: null, report: later }, ko)).toBe("Checks were skipped.");
    expect(laneLine({ progress: null, report: { ...later, state: { stage: "toString" } } }, ko)).toBe("Checks were skipped.");
  });
});

describe("openLaneLine", () => {
  const progress = { kind: "progress", text: "Working", at: 1 };
  const open = (status: SupervisorLane["status"], extra: Partial<SupervisorLane> = {}): SupervisorLane => ({
    ...lane("a", "local", 10),
    status,
    report: progress,
    ...extra,
  });

  for (const locale of ["en", "ko"] as const) {
    const m = messagesFor(locale);
    const at = locale === "en" ? 0 : 1;
    const pick = <T,>(texts: readonly [T, T]): T => texts[at]!;

    it(`says a lane that simply works is working, in ${locale}`, () => {
      expect(openLaneLine(open("working"), false, m)).toBe(pick(["Working", "작업 중"]));
    });

    it(`says a working lane that waits on an answer shows its question, else that it waits, in ${locale}`, () => {
      const asked = open("working", { question: { text: "Keep the old API?" } } as Partial<SupervisorLane>);
      expect(openLaneLine(asked, true, m)).toBe("Keep the old API?");
      expect(openLaneLine(open("working"), true, m)).toBe(m.app.agents.answerLine);
    });

    it(`says a paused, not-done, or claimed lane what it is, not that it works, in ${locale}`, () => {
      expect(openLaneLine(open("paused"), false, m)).toBe(pick(["It is paused.", "잠시 멈췄습니다."]));
      expect(openLaneLine(open("not-done"), false, m)).toBe(m.app.machines.laneStatusHint["not-done"]);
      expect(openLaneLine(open("done-claimed"), false, m)).toBe(pick(["Completion is being checked.", "완료 확인 중입니다."]));
    });

    it(`says a paused lane whose turn has not stopped still works, whatever it reported last, in ${locale}`, () => {
      for (const report of [progress, { kind: "blocked", text: "Stuck", at: 1 }]) {
        const line = openLaneLine(open("paused", { stillWorking: true, report }), false, m);
        expect(line).toBe(m.app.machines.laneStillWorksHint);
      }
    });

    it(`says until when the owner can write to a lane that finished, whatever it reported last, in ${locale}`, () => {
      const closesAt = Date.now() + 20 * 60_000;
      const time = formatMessageTime(closesAt / 1000, locale);
      for (const report of [progress, { kind: "result", text: "Merged.", at: 1, state: { stage: "merged" } }]) {
        expect(openLaneLine(open("done-claimed", { closesAt, report }), false, m, locale)).toBe(m.app.machines.laneWaitsUntil(time));
      }
      expect(openLaneLine(open("done-claimed", { closesAt: Date.now() - 1 }), false, m, locale)).toBe(m.app.machines.laneWaitsSoon);
    });

    it(`keeps the report's line of a paused lane whose report is not a progress report, in ${locale}`, () => {
      const blocked = open("paused", { report: { kind: "blocked", text: "Stuck", at: 1 } });
      expect(openLaneLine(blocked, false, m)).toBe(laneLine(blocked, m.app.machines.laneReport));
    });
  }
});

describe("activityLine", () => {
  const en = messagesFor("en");
  const ko = messagesFor("ko");

  it("shows a reply's newest line as it is, never translated, in place of the step under way", () => {
    const reply = { doing: "writing", text: "레인 줄을 고쳤습니다.", step: "Move the chip", at: 1 };
    expect(activityLine(reply, en)).toBe("레인 줄을 고쳤습니다.");
    expect(activityLine(reply, ko)).toBe("레인 줄을 고쳤습니다.");
  });

  it("shows a command run's words alone in either language", () => {
    const command = { doing: "running", text: "Unit tests", at: 1 };
    expect(activityLine(command, en)).toBe("Unit tests");
    expect(activityLine(command, ko)).toBe("Unit tests");
  });

  it("shows a tool call's title after its kind's label in the app's language, in place of the step under way", () => {
    const tool = { doing: "reading", text: "Lane view layout", step: "Move the chip", at: 1 };
    expect(activityLine(tool, en)).toBe("Reading files · Lane view layout");
    expect(activityLine(tool, ko)).toBe("파일을 읽는 중 · Lane view layout");
  });

  it("shows the step under way after the kind's label when the item has no words, else the label alone", () => {
    expect(activityLine({ doing: "editing", step: "Move the chip", at: 1 }, en)).toBe("Editing files · Move the chip");
    expect(activityLine({ doing: "running", step: "Move the chip", at: 1 }, en)).toBe("Running a command · Move the chip");
    expect(activityLine({ doing: "running", at: 1 }, ko)).toBe("명령을 실행하는 중");
  });

  it("labels thinking as the chat does, before its words when it has them", () => {
    expect(activityLine({ doing: "thinking", at: 1 }, en)).toBe("Thinking");
    expect(activityLine({ doing: "thinking", text: "Weighing two layouts", at: 1 }, en)).toBe("Thinking · Weighing two layouts");
  });

  it("reads a kind this app does not know as working", () => {
    expect(activityLine({ doing: "compiling", at: 1 }, en)).toBe("Working");
    expect(activityLine({ doing: "toString", text: "Build", at: 1 }, ko)).toBe("일하는 중 · Build");
  });
});

describe("collapsedView", () => {
  const closed = (key: string): SupervisorLane => ({ ...lane(key, "local", null), status: "closed" });

  it("keeps only the workspaces with a running lane, each with just its running lanes, and the running loose lanes", () => {
    const [toodo, dori, idle] = [workspace(1, "toodo"), workspace(2, "dori"), workspace(3, "idle", "local")];
    const view = collapsedView({
      workspaces: [
        { workspace: toodo, lanes: [lane("a", "local", 10), closed("b")] },
        { workspace: dori, lanes: [closed("c")] },
        { workspace: idle, lanes: [] },
      ],
      loose: [closed("d"), lane("e", "local", null)],
    });
    expect(view.workspaces.map((group) => [group.workspace.name, group.lanes.map((l) => l.key)])).toEqual([["toodo", ["a"]]]);
    expect(view.loose.map((l) => l.key)).toEqual(["e"]);
  });

  it("keeps a closed lane the caller keeps, with its workspace, and drops the other closed lanes", () => {
    const view = collapsedView(
      { workspaces: [{ workspace: workspace(1, "toodo"), lanes: [closed("a"), closed("b")] }], loose: [closed("c"), closed("d")] },
      (kept) => kept.key === "a" || kept.key === "c",
    );
    expect(view.workspaces.map((group) => [group.workspace.name, group.lanes.map((l) => l.key)])).toEqual([["toodo", ["a"]]]);
    expect(view.loose.map((l) => l.key)).toEqual(["c"]);
  });

  it("shows nothing when no lane runs", () => {
    expect(collapsedView({ workspaces: [{ workspace: workspace(1, "toodo"), lanes: [closed("a")] }], loose: [closed("b")] })).toEqual({
      workspaces: [],
      loose: [],
    });
  });
});

describe("isViewed", () => {
  it("matches a lane by its key or its task, and nothing when nothing is viewed", () => {
    const a = lane("a", "local", 10);
    expect(isViewed(a, { lane: "a" })).toBe(true);
    expect(isViewed(a, { task: 10 as TaskId })).toBe(true);
    expect(isViewed(a, { lane: "b" })).toBe(false);
    expect(isViewed(a, { task: 11 as TaskId })).toBe(false);
    expect(isViewed(a, null)).toBe(false);
    expect(isViewed(lane("c", "local", null), { task: 10 as TaskId })).toBe(false);
  });
});

describe("parseCollapsedMachines", () => {
  it("reads the stored labels, and none for missing, unreadable, or non-array JSON", () => {
    expect([...parseCollapsedMachines('["local","mac-mini"]')]).toEqual(["local", "mac-mini"]);
    expect([...parseCollapsedMachines('["local",3,null]')]).toEqual(["local"]);
    expect([null, "{not json", '{"local":true}', "\"local\""].map((raw) => parseCollapsedMachines(raw).size)).toEqual([0, 0, 0, 0]);
  });
});

describe("onServerHost", () => {
  it("is true only for loopback addresses", () => {
    expect(["localhost", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "LOCALHOST"].map(onServerHost)).toEqual(
      Array(6).fill(true),
    );
    expect(["toodo.example.com", "192.168.0.10", "127.0.0.1.example.com", "[::2]", "mac-mini.local"].map(onServerHost)).toEqual(
      Array(5).fill(false),
    );
  });
});
