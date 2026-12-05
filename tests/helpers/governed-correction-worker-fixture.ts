import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase, CorrectionObserver, getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  ensureGovernanceSchema,
  CorrectionCueLearner,
  readSignalHealth,
  recordConversationIngestionConsent,
  resolveSharedCorrectionKeywordStoreForDetection,
} from '@principles/host-runtime';

type HostKind = 'codex' | 'workbuddy';
interface Worker {
  (options: {
    workspaceDir: string;
    now: Date;
    stage2Classifier: null;
    idleTurnAuditor: null;
    correctionObserverMinIntervalMs?: number;
    logger?: { info(message: string): void; warn(message: string): void; error(message: string): void };
  }): Promise<{ mode: string; reason?: string }>;
}

const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 10, minute));
const learnedTerm = 'confirm scope before edits';

function writeWorkspace(workspaceDir: string, host: HostKind, enabled = true): void {
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features[`host.${host}`] = { category: 'core', enabled: true };
  config.features[`${host}_conversation_ingestion`] = { category: 'quiet', enabled: false };
  config.features.internalization_auto_consumer.enabled = true;
  if (enabled) delete config.features.correction_observer;
  else config.features.correction_observer.enabled = false;
  config.internalAgents.agents.diagnostician.enabled = false;
  delete config.internalAgents.agents.correctionObserver;
  config.runtimeProfiles['pd.default'] = {
    type: 'pi-ai', provider: 'anthropic', model: 'claude-3-5-sonnet',
    apiKeyEnv: 'PD_WORKER_CORRECTION_FIXTURE_KEY', baseUrl: 'http://127.0.0.1:9/v1',
  };
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  const state = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  try { state.getDb(); } finally { state.close(); }
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  try { applyTrajectorySchemaBase(db); ensureGovernanceSchema(db); } finally { db.close(); }
}

