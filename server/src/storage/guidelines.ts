import { GUIDELINE_EFFECTS, GUIDELINE_KINDS, guidelineId, workspaceId } from "../domain/model.ts";
import type { Guideline, GuidelineEffect, GuidelineId, GuidelineKind, WorkspaceId } from "../domain/model.ts";
import { debugString } from "../domain/rust.ts";
import { StorageError } from "./errors.ts";
import type { Storage } from "./storage.ts";
import { getWorkspace } from "./workspaces.ts";

export type NewGuideline = Pick<Guideline, "workspaceId" | "kind" | "body">;

type GuidelineRow = {
  readonly id: number;
  readonly workspace_id: number | null;
  readonly kind: string;
  readonly effect: string;
  readonly body: string;
  readonly created_at: number;
  readonly updated_at: number;
};

const COLUMNS = "id, workspace_id, kind, effect, body, created_at, updated_at";

function guideline(row: GuidelineRow): Guideline {
  const kind = GUIDELINE_KINDS.find((known) => known === row.kind);
  if (kind === undefined) {
    throw new StorageError({ kind: "invalid_data", reason: `unknown guideline kind ${debugString(row.kind)}` });
  }
  const effect = GUIDELINE_EFFECTS.find((known) => known === row.effect);
  if (effect === undefined) {
    throw new StorageError({ kind: "invalid_data", reason: `unknown guideline effect ${debugString(row.effect)}` });
  }
  return {
    id: guidelineId(row.id),
    workspaceId: row.workspace_id === null ? null : workspaceId(row.workspace_id),
    kind,
    effect,
    body: row.body, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function ensureLiveWorkspace(storage: Storage, workspace: WorkspaceId): void {
  if (getWorkspace(storage, workspace) === null) {
    throw new StorageError({ kind: "workspace_not_found", workspace });
  }
}

export function listGuidelines(storage: Storage, workspace: WorkspaceId): Guideline[] {
  ensureLiveWorkspace(storage, workspace);
  return storage.db.query<GuidelineRow, [WorkspaceId]>(`
    SELECT ${COLUMNS} FROM workspace_guidelines WHERE workspace_id = ?1
    ORDER BY kind = 'memory', id
  `).all(workspace).map(guideline);
}

/** The global guidelines, which every workspace follows: rules first, then memories, each in
 * the order they were added. */
export function listGlobalGuidelines(storage: Storage): Guideline[] {
  return storage.db.query<GuidelineRow, []>(`
    SELECT ${COLUMNS} FROM workspace_guidelines WHERE workspace_id IS NULL
    ORDER BY kind = 'memory', id
  `).all().map(guideline);
}

/** The guidelines a task of `workspace` follows: global rules, the workspace's rules, global
 * memories, then the workspace's memories, each in the order they were added. */
export function listEffectiveGuidelines(storage: Storage, workspace: WorkspaceId): Guideline[] {
  ensureLiveWorkspace(storage, workspace);
  return storage.db.query<GuidelineRow, [WorkspaceId]>(`
    SELECT ${COLUMNS} FROM workspace_guidelines WHERE workspace_id IS NULL OR workspace_id = ?1
    ORDER BY kind = 'memory', workspace_id IS NOT NULL, id
  `).all(workspace).map(guideline);
}

export function getGuideline(storage: Storage, id: GuidelineId): Guideline | null {
  const row = storage.db.query<GuidelineRow, [GuidelineId]>(`
    SELECT ${COLUMNS} FROM workspace_guidelines WHERE id = ?1
  `).get(id);
  return row === null ? null : guideline(row);
}

function requireGuideline(storage: Storage, id: GuidelineId): Guideline {
  const result = getGuideline(storage, id);
  if (result === null) throw new StorageError({ kind: "guideline_not_found", guideline: id });
  return result;
}

/** Adds a guideline to a live workspace, or a global one for a `null` workspace. */
export function addGuideline(storage: Storage, input: NewGuideline): Guideline {
  if (input.workspaceId !== null) ensureLiveWorkspace(storage, input.workspaceId);
  const result = storage.db.run(`
    INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?4)
  `, [input.workspaceId, input.kind, input.body, storage.now()]);
  return requireGuideline(storage, guidelineId(Number(result.lastInsertRowid)));
}

/** Replaces the kind and body of a guideline, and its effect unless `effect` is `null`, which
 * keeps the stored one. A rule is always `unrated`. */
export function updateGuideline(
  storage: Storage, id: GuidelineId, kind: GuidelineKind, body: string, effect: GuidelineEffect | null = null,
): Guideline {
  const result = storage.db.run(`
    UPDATE workspace_guidelines
    SET kind = ?2, body = ?3, updated_at = ?4,
        effect = CASE WHEN ?2 = 'rule' THEN 'unrated' ELSE coalesce(?5, effect) END
    WHERE id = ?1
  `, [id, kind, body, storage.now(), effect]);
  if (result.changes === 0) throw new StorageError({ kind: "guideline_not_found", guideline: id });
  return requireGuideline(storage, id);
}

export function deleteGuideline(storage: Storage, id: GuidelineId): Guideline {
  const row = storage.transaction(() => {
    const deleted = storage.db.query<GuidelineRow, [GuidelineId]>(`
      DELETE FROM workspace_guidelines WHERE id = ?1 RETURNING ${COLUMNS}
    `).get(id);
    if (deleted === null) throw new StorageError({ kind: "guideline_not_found", guideline: id });
    return deleted;
  }, "deferred");
  return guideline(row);
}
