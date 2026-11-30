import { describe, expect, it } from "vitest";
import { onServerHost } from "@/components/machine-state";
import { machineTree } from "@/components/machine-tree";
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
