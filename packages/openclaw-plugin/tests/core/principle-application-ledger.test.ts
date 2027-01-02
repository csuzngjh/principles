/**
 * PRI-531 review-fix regression tests: ledger writer contract details that
 * the BDD scenarios do not pin down — id pairing alignment and digest bounds
 * are call-site obligations; these tests document the writer-side contract.
 *
 * PRI-755: self-report capture validates the reported id against the native run's
 * persisted prompt-delivery receipt — the mission's soundness
 * guarantee: every recorded self_reported row's principle id was actually
 * injected into that session.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { SqliteConnection, SqliteInterventionEvidenceStore, getDefaultPdConfig } from '@principles/core/runtime';
import { getInterventionEvidenceIngress } from '@principles/host-runtime';
import {
  alignActivationIds,
  recordSelfReportFromText,
  clearPrincipleApplicationLedgerCache,
} from '../../src/core/principle-application-ledger.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import { primeOpenclawTestDatabases, seedOpenClawPromptDelivery } from '../test-utils.js';

describe('alignActivationIds (review fix: injected-subset pairing)', () => {
  const principles = [
    { principleId: 'princ-A', activationId: 'act-A' },
    { principleId: 'princ-B', activationId: 'act-B' },
    { principleId: 'princ-C', activationId: 'act-C' },
  ];

  it('returns activation ids aligned with the injected subset (budget truncation drops the tail)', () => {
    const injected = new Set(['princ-A', 'princ-B']);
    expect(alignActivationIds(principles, injected)).toEqual(['act-A', 'act-B']);
  });

  it('drops middle principles too, keeping order', () => {
    const injected = new Set(['princ-A', 'princ-C']);
    expect(alignActivationIds(principles, injected)).toEqual(['act-A', 'act-C']);
  });

  it('empty injection yields empty alignment', () => {
    expect(alignActivationIds(principles, new Set())).toEqual([]);
  });
});

describe('recordSelfReportFromText — PRI-755 native prompt delivery validation', () => {
  let workspaceDir = '';
  let readerConn: SqliteConnection | undefined;
  const warnings: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };
  const receiptOptions = { runId: 'native-run', logger };
  const deliver = (sessionId: string, activationId = 'act-fixture', artifactId = 'art-fixture', runId = 'native-run'): void => {
    seedOpenClawPromptDelivery({ workspaceDir, sessionId, runId, principleId: 'T-01', activationId, artifactId });
  };


  const enableFlag = (): void => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));
  };

  const countSelfReports = (): number =>
    (readerConn!.getDb()
      .prepare("SELECT COUNT(*) AS n FROM principle_applications WHERE kind='self_reported'")
      .get() as { n: number }).n;

  const seedNormalizedSelfReport = (input: {
    sourceKind: 'openclaw_plugin_event_log' | 'openclaw_application_ledger';
    sessionId: string;
    activationId: string;
    occurredAt: string;
    claimText: string;
  }): void => {
    const ingress = getInterventionEvidenceIngress();
    const activationRef = ingress.resolveActivationOccurrenceRef(workspaceDir, input.activationId);
    if (!activationRef) throw new Error(`test fixture activation unavailable: ${input.activationId}`);
    const result = ingress.appendObservationBatch({
      workspaceDir,
      batch: {
        evidenceScopeId: ingress.evidenceScopeIdFor(workspaceDir),
        sourceKind: input.sourceKind,
        adapterVersion: 'test-self-report',
        recordedAt: new Date().toISOString(),
        observations: [{
          observationKey: `openclaw|application|agent_claimed|${input.sessionId}|T-01`,
          sourceLocator: `openclaw-application-ledger:${input.sessionId}`,
          kind: 'application',
          nativeRefs: { hostKind: 'openclaw', sessionId: input.sessionId },
          principleId: 'T-01',
          occurredAt: input.occurredAt,
          activationRef,
          payload: { proofMethod: 'agent_claimed', action: 'self_reported', claimText: input.claimText },
        }],
      },
    });
    if (!result.ok) throw new Error(`test fixture normalized mirror failed: ${result.reason}`);
  };

  beforeEach(() => {
    clearPrincipleApplicationLedgerCache();
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ledger-validate-'));
    primeOpenclawTestDatabases(workspaceDir);
    readerConn = new SqliteConnection({ workspaceDir, readonly: true });
    warnings.length = 0;
    enableFlag();
  });

  afterEach(() => {
    readerConn?.close();
    readerConn = undefined;
    clearPrincipleApplicationLedgerCache();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('Case 1: reported id in the tracked injection set → recorded', () => {
    deliver('sess-valid');
    const written = recordSelfReportFromText(
      workspaceDir,
      '📌 应用了你的原则「T-01」：先读调用方再动手',
      'sess-valid',
      receiptOptions,
    );
    expect(written).toBe(1);
    expect(countSelfReports()).toBe(1);
    expect(warnings).toHaveLength(0);
  });

  it('Case 2: reported id not in the tracked injection set → skipped with warn', () => {
    deliver('sess-partial');
    const written = recordSelfReportFromText(
      workspaceDir,
      '📌 应用了你的原则「T-06」：自称用了没注入的原则',
      'sess-partial',
      receiptOptions,
    );
    expect(written).toBe(0);
    expect(countSelfReports()).toBe(0);
    expect(warnings.some((m) => m.includes('T-06') && m.includes('no unique prompt delivery'))).toBe(true);
  });

  it('Case 3: session without a tracked injection set → not recorded', () => {
    const written = recordSelfReportFromText(
      workspaceDir,
      '📌 应用了你的原则「T-01」：会话从未注入',
      'sess-none',
      receiptOptions,
    );
    expect(written).toBe(0);
    expect(countSelfReports()).toBe(0);
    expect(warnings.some((m) => m.includes('no unique prompt delivery'))).toBe(true);
  });

  it('duplicate report (same session × principle) → still exactly one row', () => {
    deliver('sess-valid');
    recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「T-01」：第一次', 'sess-valid', receiptOptions);
    recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「T-01」：第二次', 'sess-valid', receiptOptions);
    expect(countSelfReports()).toBe(1);
  });

  it('replays the original activation metadata and source time after deactivation and a clock rollback', () => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));

    const setup = new SqliteConnection(workspaceDir);
    const db = setup.getDb();
    const now = '2026-10-01T00:00:00.000Z';
    for (const [activationId, artifactId, text] of [
      ['act-original', 'art-original', 'original activation'],
      ['act-current', 'art-current', 'current activation'],
    ]) {
      db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                  content_json, created_at, updated_at)
                  VALUES (?, 'principle', ?, 'T-01', ?, ?, ?)`)
        .run(artifactId, `task-${activationId}`, JSON.stringify({ principleId: 'T-01', text }), now, now);
      db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                  VALUES (?, ?, ?, 'prompt', 'prompt_activate', 'ref', ?)`)
        .run(activationId, `idem-${activationId}`, artifactId, now);
    }
    setup.close();

    const sessionId = 'sess-self-report-retry';
    try {
      const faultDb = new SqliteConnection(workspaceDir);
      faultDb.getDb().exec(`
        CREATE TRIGGER fail_first_normalized_mirror
        BEFORE INSERT ON intervention_evidence_records
        WHEN NEW.record_kind = 'application'
        BEGIN SELECT RAISE(ABORT, 'injected first-mirror failure'); END;
      `);
      faultDb.close();
      deliver(sessionId, 'act-original', 'art-original');
      // A second run submitted the same activation before the first claim.
      // Its identical callback after a mirror failure cannot prove the first
      // claim's content provenance, even though id, digest and time all match.
      deliver(sessionId, 'act-original', 'art-original', 'nearby-native-run');
      recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：原始持久化声明',
        sessionId,
        receiptOptions,
      );
      expect(countSelfReports()).toBe(1);
      const countNormalizedRows = (): number => (readerConn!.getDb()
        .prepare("SELECT COUNT(*) AS n FROM intervention_evidence_records WHERE record_kind = 'application'")
        .get() as { n: number }).n;
      expect(countNormalizedRows()).toBe(0);
      expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('injected first-mirror failure')]));

      const clearFaultDb = new SqliteConnection(workspaceDir);
      clearFaultDb.getDb().exec('DROP TRIGGER fail_first_normalized_mirror');
      clearFaultDb.getDb().prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?')
        .run('2026-10-02T00:00:00.000Z', 'act-original');
      clearFaultDb.close();
      // The source was committed before the mirror failed. Retry after a small
      // clock rollback: the source time, not the retry time, identifies its mirror.
      const sourceTime = readerConn!.getDb().prepare(
        "SELECT created_at FROM principle_applications WHERE kind = 'self_reported' AND session_id = ?",
      ).get(sessionId) as { created_at: string };
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.parse(sourceTime.created_at) - 1000);
        recordSelfReportFromText(
          workspaceDir,
          '📌 应用了你的原则「T-01」：原始持久化声明',
          sessionId,
          { runId: 'nearby-native-run', logger },
        );
      } finally {
        vi.useRealTimers();
      }
      expect(countNormalizedRows()).toBe(1);
      deliver(sessionId, 'act-current', 'art-current', 'second-native-run');
      recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：重放时的新声明',
        sessionId,
        { runId: 'second-native-run', logger },
      );

      const source = readerConn!.getDb().prepare(`
        SELECT activation_id, digest, created_at FROM principle_applications
        WHERE kind = 'self_reported' AND principle_id = 'T-01' AND session_id = ?
      `).get(sessionId) as { activation_id: string; digest: string; created_at: string };
      const normalized = readerConn!.getDb().prepare(`
        SELECT activation_id, activation_ref_json, content_ref_json, occurred_at, payload_json FROM intervention_evidence_records
        WHERE source_kind = 'openclaw_application_ledger'
          AND source_locator = ?
          AND observation_key = ?
      `).get(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { activation_id: string | null; activation_ref_json: string | null; content_ref_json: string | null; occurred_at: string | null; payload_json: string };
      expect(countNormalizedRows()).toBe(1);
      // F13: the digest is a fact-only sha256 fingerprint (never verbatim text).
      expect(source.activation_id).toBe('act-original');
      expect(source.digest).toMatch(/^sha256:[0-9a-f]{64}\(\d+B\)$/);
      expect(normalized.activation_id).toBe('act-original');
      expect(JSON.parse(normalized.activation_ref_json ?? '{}')).toMatchObject({
        activationId: 'act-original',
        idempotencyKey: 'idem-act-original',
        artifactId: 'art-original',
        activatedAt: now,
      });
      expect(normalized.content_ref_json).toBeNull();
      expect(normalized.occurred_at).toBe(source.created_at);
      expect(warnings.some((message) => message.includes('normalized mirror identity is conflicting or malformed'))).toBe(false);
      // F13: the mirrored claimText IS the persisted digest (a fact-only
      // sha256 fingerprint) — the original verbatim claim text is stored
      // nowhere, and the replay cannot rewrite lineage with the new claim.
      expect(JSON.parse(normalized.payload_json).claimText).toBe(source.digest);
      expect(JSON.parse(normalized.payload_json).claimText).toMatch(/^sha256:[0-9a-f]{64}\(\d+B\)$/);
      expect(JSON.parse(normalized.payload_json).claimText).not.toBe('重放时的新声明');
      const audit = new SqliteInterventionEvidenceStore(readerConn!).readAuditRelations({
        type: 'activation', activationId: 'act-original',
      });
      expect(audit.available).toBe(true);
      if (audit.available) {
        expect(audit.relations.applications[0]?.associationStatus).toBe('linked');
        expect(audit.relations.unresolvedReferences).toHaveLength(0);
      }
    } finally {
      clearPrincipleApplicationLedgerCache();
    }
  });

  it('keeps a missing original activation as a partial reference during durable self-report replay', () => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));

    const setup = new SqliteConnection(workspaceDir);
    const db = setup.getDb();
    const now = '2026-10-01T00:00:00.000Z';
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                content_json, created_at, updated_at)
                VALUES ('art-current', 'principle', 'task-current', 'T-01', ?, ?, ?)`)
      .run(JSON.stringify({ principleId: 'T-01', text: 'current principle' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                VALUES ('act-current', 'idem-current', 'art-current', 'prompt', 'prompt_activate', 'ref', ?)`)
      .run(now);
    setup.close();

    const sessionId = 'sess-self-report-missing-activation';
    try {
      // Historical source row from a pre-run-bound writer. A missing early
      // activation must stay partial and cannot be upgraded from a later run.
      const legacyDb = new SqliteConnection(workspaceDir);
      legacyDb.getDb().prepare(`INSERT INTO principle_applications
        (principle_id, activation_id, channel, level, kind, session_id, digest, created_at)
        VALUES ('T-01', 'act-original-missing', 'prompt', 'effect', 'self_reported', ?, ?, ?)`)
        .run(sessionId, `sha256:${'a'.repeat(64)}(10B)`, new Date().toISOString());
      legacyDb.close();

      // Replay sees a different current injection, but must use the durable
      // source activation id instead of silently attributing today's one.
      deliver(sessionId, 'act-current', 'art-current', 'second-native-run');
      recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：重放时的声明',
        sessionId,
        { runId: 'second-native-run', logger },
      );

      const source = readerConn!.getDb().prepare(`
        SELECT activation_id, digest, created_at FROM principle_applications
        WHERE kind = 'self_reported' AND principle_id = 'T-01' AND session_id = ?
      `).get(sessionId) as { activation_id: string | null; digest: string; created_at: string };
      const normalized = readerConn!.getDb().prepare(`
        SELECT activation_id, activation_ref_json, occurred_at, payload_json FROM intervention_evidence_records
        WHERE source_kind = 'openclaw_application_ledger'
          AND source_locator = ? AND observation_key = ?
      `).get(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { activation_id: string | null; activation_ref_json: string | null; occurred_at: string | null; payload_json: string };
      expect(source.activation_id).toBe('act-original-missing');
      expect(source.digest).toMatch(/^sha256:[0-9a-f]{64}\(\d+B\)$/);
      expect(normalized.activation_id).toBe('act-original-missing');
      expect(normalized.activation_ref_json).toBeNull();
      expect(normalized.occurred_at).toBe(source.created_at);
      // F13: mirrored claimText = the persisted sha256 fingerprint, never text.
      expect(JSON.parse(normalized.payload_json).claimText).toBe(source.digest);
      expect(JSON.parse(normalized.payload_json).claimText).toMatch(/^sha256:[0-9a-f]{64}\(\d+B\)$/);

      const audit = new SqliteInterventionEvidenceStore(readerConn!).readAuditRelations({
        type: 'activation', activationId: 'act-original-missing',
      });
      expect(audit.available).toBe(true);
      if (audit.available) {
        expect(audit.relations.applications[0]?.activationRef).toBeUndefined();
        expect(audit.relations.applications[0]?.associationStatus).toBe('pending_association');
        expect(audit.relations.unresolvedReferences).toContainEqual({
          evidenceId: audit.relations.applications[0]!.evidenceId,
          missingKey: 'act-original-missing',
          field: 'activationRef',
        });
      }
    } finally {
      clearPrincipleApplicationLedgerCache();
    }
  });

  it('keeps an already-resolved normalized mirror immutable when its activation is later deactivated', () => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));

    const setup = new SqliteConnection(workspaceDir);
    const db = setup.getDb();
    const timestamp = '2026-10-01T00:00:00.000Z';
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                content_json, created_at, updated_at)
                VALUES ('art-stable', 'principle', 'task-stable', 'T-01', ?, ?, ?)`)
      .run(JSON.stringify({ principleId: 'T-01', text: 'original' }), timestamp, timestamp);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                VALUES ('act-stable', 'idem-stable', 'art-stable', 'prompt', 'prompt_activate', 'ref', ?)`)
      .run(timestamp);
    setup.close();

    const sessionId = 'sess-self-report-stable-mirror';
    try {
      deliver(sessionId, 'act-stable', 'art-stable');
      recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「T-01」：持久声明', sessionId, receiptOptions);
      const before = readerConn!.getDb().prepare(`
        SELECT source_kind, activation_id, activation_ref_json, record_digest FROM intervention_evidence_records
        WHERE source_kind = 'openclaw_application_ledger' AND source_locator = ? AND observation_key = ?
      `).get(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { source_kind: string; activation_id: string; activation_ref_json: string; record_digest: string };
      expect(before.source_kind).toBe('openclaw_application_ledger');
      expect(before.activation_id).toBe('act-stable');
      expect(before.activation_ref_json).toContain('sourceSnapshotDigest');

      const deactivate = new SqliteConnection(workspaceDir);
      deactivate.getDb().prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?')
        .run('2026-10-02T00:00:00.000Z', 'act-stable');
      deactivate.close();
      deliver(sessionId, 'act-stable', 'art-stable');
      recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「T-01」：持久声明', sessionId, receiptOptions);

      const after = readerConn!.getDb().prepare(`
        SELECT source_kind, activation_id, activation_ref_json, record_digest FROM intervention_evidence_records
        WHERE source_kind = 'openclaw_application_ledger' AND source_locator = ? AND observation_key = ?
      `).get(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { source_kind: string; activation_id: string; activation_ref_json: string; record_digest: string };
      expect(after).toEqual(before);
      expect(warnings.some((message) => message.includes('source_conflict'))).toBe(false);
    } finally {
      clearPrincipleApplicationLedgerCache();
    }
  });

  it('reuses a healthy legacy OpenClaw event-log mirror without creating a new-source row', () => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));
    const activationTime = '2026-10-01T00:00:00.000Z';
    const setup = new SqliteConnection(workspaceDir);
    setup.getDb().prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                content_json, created_at, updated_at) VALUES ('art-legacy', 'principle', 'task-legacy', 'T-01', ?, ?, ?)`)
      .run(JSON.stringify({ principleId: 'T-01', text: 'legacy content' }), activationTime, activationTime);
    setup.getDb().prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                VALUES ('act-legacy', 'idem-legacy', 'art-legacy', 'prompt', 'prompt_activate', 'ref', ?)`)
      .run(activationTime);
    setup.close();

    const sessionId = 'sess-legacy-mirror';
    const claimText = '原始持久化声明';
    try {
      const faultDb = new SqliteConnection(workspaceDir);
      faultDb.getDb().exec(`
        CREATE TRIGGER fail_legacy_mirror
        BEFORE INSERT ON intervention_evidence_records
        WHEN NEW.record_kind = 'application'
        BEGIN SELECT RAISE(ABORT, 'skip normalized mirror during seed'); END;
      `);
      faultDb.close();
      deliver(sessionId, 'act-legacy', 'art-legacy');
      recordSelfReportFromText(workspaceDir, `📌 应用了你的原则「T-01」：${claimText}`, sessionId, receiptOptions);
      const clearFaultDb = new SqliteConnection(workspaceDir);
      clearFaultDb.getDb().exec('DROP TRIGGER fail_legacy_mirror');
      clearFaultDb.close();
      warnings.length = 0;
      const source = readerConn!.getDb().prepare(`SELECT created_at, digest FROM principle_applications
        WHERE kind = 'self_reported' AND principle_id = 'T-01' AND session_id = ?`).get(sessionId) as { created_at: string; digest: string };

      seedNormalizedSelfReport({
        sourceKind: 'openclaw_plugin_event_log', sessionId, activationId: 'act-legacy',
        occurredAt: source.created_at,
        // F13: the mirror identity is keyed on the PERSISTED digest form (the
        // sha256 fingerprint), which is what the replay compares against.
        claimText: source.digest,
      });
      recordSelfReportFromText(workspaceDir, `📌 应用了你的原则「T-01」：${claimText}`, sessionId, receiptOptions);

      const rows = readerConn!.getDb().prepare(`SELECT source_kind, evidence_id FROM intervention_evidence_records
        WHERE source_locator = ? AND observation_key = ?`).all(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { source_kind: string; evidence_id: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.source_kind).toBe('openclaw_plugin_event_log');
      expect(warnings).toHaveLength(0);
    } finally {
      clearPrincipleApplicationLedgerCache();
    }
  });

  it('degrades on conflicting legacy and new self-report mirrors without merging or deleting either row', () => {
    const cfg = getDefaultPdConfig() as unknown as {
      features: Record<string, { category?: string; enabled: boolean }>;
    };
    cfg.features.principle_receipt_self_report = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));
    const activationTime = '2026-10-01T00:00:00.000Z';
    const setup = new SqliteConnection(workspaceDir);
    setup.getDb().prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                content_json, created_at, updated_at) VALUES ('art-conflict', 'principle', 'task-conflict', 'T-01', ?, ?, ?)`)
      .run(JSON.stringify({ principleId: 'T-01', text: 'content' }), activationTime, activationTime);
    setup.getDb().prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                VALUES ('act-conflict', 'idem-conflict', 'art-conflict', 'prompt', 'prompt_activate', 'ref', ?)`)
      .run(activationTime);
    setup.close();

    const sessionId = 'sess-conflict-mirror';
    const claimText = '原始持久化声明';
    try {
      const faultDb = new SqliteConnection(workspaceDir);
      faultDb.getDb().exec(`
        CREATE TRIGGER fail_conflict_mirror
        BEFORE INSERT ON intervention_evidence_records
        WHEN NEW.record_kind = 'application'
        BEGIN SELECT RAISE(ABORT, 'skip normalized mirror during seed'); END;
      `);
      faultDb.close();
      deliver(sessionId, 'act-conflict', 'art-conflict');
      recordSelfReportFromText(workspaceDir, `📌 应用了你的原则「T-01」：${claimText}`, sessionId, receiptOptions);
      const clearFaultDb = new SqliteConnection(workspaceDir);
      clearFaultDb.getDb().exec('DROP TRIGGER fail_conflict_mirror');
      clearFaultDb.close();
      const source = readerConn!.getDb().prepare(`SELECT created_at FROM principle_applications
        WHERE kind = 'self_reported' AND principle_id = 'T-01' AND session_id = ?`).get(sessionId) as { created_at: string };
      seedNormalizedSelfReport({
        sourceKind: 'openclaw_plugin_event_log', sessionId, activationId: 'act-conflict',
        occurredAt: source.created_at, claimText,
      });
      seedNormalizedSelfReport({
        sourceKind: 'openclaw_application_ledger', sessionId, activationId: 'act-conflict',
        occurredAt: source.created_at, claimText: 'conflicting mirror claim',
      });

      recordSelfReportFromText(workspaceDir, `📌 应用了你的原则「T-01」：${claimText}`, sessionId, receiptOptions);
      const rows = readerConn!.getDb().prepare(`SELECT source_kind FROM intervention_evidence_records
        WHERE source_locator = ? AND observation_key = ?`).all(
        `openclaw-application-ledger:${sessionId}`,
        `openclaw|application|agent_claimed|${sessionId}|T-01`,
      ) as { source_kind: string }[];
      expect(rows.map((row) => row.source_kind).sort()).toEqual([
        'openclaw_application_ledger', 'openclaw_plugin_event_log',
      ]);
      expect(warnings.some((message) => message.includes('conflicting or malformed'))).toBe(true);
    } finally {
      clearPrincipleApplicationLedgerCache();
    }
  });

  it('no marker line → zero writes, no warnings (no-footer regression)', () => {
    deliver('sess-valid');
    const written = recordSelfReportFromText(
      workspaceDir,
      '普通回复，没有 📌 标记行',
      'sess-valid',
      receiptOptions,
    );
    expect(written).toBe(0);
    expect(countSelfReports()).toBe(0);
    expect(warnings).toHaveLength(0);
  });

  it('unknown session + no marker → no warnings either (false-alarm regression, review P2)', () => {
    const written = recordSelfReportFromText(
      workspaceDir,
      '普通回复，没有 📌 标记行，会话也从未注入',
      'sess-none',
      receiptOptions,
    );
    expect(written).toBe(0);
    expect(warnings).toHaveLength(0);
  });

  it('empty injection round overwrites the stale set → later marker skipped (staleness regression, review P1)', () => {
    deliver('sess-valid');
    // Current run has no receipt for any principle.
    const written = recordSelfReportFromText(
      workspaceDir,
      '📌 应用了你的原则「T-01」：上一轮用过',
      'sess-valid',
      { runId: 'later-empty-run', logger },
    );
    expect(written).toBe(0);
    expect(countSelfReports()).toBe(0);
    expect(warnings.some((m) => m.includes('T-01') && m.includes('no unique prompt delivery'))).toBe(true);
  });

  it('control characters in an untrusted marker id cannot forge log lines (rc-8 regression, review P1)', () => {
    deliver('sess-valid');
    const injected = 'T-01\n[PD:GATE] forged log line';
    const written = recordSelfReportFromText(
      workspaceDir,
      `📌 应用了你的原则「${injected}」：尝试日志注入`,
      'sess-valid',
      receiptOptions,
    );
    expect(written).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);
    // The raw control character must never reach the log output.
    for (const line of warnings) {
      expect(line).not.toContain('\n');
      expect(line).toContain('\\n');
    }
  });

  it('a callback with no native run id skips with the stable reason and one SystemLogger event (R1b)', () => {
    const systemLog = vi.spyOn(SystemLogger, 'log').mockImplementation(() => {});
    try {
      deliver('sess-valid');

      const first = recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：没有运行标识',
        'sess-valid',
        { logger }, // no runId — e.g. a host that never provides the native run
      );
      expect(first).toBe(0);
      expect(countSelfReports()).toBe(0);
      expect(warnings.some((m) => m.includes('self_report_native_run_missing'))).toBe(true);

      const second = recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：仍然没有运行标识',
        'sess-valid',
        { logger },
      );
      expect(second).toBe(0);

      const reasonEvents = systemLog.mock.calls.filter(([, eventType]) => eventType === 'self_report_native_run_missing');
      expect(reasonEvents).toHaveLength(1);
      expect(String(reasonEvents[0]?.[0])).toBe(workspaceDir);
    } finally {
      systemLog.mockRestore();
    }
  });

  it('an older core without readOpenClawPromptDelivery skips with the stable reason and one SystemLogger event, never the old attribution (R4)', () => {
    const systemLog = vi.spyOn(SystemLogger, 'log').mockImplementation(() => {});
    const storeProto = SqliteInterventionEvidenceStore.prototype as unknown as Record<string, unknown>;
    const original = storeProto.readOpenClawPromptDelivery;
    // Simulate the mixed install: new plugin + an older published core whose
    // store class lacks the run-scoped reader (same `^` semver range).
    delete storeProto.readOpenClawPromptDelivery;
    try {
      deliver('sess-valid');
      const written = recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：旧 core 下无法归属',
        'sess-valid',
        receiptOptions,
      );
      expect(written).toBe(0);
      expect(countSelfReports()).toBe(0);
      expect(warnings.some((m) => m.includes('self_report_prompt_receipt_reader_unavailable'))).toBe(true);
      expect(warnings.some((m) => m.includes('write failed'))).toBe(false);

      recordSelfReportFromText(
        workspaceDir,
        '📌 应用了你的原则「T-01」：第二次旧 core',
        'sess-valid',
        receiptOptions,
      );
      const reasonEvents = systemLog.mock.calls.filter(([, eventType]) => eventType === 'self_report_prompt_receipt_reader_unavailable');
      expect(reasonEvents).toHaveLength(1);
    } finally {
      storeProto.readOpenClawPromptDelivery = original;
      systemLog.mockRestore();
    }
    // Restored capability: the same capture now records again (1 row; session×principle dedup keeps it at 1).
    const restored = recordSelfReportFromText(
      workspaceDir,
      '📌 应用了你的原则「T-01」：能力恢复后写入',
      'sess-valid',
      receiptOptions,
    );
    expect(restored).toBe(1);
  });
});
