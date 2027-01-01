import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockDb = {
  prepare: vi.fn(),
  close: vi.fn(),
};

const Database = vi.mocked(await import('better-sqlite3')).default;

vi.mock('better-sqlite3', () => ({
  default: vi.fn(function () { return mockDb; }),
}));

const mockExistsSync = vi.hoisted(() => vi.fn());

vi.mock('fs', () => ({
  existsSync: mockExistsSync,
  default: { existsSync: mockExistsSync },
}));

vi.mock('../store/sqlite-connection.js', () => ({
  SqliteConnection: vi.fn(function () {
    return {
      getDb: () => mockDb,
      close: () => mockDb.close(),
    };
  }),
}));

import { InternalizationChainIntegrityReadModel } from '../internalization-chain-integrity-read-model.js';

const WS = '/fake/workspace';

function _mockQuery(sql: string, rows: unknown[]) {
  mockDb.prepare.mockImplementation((s: string) => {
    if (s === sql) {
      return { all: vi.fn(() => rows), get: vi.fn(() => undefined) };
    }
    return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
  });
}

function _setupAllQueries(data: {
  candidates?: unknown[];
  tasks?: unknown[];
  runs?: unknown[];
  piArtifacts?: unknown[];
}) {
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('principle_candidates')) {
      return { all: vi.fn(() => data.candidates ?? []), get: vi.fn(() => undefined) };
    }
    if (sql.includes('FROM tasks')) {
      return { all: vi.fn(() => data.tasks ?? []), get: vi.fn(() => undefined) };
    }
    if (sql.includes('FROM runs')) {
      return { all: vi.fn(() => data.runs ?? []), get: vi.fn(() => undefined) };
    }
    if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
      return { all: vi.fn(() => data.piArtifacts ?? []), get: vi.fn(() => undefined) };
    }
    if (sql.includes('artifact_id FROM artifacts')) {
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    }
    return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
  });
}

