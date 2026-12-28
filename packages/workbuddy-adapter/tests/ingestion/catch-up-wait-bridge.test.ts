/**
 * The wait bridge of the WorkBuddy catch-up (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §5.1.1) is one more SOURCE of targets — sessions whose live
 * correction is still waiting for its evidence. It must not be a precondition:
 * when the wait list cannot be read, the ordinary checkpointed catch-up still
 * walks its rollouts in that cycle, and the failure is reported (rc-9).
 *
 * Real workspace, real transcript, real checkpoint. Only the wait-list read is
 * forced to fail; everything else is the production code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { listGovernanceObservations, recordConversationIngestionConsent } from '@principles/host-runtime';
import { cleanupTempDirs, makeGovernance, makeHome } from '../helpers/workbench.js';
import { ingestWorkbuddyConversation } from '../../src/ingestion/ingestion.js';
import { catchUpWorkbuddyIngestion } from '../../src/ingestion/catch-up.js';

vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  listAwaitingEvidenceNativeTriggers: () => ({ ok: false, reason: 'trajectory_database_unavailable:database is locked', nextAction: 'inspect the workspace trajectory.db' }),
}));

afterAll(cleanupTempDirs);

const SESSION_ID = 'b1b2c3d4-1111-4222-8333-444455557777';
const LATE_TEXT = '追补的一轮对话（等待列表不可读时仍要补上）';

function makeFixture(): { home: string; workspaceDir: string; transcriptPath: string } {
  const home = makeHome();
  const workspaceDir = makeGovernance(home, { workbuddyFlag: true });
  const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('features' in parsed)) throw new Error('governance config has no features mapping');
  (parsed as { features: Record<string, unknown> }).features['workbuddy_conversation_ingestion'] = { category: 'quiet', enabled: true };
  fs.writeFileSync(configPath, JSON.stringify(parsed));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), '');
  const recorded = recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
    decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: explicit Owner directive',
  });
  if (!recorded.ok) throw new Error(`consent fixture write failed: ${recorded.reason}`);

  const projectDir = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(projectDir, `${SESSION_ID}.jsonl`);
  const now = Date.now();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000011', timestamp: now, type: 'message', role: 'user', sessionId: SESSION_ID, content: [{ type: 'input_text', text: '<user_query>第一轮对话</user_query>' }] }),
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000012', timestamp: now + 1, type: 'message', role: 'assistant', sessionId: SESSION_ID, content: [{ type: 'output_text', text: '已收到' }] }),
  ].join('\n') + '\n');
  return { home, workspaceDir, transcriptPath };
}

describe('catch-up when the wait list cannot be read', () => {
  it('still drains the checkpointed rollout and reports the wait-list failure', () => {
    const fixture = makeFixture();
    const first = ingestWorkbuddyConversation({
      workspaceDir: fixture.workspaceDir,
      rawPayload: {
        hook_event_name: 'Stop', session_id: SESSION_ID, transcript_path: fixture.transcriptPath,
        stop_hook_active: false, generation_id: 'generation-0001',
      },
      sessionId: SESSION_ID,
      ingestionEnabled: true,
      home: fixture.home,
    });
    expect(first.status).toBe('ingested');

    fs.appendFileSync(fixture.transcriptPath, `${JSON.stringify({
      id: '00000000-0000-4000-8000-000000000013', timestamp: Date.now() + 2, type: 'message', role: 'user', sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: `<user_query>${LATE_TEXT}</user_query>` }],
    })}\n`);

    const caught = catchUpWorkbuddyIngestion({ workspaceDir: fixture.workspaceDir, ingestionEnabled: true, home: fixture.home });
    // the failure is reported, not swallowed …
    expect(caught.status).toBe('degraded');
    expect(caught.warnings.some((warning) => warning.startsWith('awaiting_evidence_targets_unavailable:trajectory_database_unavailable:'))).toBe(true);
    // … and it did not stop the ordinary catch-up
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
    const observed = listGovernanceObservations({ workspaceDir: fixture.workspaceDir, rolloutIdentity: SESSION_ID });
    expect(observed.ok).toBe(true);
    const userTurns = observed.ok ? observed.observations.filter((row) => row.kind === 'user_turn').map((row) => row.visibleText) : [];
    expect(userTurns).toContain(LATE_TEXT);
  });
});
