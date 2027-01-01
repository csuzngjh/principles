import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { openCoreSqliteDatabase, safeCloseCoreSqliteDatabase } from '@principles/core/runtime/sqlite-open';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordObservationOpportunity } from '@principles/core/runtime/forward-evidence';
import { buildForwardObservationRealAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { tryCloseObservationOpportunityWhenAuthorized } from '../src/forward-observation.js';

describe('V12 authorized exact WorkBuddy close', () => {
  it('natural Stop settles only exact opportunities with an approved rule', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-exact-stop-'));
    try {
      const dbPath = resolveTrajectoryDbPath(workspaceDir);
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = openCoreSqliteDatabase(dbPath, { readonly: false, fileMustExist: false });
      try {
        applyTrajectorySchemaBase(db, { views: true });
        for (const [turnId, toolCallId] of [['approved', 'tool-1'], ['plain', 'tool-2'], ['ambiguous', 'tool-3'], ['unrelated', 'tool-4']]) {
          recordObservationOpportunity(db, { hostKind: 'workbuddy', sessionId: 's1', turnId: turnId!, toolCallId: toolCallId!, toolName: 'exec', params: {}, workspaceDir, preReceivedAt: new Date().toISOString() });
        }
        db.prepare("UPDATE observation_opportunities SET pain_state = 'ambiguous' WHERE turn_id = 'ambiguous'").run();
      } finally { safeCloseCoreSqliteDatabase(db); }
      const plain = tryCloseObservationOpportunityWhenAuthorized({ workspaceDir, hostKind: 'workbuddy', sessionId: 's1', turnId: 'plain' });
      expect(plain).toMatchObject({ closed: false, status: 'indeterminate', matched: 1, indeterminateCount: 1 });
      fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), JSON.stringify(buildForwardObservationRealAuthorization({
        workspaceDir, decisionId: 'test-exact-stop', purpose: 'isolated test', hostKinds: ['workbuddy'],
        effectiveAt: new Date(Date.now()-1000).toISOString(), expiresAt: new Date(Date.now()+60_000).toISOString(),
        closeRules: [{ ruleId: 'wb-exact', closeEvidenceKinds: ['workbuddy_stop_exact'], painSettlement: 'close_boundary' }],
      })));
      const approved = tryCloseObservationOpportunityWhenAuthorized({ workspaceDir, hostKind: 'workbuddy', sessionId: 's1', turnId: 'approved' });
      expect(approved).toMatchObject({ closed: true, status: 'closed', matched: 1, closedCount: 1 });
      const ambiguous = tryCloseObservationOpportunityWhenAuthorized({ workspaceDir, hostKind: 'workbuddy', sessionId: 's1', turnId: 'ambiguous' });
      expect(ambiguous).toMatchObject({ closed: false, status: 'indeterminate', matched: 1, indeterminateCount: 1 });
      const check = openCoreSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
      try {
        expect(check.prepare("SELECT turn_id, close_state, close_reason FROM observation_opportunities ORDER BY turn_id").all()).toEqual([
          { turn_id: 'ambiguous', close_state: 'INDETERMINATE', close_reason: 'pain_channel_unsettled' },
          { turn_id: 'approved', close_state: 'CLOSED', close_reason: 'approved_close_rule:wb-exact' },
          { turn_id: 'plain', close_state: 'INDETERMINATE', close_reason: 'turn_close_observed_pain_settlement_unproven' },
          { turn_id: 'unrelated', close_state: 'OPEN', close_reason: null },
        ]);
      } finally { safeCloseCoreSqliteDatabase(check); }
    } finally { fs.rmSync(workspaceDir, { recursive: true, force: true }); }
  });
});