describe('InternalizationChainIntegrityReadModel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExistsSync.mockReturnValue(true);
    Database.mockImplementation(function () { return mockDb; });
  });

  it('returns error when DB does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.overallStatus).toBe('error');
    expect(result.brokenLinks.length).toBeGreaterThan(0);
    expect(result.brokenLinks[0]?.type).toBe('database_missing');
  });

  it('returns ok when no broken links exist', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => [{ candidate_id: 'c1', task_id: 't1', source_run_id: 'run1' }]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'succeeded', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 1, max_attempts: 3, diagnostic_json: '{"candidateId":"c1"}' },
          { task_id: 't2', task_kind: 'philosopher', status: 'pending', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 0, max_attempts: 3, diagnostic_json: '{"parentTaskId":"t1","dependencyTaskIds":["t1"]}' },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        if (sql.includes("r.execution_status = 'running'")) return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
        return { all: vi.fn(() => [{ run_id: 'run1', task_id: 't1', execution_status: 'succeeded' }]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
        return { all: vi.fn(() => [{ artifact_id: 'pia1', artifact_kind: 'principle', source_task_id: 't1' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.overallStatus).toBe('ok');
    expect(result.brokenLinks.length).toBe(0);
  });

  it('reports missing dreamer task for consumed candidate', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => [{ candidate_id: 'c1', task_id: 't_nonexistent', source_run_id: 'r1' }]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.overallStatus).not.toBe('ok');
    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task')).toBe(true);
  });

  it('reports missing PI artifact for succeeded dreamer', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'succeeded', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run1', task_id: 't1', execution_status: 'succeeded' }]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_pi_artifact')).toBe(true);
  });

  it('reports task succeeded but no succeeded run', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'succeeded', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run1', task_id: 't1', execution_status: 'failed' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'task_succeeded_no_succeeded_run')).toBe(true);
  });

  it('reports lease stuck with expired lease', () => {
    const pastDate = new Date(Date.now() - 60000).toISOString();
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'leased', result_ref: null, lease_owner: 'owner1', lease_expires_at: pastDate, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'lease_stuck')).toBe(true);
  });

  it('does NOT report missing_dreamer_task for consumed defer candidate (PRI-253)', () => {
    // Deferred candidates correctly have no dreamer task — they never enter internalization
    _setupAllQueries({
      candidates: [{ candidate_id: 'c-defer', task_id: 'diag-1', source_run_id: 'r1' }],
      tasks: [],  // no dreamer for this candidate — correct for defer
      runs: [],
      piArtifacts: [],
    });
    // The candidate must have recommendation_kind = 'defer' in the source_recommendation_json
    // The read model queries the candidates table — we need to provide the recommendation_kind column
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-defer',
            task_id: 'diag-1',
            source_run_id: 'r1',
            recommendation_kind: 'defer',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task' && l.candidateId === 'c-defer')).toBe(false);
  });

  it('DOES report missing_dreamer_task for consumed actionable candidate without dreamer (PRI-253)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-action',
            task_id: 'diag-2',
            source_run_id: 'r2',
            recommendation_kind: 'principle',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task' && l.candidateId === 'c-action')).toBe(true);
  });

  it('does NOT report missing_dreamer_task for consumed candidate mapped to skill channel (MVP-quiet)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-impl',
            task_id: 'diag-impl',
            source_run_id: 'r-impl',
            recommendation_kind: 'implementation',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task' && l.candidateId === 'c-impl')).toBe(false);
  });

  it('DOES report missing_dreamer_task for consumed candidate mapped to prompt channel', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-prompt',
            task_id: 'diag-prompt',
            source_run_id: 'r-prompt',
            recommendation_kind: 'prompt',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task' && l.candidateId === 'c-prompt')).toBe(true);
  });

  it('DOES report missing_dreamer_task for consumed candidate mapped to code_tool_hook channel', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-rule',
            task_id: 'diag-rule',
            source_run_id: 'r-rule',
            recommendation_kind: 'rule',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'missing_dreamer_task' && l.candidateId === 'c-rule')).toBe(true);
  });

  it('includes generatedAt in output', () => {
    mockExistsSync.mockReturnValue(false);
    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.generatedAt).toBeTruthy();
    expect(new Date(result.generatedAt).getTime()).not.toBeNaN();
  });

  it('reports running_run_unverified when an unbound running row has a nonleased task', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'failed', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run1', task_id: 't1', execution_status: 'running' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'running_run_unverified')).toBe(true);
  });

  it('sets runId on unverified running row broken link', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'failed', result_ref: null, lease_owner: null, lease_expires_at: null, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run-orphan', task_id: 't1', execution_status: 'running' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    const link = result.brokenLinks.find(l => l.type === 'running_run_unverified');
    expect(link?.runId).toBe('run-orphan');
  });

  it('reports unverified rather than stuck when the live task has no exact binding', () => {
    const futureDate = new Date(Date.now() + 60000).toISOString();
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'leased', result_ref: null, lease_owner: 'owner1', lease_expires_at: futureDate, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run1', task_id: 't1', execution_status: 'running' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'running_run_unverified')).toBe(true);
    expect(result.brokenLinks.some(l => l.type === 'running_run_stuck')).toBe(false);
  });

  it('reports unverified execution outcome when task no longer exists', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run-ghost', task_id: 'ghost-task', execution_status: 'running' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    const link = result.brokenLinks.find(l => l.type === 'running_run_unverified');
    expect(link).toBeDefined();
    expect(link?.reason).toContain('task no longer exists');
  });

  it('improves lease_stuck recommendedAction to reference integrity-repair', () => {
    const pastDate = new Date(Date.now() - 60000).toISOString();
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => [
          { task_id: 't1', task_kind: 'dreamer', status: 'leased', result_ref: null, lease_owner: 'owner1', lease_expires_at: pastDate, attempt_count: 1, max_attempts: 3, diagnostic_json: null },
        ]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    const link = result.brokenLinks.find(l => l.type === 'lease_stuck');
    expect(link?.recommendedAction).toContain('integrity-repair');
  });

  // F10-2 regression: principle_candidates.source_run_id → runs.run_id dangling reference
  it('reports candidate_source_run_id_dangling when consumed candidate references non-existent run (F10-2)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-dangling-run',
            task_id: 't-dangling',
            source_run_id: 'run-does-not-exist',
            recommendation_kind: 'principle',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        // runs table is empty — source_run_id 'run-does-not-exist' is a dangling reference
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    const link = result.brokenLinks.find(l => l.type === 'candidate_source_run_id_dangling');
    expect(link).toBeDefined();
    expect(link?.severity).toBe('error');
    expect(link?.candidateId).toBe('c-dangling-run');
    expect(link?.runId).toBe('run-does-not-exist');
    expect(link?.reason).toContain('run-does-not-exist');
    expect(link?.recommendedAction.length).toBeGreaterThan(0);
    expect(result.overallStatus).not.toBe('ok');
  });

  it('does NOT report candidate_source_run_id_dangling when source_run_id exists in runs (F10-2 negative)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-ok',
            task_id: 't-ok',
            source_run_id: 'run-exists',
            recommendation_kind: 'defer', // defer → no missing_dreamer_task noise
          }]),
          get: vi.fn(() => undefined),
        };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => [{ run_id: 'run-exists', task_id: 't-ok', execution_status: 'succeeded' }]), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'candidate_source_run_id_dangling')).toBe(false);
  });

  it('does NOT report candidate_source_run_id_dangling when source_run_id is null (F10-2 edge)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return {
          all: vi.fn(() => [{
            candidate_id: 'c-null-run',
            task_id: 't-null',
            source_run_id: null,
            recommendation_kind: 'defer',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'candidate_source_run_id_dangling')).toBe(false);
  });

  // F9-2 regression: activations.artifact_id → pi_artifacts.artifact_id dangling reference
  it('reports activation_artifact_id_dangling when active activation references non-existent artifact (F9-2)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
        // pi_artifacts table is empty — artifact_id 'art-does-not-exist' is dangling
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM activations')) {
        return {
          all: vi.fn(() => [{
            activation_id: 'act-1',
            artifact_id: 'art-does-not-exist',
            channel: 'code_tool_hook',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    const link = result.brokenLinks.find(l => l.type === 'activation_artifact_id_dangling');
    expect(link).toBeDefined();
    expect(link?.severity).toBe('error');
    expect(link?.artifactId).toBe('art-does-not-exist');
    expect(link?.reason).toContain('act-1');
    expect(link?.reason).toContain('code_tool_hook');
    expect(link?.recommendedAction.length).toBeGreaterThan(0);
    expect(result.overallStatus).not.toBe('ok');
  });

  it('does NOT report activation_artifact_id_dangling when artifact_id exists (F9-2 negative)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM tasks')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM runs')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
        return {
          all: vi.fn(() => [{ artifact_id: 'art-exists', artifact_kind: 'principle', source_task_id: 't-art' }]),
          get: vi.fn(() => undefined),
        };
      }
      if (sql.includes('FROM activations')) {
        return {
          all: vi.fn(() => [{
            activation_id: 'act-2',
            artifact_id: 'art-exists',
            channel: 'prompt',
          }]),
          get: vi.fn(() => undefined),
        };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'activation_artifact_id_dangling')).toBe(false);
  });

  it('does NOT report activation_artifact_id_dangling for deactivated activations (F9-2 edge)', () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('principle_candidates')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM pi_artifacts') && !sql.includes('WHERE')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('FROM activations')) {
        // The read-model query filters `WHERE deactivated_at IS NULL` — so this
        // mock should NOT be hit for deactivated activations. We return empty
        // to simulate the SQL filter correctly excluding deactivated rows.
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
    });

    const model = new InternalizationChainIntegrityReadModel({ workspaceDir: WS });
    const result = model.check();

    expect(result.brokenLinks.some(l => l.type === 'activation_artifact_id_dangling')).toBe(false);
  });
});
