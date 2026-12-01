import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { SqliteConnection } from '../store/sqlite-connection.js';
import { ActivationCompatibilityReadModel } from '../activation-compatibility-read-model.js';
import { createRuleArtifact, seedArtifactToDb, type TestWorkspace } from '../activation/__tests__/helpers.js';

/**
 * Persisted-workspace regression fixture (P1-3): a workspace upgraded from an
 * older PD may hold an ACTIVE owner-approved rule whose RuleCode reads
 * `input.session.recentThinking` — a contract symbol the current runtime
 * removed. The compatibility read model must detect it; it must NOT silently
 * report clean (which would let an upgrade change the rule's semantics), and
 * it must never mutate the workspace.
 */

function createBareWorkspace(): TestWorkspace {
  // Local variant of the shared helper (avoids pulling the dispatcher deps
  // we do not need here) — same real-SQLite production stores.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-compat-scan-'));
  fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
  const connection = new SqliteConnection({ workspaceDir: tmpDir });
  connection.getDb();
  return {
    workspaceDir: tmpDir,
    connection,
    approvalStore: null as never,
    stateStore: null as never,
    artifactStore: null as never,
    cleanup: () => {
      connection.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const LEGACY_RECENT_THINKING_CODE = `function evaluate(input, helpers) {
  var hasRecentDiagnosis = false;
  if (input.session && input.session.recentThinking === true) { hasRecentDiagnosis = true; }
  if (!hasRecentDiagnosis) {
    return { decision: 'requireApproval', matched: true, reason: 'no recent diagnosis evidence' };
  }
  return { decision: 'allow', matched: false };
}`;

const CLEAN_V2_CODE = `function evaluate(input, helpers) {
  var h = input.context && input.context.history;
  if (h && h.status === 'available' && h.recentCalls.length > 0) {
    return { decision: 'requireApproval', matched: true, reason: 'diagnosis evidence present' };
  }
  return { decision: 'allow', matched: false, reason: 'cannot verify: history unavailable' };
}`;

function seedActiveCodeToolHookRule(
  ws: TestWorkspace,
  spec: { artifactId: string; ruleId: string; implementationCode: string; activationId: string },
): void {
  const { artifactId, ruleId, implementationCode, activationId } = spec;
  const artifact = createRuleArtifact({
    artifactId,
    sourceRuleId: ruleId,
    contentJson: JSON.stringify({
      ruleId,
      implementationCode,
      ruleHostGateDecision: 'accepted_shadow',
      affectedTools: ['write_file'],
    }),
  });
  seedArtifactToDb(ws, artifact);
  const db = ws.connection.getDb();
  db.prepare(`
    INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
    VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)
  `).run(activationId, `idem-${activationId}`, artifactId, ruleId, new Date().toISOString());
}

function seedRawContentRule(
  ws: TestWorkspace,
  spec: { artifactId: string; activationId: string; contentJson: string },
): void {
  const { artifactId, activationId, contentJson } = spec;
  // pi_artifacts is unique on (source_task_id, artifact_kind, revision_epoch),
  // so each seeded malformed artifact needs its own task.
  const artifact = createRuleArtifact({ artifactId, sourceTaskId: `task-${artifactId}`, sourceRuleId: `rule-${artifactId}`, contentJson });
  seedArtifactToDb(ws, artifact);
  ws.connection.getDb().prepare(`
    INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
    VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)
  `).run(activationId, `idem-${activationId}`, artifactId, `impl://${artifactId}`, new Date().toISOString());
}

describe('ActivationCompatibilityReadModel', () => {
  it('detects an active rule that reads the retired recentThinking contract', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-legacy-1', ruleId: 'rule-real-diagnosis-first', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-legacy-1' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.ok).toBe(false);
      expect(result.status).toBe('legacy_dependency');
      expect(result.scannedActivations).toBe(1);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({
        symbol: 'recentThinking',
        ruleId: 'rule-real-diagnosis-first',
        activationId: 'act-legacy-1',
        channel: 'code_tool_hook',
      });
      expect(result.reason).toBe('legacy_rule_contract_dependency');
      expect(result.nextAction).toContain('Migrate or deactivate');
    } finally {
      ws.cleanup();
    }
  });

  it('passes a clean RuleContextV2-only active rule', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-clean-1', ruleId: 'rule-clean-v2', implementationCode: CLEAN_V2_CODE, activationId: 'act-clean-1' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.ok).toBe(true);
      expect(result.status).toBe('clean');
      expect(result.findings).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it('ignores deactivated rules (only active activations block upgrades)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-legacy-2', ruleId: 'rule-retired-old', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-legacy-2' });
      ws.connection.getDb().prepare(
        'UPDATE activations SET deactivated_at = ? WHERE activation_id = ?',
      ).run(new Date().toISOString(), 'act-legacy-2');
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.status).toBe('clean');
      expect(result.scannedActivations).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  it('treats a workspace without state.db as a clean pass (fresh install)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-compat-empty-'));
    try {
      const result = new ActivationCompatibilityReadModel({ workspaceDir: tmpDir }).scan();
      expect(result.ok).toBe(true);
      expect(result.status).toBe('no_state_db');
      // Side-effect-free: no state.db was created by the scan (EP-02).
      expect(fs.existsSync(path.join(tmpDir, '.pd', 'state.db'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never mutates the scanned workspace (activations and artifacts intact)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-legacy-3', ruleId: 'rule-kept-3', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-legacy-3' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.ok).toBe(false);
      const db = ws.connection.getDb();
      const activations = db.prepare('SELECT COUNT(*) AS n FROM activations').get() as { n: number };
      const artifacts = db.prepare('SELECT COUNT(*) AS n FROM pi_artifacts').get() as { n: number };
      expect(activations.n).toBe(1);
      expect(artifacts.n).toBeGreaterThanOrEqual(1);
    } finally {
      ws.cleanup();
    }
  });

  // ── 2B-a: skipped rows must be counted and attributable ──────────────────

  it('counts an unparseable content_json instead of dropping the row silently', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, { artifactId: 'art-bad-json', activationId: 'act-bad-json', contentJson: '{not json' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.scannedActivations).toBe(0);
      expect(result.skipped).toEqual([
        { reason: 'invalid_content_json', count: 1, sampleActivationIds: ['act-bad-json'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  // ── 5B-A: `clean` means "nothing to find AND everything was scanned" ─────

  it('reports incomplete (not clean) when every active row could not be scanned', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, { artifactId: 'art-unreadable-1', activationId: 'act-unreadable-1', contentJson: '{not json' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      // `ok` keeps its "the scan itself did not crash" meaning — an
      // incomplete scan is observability, not a crash.
      expect(result.ok).toBe(true);
      expect(result.status).toBe('incomplete');
      expect(result.findings).toEqual([]);
      expect(result.reason).toBe('unscannable_active_rows');
      expect(result.nextAction).toBeDefined();
    } finally {
      ws.cleanup();
    }
  });

  it('reports incomplete when a readable row exists but another row was skipped', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-clean-3', ruleId: 'rule-clean-v2', implementationCode: CLEAN_V2_CODE, activationId: 'act-clean-3' });
      seedRawContentRule(ws, { artifactId: 'art-unreadable-2', activationId: 'act-unreadable-2', contentJson: '[]' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.ok).toBe(true);
      expect(result.status).toBe('incomplete');
      expect(result.scannedActivations).toBe(1);
      expect(result.skipped).toHaveLength(1);
    } finally {
      ws.cleanup();
    }
  });

  // Hard constraint: `incomplete` is a distinct status. It must never be
  // merged into `legacy_dependency` and must never be downgraded to `clean`.
  // This test enumerates the skipped non-empty shapes; if an implementation
  // change turns any of them into `clean`, it goes red.
  it('never reports clean while any active row was skipped', () => {
    const cases: { name: string; seed: (ws: TestWorkspace) => void }[] = [
      {
        name: 'only skipped rows',
        seed: (ws) => seedRawContentRule(ws, { artifactId: 'only-skip', activationId: 'act-only-skip', contentJson: '{oops' }),
      },
      {
        name: 'clean row + skipped row',
        seed: (ws) => {
          seedActiveCodeToolHookRule(ws, { artifactId: 'mixed-clean', ruleId: 'rule-mixed-clean', implementationCode: CLEAN_V2_CODE, activationId: 'act-mixed-clean' });
          seedRawContentRule(ws, { artifactId: 'mixed-skip', activationId: 'act-mixed-skip', contentJson: '{oops' });
        },
      },
      {
        name: 'legacy row + skipped row',
        seed: (ws) => {
          seedActiveCodeToolHookRule(ws, { artifactId: 'mixed-legacy', ruleId: 'rule-mixed-legacy', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-mixed-legacy' });
          seedRawContentRule(ws, { artifactId: 'legacy-skip', activationId: 'act-legacy-skip', contentJson: '{oops' });
        },
      },
    ];

    for (const testCase of cases) {
      const ws = createBareWorkspace();
      try {
        testCase.seed(ws);
        const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
        expect(result.skipped.length, `${testCase.name}: fixture must produce a skip`).toBeGreaterThan(0);
        expect(result.status, `${testCase.name}: skipped rows must not read as clean`).not.toBe('clean');
      } finally {
        ws.cleanup();
      }
    }
  });

  it('keeps legacy_dependency when findings and skipped rows coexist (never merged into incomplete)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-legacy-4', ruleId: 'rule-legacy-4', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-legacy-4' });
      seedRawContentRule(ws, { artifactId: 'art-bad-4', activationId: 'act-bad-4', contentJson: '{oops' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.ok).toBe(false);
      expect(result.status).toBe('legacy_dependency');
      expect(result.findings).toHaveLength(1);
      expect(result.skipped).toHaveLength(1);
    } finally {
      ws.cleanup();
    }
  });

  it('attributes a JSON payload that is not an object and one without implementationCode', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, { artifactId: 'art-array', activationId: 'act-array', contentJson: '[]' });
      seedRawContentRule(ws, { artifactId: 'art-no-code', activationId: 'act-no-code', contentJson: JSON.stringify({ ruleId: 'rule-x' }) });
      seedRawContentRule(ws, { artifactId: 'art-empty-json', activationId: 'act-empty-json', contentJson: '' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.skipped).toEqual(expect.arrayContaining([
        { reason: 'content_not_object', count: 1, sampleActivationIds: ['act-array'] },
        { reason: 'missing_implementation_code', count: 1, sampleActivationIds: ['act-no-code'] },
        { reason: 'missing_content_json', count: 1, sampleActivationIds: ['act-empty-json'] },
      ]));
    } finally {
      ws.cleanup();
    }
  });

  it('aggregates per reason and caps sampleActivationIds at five', () => {
    const ws = createBareWorkspace();
    try {
      for (let i = 0; i < 6; i += 1) {
        seedRawContentRule(ws, { artifactId: `art-bad-${i}`, activationId: `act-bad-${i}`, contentJson: '{oops' });
      }
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toMatchObject({ reason: 'invalid_content_json', count: 6 });
      expect(result.skipped[0]?.sampleActivationIds).toHaveLength(5);
    } finally {
      ws.cleanup();
    }
  });

  it('reports an empty skipped list when every active row was scanned', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-clean-2', ruleId: 'rule-clean-v2', implementationCode: CLEAN_V2_CODE, activationId: 'act-clean-2' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.skipped).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });
});

// ── PRI-1326: evidence-semantics classification (active AND historical) ─────

describe('ActivationCompatibilityReadModel — evidence compatibility (PRI-1326)', () => {
  const RAW_PATH_CODE = `function evaluate(input) {
    if (input.action.normalizedPath === '/etc/passwd') {
      return { decision: 'block', matched: true, reason: 'sensitive path' };
    }
    return { decision: 'allow', matched: false, reason: 'ok' };
  }`;

  it('classifies an ACTIVE raw-path artifact as evidence_incompatible with activation attribution', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-active', ruleId: 'rule-ev-active', implementationCode: RAW_PATH_CODE, activationId: 'act-ev-active' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.status).toBe('evidence_incompatible');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(result.evidenceCompatibility.findings).toHaveLength(1);
      expect(result.evidenceCompatibility.findings[0]).toMatchObject({
        artifactId: 'art-ev-active',
        activationId: 'act-ev-active',
        defectClass: 'raw_normalized_path_comparison',
      });
      expect(result.evidenceCompatibility.nextAction).toMatch(/\S/);
    } finally {
      ws.cleanup();
    }
  });

  it('classifies a DEACTIVATED raw-path artifact as evidence_incompatible (historical reactivation hazard)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-hist', ruleId: 'rule-ev-hist', implementationCode: RAW_PATH_CODE, activationId: 'act-ev-hist' });
      ws.connection.getDb().prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?')
        .run(new Date().toISOString(), 'act-ev-hist');
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      // The retired-contract dimension sees no ACTIVE rows...
      expect(result.status).toBe('clean');
      expect(result.scannedActivations).toBe(0);
      // ...but the evidence dimension still classifies the persisted artifact.
      expect(result.evidenceCompatibility.status).toBe('evidence_incompatible');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(result.evidenceCompatibility.findings[0]).toMatchObject({
        artifactId: 'art-ev-hist',
        defectClass: 'raw_normalized_path_comparison',
      });
      expect(result.evidenceCompatibility.findings[0]?.activationId).toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });

  it('reports evidence clean for a validated artifact that only reads retired-session fields (dimension separation)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-retired', ruleId: 'rule-retired-only', implementationCode: LEGACY_RECENT_THINKING_CODE, activationId: 'act-ev-retired' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.status).toBe('legacy_dependency');
      expect(result.evidenceCompatibility.status).toBe('clean');
      expect(result.evidenceCompatibility.findings).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it('reports evidence incomplete (never clean) when a validated artifact is unreadable', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, { artifactId: 'art-ev-bad', activationId: 'act-ev-bad', contentJson: '{not json' });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.status).toBe('incomplete');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(0);
      expect(result.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_invalid_content_json', count: 1, sampleArtifactIds: ['art-ev-bad'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('treats whitespace-only implementationCode as unclassifiable rather than clean', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, {
        artifactId: 'art-ev-blank',
        activationId: 'act-ev-blank',
        contentJson: JSON.stringify({ ruleId: 'rule-ev-blank', implementationCode: '  \n\t  ' }),
      });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.status).toBe('incomplete');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(0);
      expect(result.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_missing_implementation_code', count: 1, sampleArtifactIds: ['art-ev-blank'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('reports unparseable implementationCode as skipped (never as scanned-and-clean)', () => {
    const ws = createBareWorkspace();
    try {
      seedRawContentRule(ws, {
        artifactId: 'art-ev-garbled',
        activationId: 'act-ev-garbled',
        contentJson: JSON.stringify({ ruleId: 'rule-ev-garbled', implementationCode: 'function evaluate(input) { if (input.action.' }),
      });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.status).toBe('incomplete');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(0);
      expect(result.evidenceCompatibility.findings).toEqual([]);
      expect(result.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_implementation_unparseable', count: 1, sampleArtifactIds: ['art-ev-garbled'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('excludes parse-failed artifacts from the scanned count while scanning the valid ones', () => {
    const ws = createBareWorkspace();
    try {
      // Evidence-clean without any context read: structured_path-guarded
      // current-action matching only (no hidden-context dimension noise).
      const evidenceCleanCode = `function evaluate(input) {
        if (input.action.targetEvidence !== 'structured_path') return { decision: 'allow', matched: false, reason: 'unproven' };
        if (input.action.normalizedPath === '/etc/passwd') return { decision: 'block', matched: true, reason: 'sensitive' };
        return { decision: 'allow', matched: false, reason: 'ok' };
      }`;
      seedRawContentRule(ws, {
        artifactId: 'art-ev-validclean',
        activationId: 'act-ev-validclean',
        contentJson: JSON.stringify({ ruleId: 'rule-ev-validclean', implementationCode: evidenceCleanCode }),
      });
      seedRawContentRule(ws, {
        artifactId: 'art-ev-truncated',
        activationId: 'act-ev-truncated',
        contentJson: JSON.stringify({ ruleId: 'rule-ev-truncated', implementationCode: 'function evaluate(input) { return {' }),
      });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      // The garbled artifact forbids the comply claim even though the valid
      // rule scanned clean: unverified is never clean.
      expect(result.evidenceCompatibility.status).toBe('incomplete');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(result.evidenceCompatibility.findings).toEqual([]);
      expect(result.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_implementation_unparseable', count: 1, sampleArtifactIds: ['art-ev-truncated'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('keeps the unverified population visible when parse failures and findings coexist', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-mixbad', ruleId: 'rule-ev-mixbad', implementationCode: RAW_PATH_CODE, activationId: 'act-ev-mixbad' });
      seedRawContentRule(ws, {
        artifactId: 'art-ev-mixgarbled',
        activationId: 'act-ev-mixgarbled',
        contentJson: JSON.stringify({ ruleId: 'rule-ev-mixgarbled', implementationCode: 'function evaluate(input) {{{' }),
      });
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.status).toBe('evidence_incompatible');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(result.evidenceCompatibility.findings).toHaveLength(1);
      expect(result.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_implementation_unparseable', count: 1, sampleArtifactIds: ['art-ev-mixgarbled'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('attributes the earliest activated_at when multiple active activations reference one artifact (hoisted join parity)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-multi', ruleId: 'rule-ev-multi', implementationCode: RAW_PATH_CODE, activationId: 'act-ev-multi-late' });
      // A second ACTIVE activation for the same artifact with an EARLIER
      // activated_at: the hoisted join must keep the original
      // ORDER BY activated_at ASC LIMIT 1 semantics.
      ws.connection.getDb().prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
        VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)
      `).run('act-ev-multi-early', 'idem-act-ev-multi-early', 'art-ev-multi', 'rule-ev-multi', '2020-01-01T00:00:00.000Z');
      const result = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(result.evidenceCompatibility.findings).toHaveLength(1);
      expect(result.evidenceCompatibility.findings[0]).toMatchObject({
        artifactId: 'art-ev-multi',
        activationId: 'act-ev-multi-early',
      });
    } finally {
      ws.cleanup();
    }
  });

  it('reports evidence clean with zero scanned artifacts on a fresh workspace (no_state_db)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-compat-ev-empty-'));
    try {
      const result = new ActivationCompatibilityReadModel({ workspaceDir: tmpDir }).scan();
      expect(result.status).toBe('no_state_db');
      expect(result.evidenceCompatibility.status).toBe('clean');
      expect(result.evidenceCompatibility.scannedArtifacts).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never mutates governance state while classifying (artifacts and activations intact)', () => {
    const ws = createBareWorkspace();
    try {
      seedActiveCodeToolHookRule(ws, { artifactId: 'art-ev-mut', ruleId: 'rule-ev-mut', implementationCode: RAW_PATH_CODE, activationId: 'act-ev-mut' });
      new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      const db = ws.connection.getDb();
      const artifacts = db.prepare("SELECT validation_status, COUNT(*) AS n FROM pi_artifacts GROUP BY validation_status").all();
      expect(artifacts).toEqual([{ validation_status: 'validated', n: 1 }]);
      const activations = db.prepare('SELECT deactivated_at, COUNT(*) AS n FROM activations GROUP BY deactivated_at').all();
      expect(activations).toEqual([{ deactivated_at: null, n: 1 }]);
    } finally {
      ws.cleanup();
    }
  });
});