function addTurn(workspaceDir: string, host: HostKind, order: number, text: string, now: Date): void {
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  const iso = now.toISOString();
  try {
    db.prepare('INSERT OR IGNORE INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(host, 'shared-session-id', 'shared-session-id', iso, iso);
    const row = db.prepare('SELECT id FROM governance_rollouts WHERE host_kind = ? AND rollout_identity = ?')
      .get(host, 'shared-session-id') as { id: number };
    db.prepare(`
      INSERT INTO governance_observations (
        rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key,
        source_order, visible_text, source, completeness, retention_class, observed_at
      ) VALUES (?, ?, 'shared-session-id', 'shared-session-id', ?, 'user_turn', ?, ?, ?, 'test-fixture', 'complete', 'operational', ?)
    `).run(row.id, host, `turn-${order}`, `${host}:turn-${order}`, order, text, iso);
  } finally {
    db.close();
  }
}

function setConsent(workspaceDir: string, host: HostKind, decision: 'granted' | 'revoked'): void {
  expect(recordConversationIngestionConsent(workspaceDir, host, {
    decision, decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'correction-worker-fixture',
  }).ok).toBe(true);
}

/** Runs unchanged worker and stores; only the model boundary is stubbed. */
export function describeGovernedCorrectionWorker(
  host: HostKind,
  worker: Worker,
  readLiveness: (workspaceDir: string) => Record<string, unknown> | null,
): void {
  describe(`${host} worker correction-optimization tail`, () => {
    const roots: string[] = [];
    const other = host === 'codex' ? 'workbuddy' : 'codex';
    const workspace = (enabled = true) => {
      const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-${host}-learn-`));
      roots.push(workspaceDir);
      writeWorkspace(workspaceDir, host, enabled);
      vi.stubEnv('PD_WORKER_CORRECTION_FIXTURE_KEY', 'fake-key-not-for-provider-use');
      addTurn(workspaceDir, host, 1, `I asked you to ${learnedTerm}.`, at(0));
      addTurn(workspaceDir, other, 1, 'OTHER HOST PRIVATE TURN', at(0));
      setConsent(workspaceDir, other, 'granted');
      return { workspaceDir, stateDir: path.join(workspaceDir, '.state') };
    };
    const cycle = (workspaceDir: string, now: Date, warn = vi.fn()) => worker({
      workspaceDir, now, stage2Classifier: null, idleTurnAuditor: null,
      logger: { info: vi.fn(), warn, error: vi.fn() },
    });
    const spyModel = () => vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue({
      updated: true, summary: 'fixture', updates: { [learnedTerm]: { action: 'add', weight: 0.6, reasoning: 'literal correction' } },
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    });

    it('learns from the permitted host, publishes to detection, and keeps the original cooldown deadline', async () => {
      const { workspaceDir, stateDir } = workspace();
      setConsent(workspaceDir, host, 'granted');
      const run = spyModel();
      expect((await cycle(workspaceDir, at(1))).mode).toBe('ready');
      expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        recentMessages: [`I asked you to ${learnedTerm}.`], trajectoryHistory: [],
      }));
      const store = JSON.parse(fs.readFileSync(path.join(stateDir, 'correction_keywords.json'), 'utf8'));
      expect(store.keywords).toContainEqual(expect.objectContaining({ term: learnedTerm, source: 'llm' }));
      expect(resolveSharedCorrectionKeywordStoreForDetection(workspaceDir).terms[learnedTerm]).toMatchObject({ source: 'llm_learned' });
      expect(readSignalHealth(stateDir)).toMatchObject({ observerLastSuccessAt: at(1).toISOString(), observerConsecutiveFailures: 0 });

      addTurn(workspaceDir, host, 2, 'A new eligible turn during cooldown', at(2));
      expect((await cycle(workspaceDir, at(3))).mode).toBe('ready');
      expect(run).toHaveBeenCalledTimes(1);
      expect(readSignalHealth(stateDir)?.observerLastSuccessAt).toBe(at(1).toISOString());

      expect((await cycle(workspaceDir, at(16))).mode).toBe('ready');
      expect(run).toHaveBeenCalledTimes(2);
      expect(readSignalHealth(stateDir)?.observerLastSuccessAt).toBe(at(16).toISOString());
    });

    it.each(['missing', 'revoked', 'flag-off'])('does not dispatch or write a dictionary when %s', async (reason) => {
      const { workspaceDir, stateDir } = workspace(reason !== 'flag-off');
      if (reason !== 'missing') setConsent(workspaceDir, host, 'granted');
      if (reason === 'revoked') setConsent(workspaceDir, host, 'revoked');
      const run = spyModel();
      expect((await cycle(workspaceDir, at(1))).mode).toBe('ready');
      expect(run).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(stateDir, 'correction_keywords.json'))).toBe(false);
      expect(readSignalHealth(stateDir)).toBeNull();
    });

    it('does not count a model-supplied FP with no attested trajectory hit', async () => {
      const { workspaceDir, stateDir } = workspace();
      setConsent(workspaceDir, host, 'granted');
      const learner = CorrectionCueLearner.get(stateDir);
      learner.add({ term: 'existing shared cue', weight: 0.8, source: 'llm' });
      const before = learner.find('existing shared cue');
      const model = spyModel().mockResolvedValue({
        updated: false, summary: 'unattested FP', fpAnalysisStatus: 'completed', fpTerms: ['existing shared cue'],
      });
      expect((await cycle(workspaceDir, at(1))).mode).toBe('ready');
      expect(model).toHaveBeenCalledTimes(1);
      expect(learner.find('existing shared cue')).toEqual(before);
    });

    it('does not apply a model verdict after the Owner revokes consent during dispatch', async () => {
      const { workspaceDir, stateDir } = workspace();
      setConsent(workspaceDir, host, 'granted');
      CorrectionCueLearner.get(stateDir);
      const file = path.join(stateDir, 'correction_keywords.json');
      const before = fs.readFileSync(file);
      const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockImplementation(async () => {
        setConsent(workspaceDir, host, 'revoked');
        return { updated: true, summary: 'late', updates: { [learnedTerm]: { action: 'add', weight: 0.6, reasoning: 'late' } } };
      });
      expect((await cycle(workspaceDir, at(1))).mode).toBe('ready');
      expect(run).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(file)).toEqual(before);
      expect(readSignalHealth(stateDir)).toBeNull();
    });

    it('keeps the completed cycle ready when optimization fails', async () => {
      const { workspaceDir, stateDir } = workspace();
      setConsent(workspaceDir, host, 'granted');
      const warn = vi.fn();
      vi.spyOn(CorrectionObserver.prototype, 'run').mockImplementation(async () => {
        expect(readLiveness(workspaceDir)).toMatchObject({ runningStage: null, lastCycleMode: 'ready' });
        throw new Error('fixture model failure');
      });
      expect(await cycle(workspaceDir, at(1), warn)).toMatchObject({ mode: 'ready' });
      expect(readLiveness(workspaceDir)).toMatchObject({ runningStage: null, lastCycleMode: 'ready' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('model_dispatch_failed'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture model failure');
      expect(readSignalHealth(stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
    });
  });
}
