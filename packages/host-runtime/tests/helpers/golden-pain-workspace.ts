import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase, disposePainSignalBridgesForWorkspace, getDefaultPdConfig, SqliteConnection,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { admitGovernanceSignals } from '../../src/governance-signal-admission.js';

export function createGoldenPainWorkspace(host?: 'codex' | 'workbuddy' | 'openclaw') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-golden-pain-'));
  const workspaceDir = host ? path.join(root, '.' + host, 'pd-workspace') : root;
  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  function withTrajectory<T>(fn: (db: Database.Database) => T): T {
    const db = new Database(trajectoryPath);
    try { return fn(db); } finally { db.close(); }
  }
  const close = async () => {
    await disposePainSignalBridgesForWorkspace(workspaceDir);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 30 });
  };
  try {
    fs.mkdirSync(path.dirname(trajectoryPath), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    withTrajectory((db) => applyTrajectorySchemaBase(db));
    const runtime = new SqliteConnection(workspaceDir);
    try { runtime.getDb(); } finally { runtime.close(); }
    const config = getDefaultPdConfig();
    const flags = config.features as Record<string, { category: 'quiet'; enabled: boolean }>;
    for (const key of ['automatic_pain_submission', 'host.workbuddy', 'workbuddy_conversation_ingestion', 'openclaw_diagnostician_consumer']) {
      flags[key] = { category: 'quiet', enabled: true };
    }
    if (host === 'codex') {
      flags['host.codex'] = { category: 'quiet', enabled: true };
      flags.codex_conversation_ingestion = { category: 'quiet', enabled: true };
    }
    config.runtimeProfiles['pd.default'] = {
      type: 'pi-ai', provider: 'canary-prov', model: 'canary-model',
      apiKeyEnv: 'PD_GOLDEN_TEST_KEY', baseUrl: 'http://127.0.0.1:9/v1',
    };
    config.internalAgents.defaultRuntime = 'pd.default';
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    const initialized = admitGovernanceSignals({ workspaceDir, candidates: [] });
    if (!initialized.ok) throw new Error(`admission schema unavailable: ${initialized.reason}`);
    return { root, workspaceDir, withTrajectory, close };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw error;
  }
}
