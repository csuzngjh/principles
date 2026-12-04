import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { admitGovernanceSignals, ensureGovernanceSchema } from '@principles/host-runtime';

/** Dedicated browser workspace; never adds rows to the shared Focus seed. */
export function seedPainFlow(workspaceDir: string, degraded: boolean): void {
  const config = getDefaultPdConfig();
  const flags = config.features as Record<string, { category: 'quiet'; enabled: boolean }>;
  for (const id of ['automatic_pain_submission', 'host.workbuddy', 'workbuddy_conversation_ingestion']) {
    flags[id] = { category: 'quiet', enabled: true };
  }
  const configDir = join(workspaceDir, '.pd');
  const stateDir = join(workspaceDir, '.state');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), JSON.stringify(config));

  const state = new SqliteConnection({ workspaceDir, readonly: false });
  try {
    state.getDb();
  } finally {
    state.close();
  }

  const trajectoryPath = join(stateDir, 'trajectory.db');
  if (degraded) {
    // SQLite will reject this file; exercise the real backend degradation,
    // not a mocked response or a zero-row database that looks healthy.
    writeFileSync(trajectoryPath, 'This is intentionally not a SQLite database.');
    return;
  }

  const day = 86_400_000;
  const recent = new Date(Date.now() - day).toISOString();
  const old = new Date(Date.now() - 8 * day).toISOString();
  const db = new Database(trajectoryPath);
  try {
    applyTrajectorySchemaBase(db);
    ensureGovernanceSchema(db);
    const seed = db.transaction(() => {
      const turn = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, 1, ?, ?)');
      const confirmation = db.prepare(`
        INSERT INTO signal_confirmations
          (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json,
           suggested_type, status, resolution, created_at)
        VALUES (?, ?, ?, ?, ?, '[]', 'correction', 'pending', 'inbox_candidate', ?)
      `);
      for (const [action, excerpt, time] of [
        ['approve', 'E2E: confirm this correction', recent],
        ['dismiss', 'E2E: dismiss this correction', recent],
        ['acknowledge', 'E2E: acknowledge this observation', recent],
        ['expired', 'E2E: expired correction', old],
      ] as const) {
        const session = `e2e-flow-session-${action}`;
        const { lastInsertRowid } = turn.run(session, excerpt, time);
        confirmation.run(`e2e-flow-${action}`, session, lastInsertRowid, session, excerpt, time);
      }
      const observation = db.prepare(`
        INSERT INTO governance_observations
          (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id,
           kind, logical_key, source, completeness, retention_class, observed_at)
        VALUES (1, ?, 'e2e-flow', 'e2e-flow', ?, 'user_turn', ?, 'transcript', 'complete', ?, ?)
      `);
      for (const [host, id, retention, time] of [
        ['openclaw', 'mirrored', 'operational', recent],
        ['codex', 'active', 'operational', recent],
        ['codex', 'out-of-window', 'operational', old],
        ['codex', 'expired', 'expired', recent],
        ['workbuddy', 'active', 'promoted', recent],
      ] as const) {
        observation.run(host, id, `e2e-flow-${host}-${id}`, retention, time);
      }
    });
    seed();
  } finally {
    db.close();
  }
  const admissions = admitGovernanceSignals({ workspaceDir, candidates: [] });
  if (!admissions.ok) throw new Error(`Could not initialize Inbox admissions: ${admissions.reason}`);
}
