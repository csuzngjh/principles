/**
 * owner_brief rows next to the governance projection and the Owner decision view.
 *
 * The brief artifact is a derived cache: it must never join a principle's
 * governance facts. The runner writes it with no sourcePrincipleId and no
 * lineage; these tests pin that (a) such a row changes nothing the projection or
 * the decision view reports, and (b) why the link must stay absent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createPITaskDiagnosticJson,
  deriveOwnerGovernanceView,
  SqliteConnection,
} from '@principles/core/runtime';
import { GovernanceProjectionCollector } from '../../src/server/models/GovernanceProjectionCollector.js';
import { OwnerDecisionViewModel } from '../../src/server/models/OwnerDecisionViewModel.js';

const AS_OF = '2026-12-17T10:00:00.000Z';
let tempDir: string;
let workspaceDir: string;

function writeLedger(): void {
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'principle_training_state.json'), JSON.stringify({
    _tree: {
      principles: {
        'principle-1': { id: 'principle-1', status: 'candidate', text: '修改配置文件前先备份。', createdAt: '2026-12-17T08:00:00.000Z', updatedAt: '2026-12-17T09:00:00.000Z' },
      },
      rules: {}, implementations: {}, metrics: {}, lastUpdated: AS_OF,
    },
  }));
}

function seedTask(db: ReturnType<SqliteConnection['getDb']>, taskId: string, taskKind: string, status: string): void {
  const diagnosticJson = createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'prompt', timeoutMs: 30_000, inputArtifactRefs: [], outputArtifactRefs: [],
  });
  db.prepare(`INSERT INTO tasks
    (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(taskId, taskKind, status, '2026-12-17T08:30:00.000Z', '2026-12-17T08:45:00.000Z', 1, 3, diagnosticJson);
}

function seedArtifact(db: ReturnType<SqliteConnection['getDb']>, row: { id: string; kind: string; taskId: string; principleId: string | null; content: string }): void {
  db.prepare(`INSERT INTO pi_artifacts
    (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, '[]', 'validated', ?, '2026-12-17T08:40:00.000Z', '2026-12-17T08:45:00.000Z')`)
    .run(row.id, row.kind, row.taskId, row.principleId, row.content);
}

const SCRIBE = JSON.stringify({ principleDraft: { title: '备份优先', statement: '修改配置文件前先备份原文件。' }, risks: [] });

/** A principle with a bound scribe artifact; optionally plus a (failed) owner_brief task and artifact. */
function seed(options: { brief?: 'none' | 'unlinked' | 'linked' } = {}): void {
  const connection = new SqliteConnection({ workspaceDir, readonly: false });
  const db = connection.getDb();
  seedTask(db, 'scribe-task', 'scribe', 'succeeded');
  seedArtifact(db, { id: 'scribe-artifact', kind: 'principle', taskId: 'scribe-task', principleId: 'principle-1', content: SCRIBE });
  if (options.brief !== undefined && options.brief !== 'none') {
    seedTask(db, 'brief-task', 'owner_brief', 'failed');
    seedArtifact(db, {
      id: 'brief-artifact', kind: 'owner_brief', taskId: 'brief-task',
      principleId: options.brief === 'linked' ? 'principle-1' : null,
      content: JSON.stringify({ schemaVersion: 1, kind: 'owner_brief' }),
    });
  }
  connection.close();
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-brief-console-'));
  workspaceDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  writeLedger();
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function facts() {
  return new GovernanceProjectionCollector(workspaceDir).collect('principle-1', AS_OF);
}

describe('governance projection', () => {
  it('an unlinked owner_brief artifact (as the runner writes it) changes nothing', async () => {
    seed();
    const without = await facts();
    fs.rmSync(path.join(workspaceDir, '.pd'), { recursive: true, force: true });
    seed({ brief: 'unlinked' });
    const withBrief = await facts();
    expect(withBrief).toEqual(without);
    expect(withBrief.tasks.map((t) => t.taskKind)).not.toContain('owner_brief');
    expect(deriveOwnerGovernanceView(withBrief)).toEqual(deriveOwnerGovernanceView(without));
  });

  // Characterisation (why the runner never sets sourcePrincipleId): the collector
  // whitelists the six pipeline task kinds, so a linked brief TASK is dropped, but
  // the linked ARTIFACT still joins the lineage. Result: weak lineage confidence and
  // a metadata_malformed data-quality issue on the principle's governance page.
  it('a LINKED owner_brief artifact degrades the principle projection (weak lineage + data-quality issues)', async () => {
    seed({ brief: 'linked' });
    const linked = await facts();
    expect(linked.lineage.artifactIds).toContain('brief-artifact');
    expect(linked.lineage.confidence).toBe('weak');
    expect(linked.tasks.map((t) => t.taskKind)).not.toContain('owner_brief');
    expect(linked.collectionIssues).toContainEqual(expect.objectContaining({
      source: 'task', reasonCode: 'metadata_malformed', sourceRef: { type: 'task', id: 'brief-task' },
    }));
  });
});
describe('Owner decision view', () => {
  it('an unlinked owner_brief row changes nothing in the principle view', async () => {
    seed();
    const without = await new OwnerDecisionViewModel(workspaceDir).getView('principle-1', AS_OF);
    fs.rmSync(path.join(workspaceDir, '.pd'), { recursive: true, force: true });
    seed({ brief: 'unlinked' });
    const withBrief = await new OwnerDecisionViewModel(workspaceDir).getView('principle-1', AS_OF);
    expect(withBrief).toEqual(without);
  });

  // Observed: even when linked, a failed brief task is not in the governance task
  // set, so the decision view itself (state, inbox, blockers, actions) is unchanged.
  it('even a LINKED failed brief task leaves the decision view unchanged', async () => {
    seed();
    const without = await new OwnerDecisionViewModel(workspaceDir).getView('principle-1', AS_OF);
    fs.rmSync(path.join(workspaceDir, '.pd'), { recursive: true, force: true });
    seed({ brief: 'linked' });
    const linked = await new OwnerDecisionViewModel(workspaceDir).getView('principle-1', AS_OF);
    expect(linked).toEqual(without);
  });
});