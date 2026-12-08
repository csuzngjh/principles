/**
 * Task 25.1 acceptance: `pd runtime init --confirm --rebuild-preserve-data` must preserve
 * Owner governance data in `policy_labels` / `policy_label_cases` — the rows themselves,
 * not merely the tables. Labels and cases are never retention-purged, so losing them in a
 * rebuild would silently destroy the rule-improvement evidence base.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore, SqliteFactRequestStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { buildRuntimeInitOutput } from '../../src/commands/runtime-init.js';

describe('pd runtime init rebuild preserves policy label rows', () => {
  it('imports policy_labels and policy_label_cases rows unchanged into the rebuilt baseline', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-labels-'));
    try {
      const connection = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
      const ledger = new SqliteDecisionLedgerStore(connection);
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-labels-project-'));
      try {
        const now = new Date('2026-12-07T10:00:00.000Z');
        const decision = ledger.recordDecision({
          ruleId: 'rule-rebuild',
          ruleLineageId: 'lineage-rebuild',
          artifactId: 'lineage-rebuild',
          activationId: 'activation-rebuild',
          mode: 'live',
          hostKind: 'codex',
          projectWorkspacePath: project,
          hostSessionId: 's-rebuild',
          toolCallId: 'tu-rebuild',
          exprResult: 'true',
          conclusion: 'block',
          missing: { acts: ['investigate'], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: [] },
          facts: { 'session.writeTargets': 4 },
          advisoryDelivered: false,
        }, now);
        const label = ledger.addLabel({
          ruleLineageId: 'lineage-rebuild',
          targetKind: 'decision',
          targetId: decision.decisionId,
          label: 'correct_block',
          note: 'exactly right',
          actorKind: 'owner',
          ownerId: 'owner-rebuild',
        }, now);
        const labelCase = ledger.addLabelCase({
          ruleLineageId: 'lineage-rebuild',
          labelId: label.labelId,
          facts: { 'session.writeTargets': 4 },
          expect: 'trigger',
          description: `Owner label 'correct_block' on decision ${decision.decisionId}`,
        }, now);
        const factRequest = new SqliteFactRequestStore(connection).recordFactRequest({
          observe: 'Whether the command exited successfully',
          why: 'The trigger depends on command failure',
          possibleSource: 'execute tool result exit code',
          principleId: 'principle-rebuild',
          now,
        });
        connection.close();

        // Drift the database so the rebuild path triggers, the way a pre-baseline-update db drifts.
        const statePath = resolveStateDbPath(workspace);
        const drifted = new Database(statePath);
        drifted.exec('DROP TABLE mode_declarations');
        drifted.close();

        const output = buildRuntimeInitOutput(workspace, true, true);
        expect(output.ok).toBe(true);
        expect(output.rebuild).toBeDefined();
        expect(fs.existsSync(output.rebuild?.backupPath ?? '')).toBe(true);

        const rebuilt = new Database(statePath, { readonly: true });
        try {
          const labels = rebuilt.prepare('SELECT * FROM policy_labels').all() as Record<string, unknown>[];
          expect(labels).toHaveLength(1);
          expect(labels[0]).toMatchObject({
            label_id: label.labelId,
            rule_lineage_id: 'lineage-rebuild',
            target_kind: 'decision',
            target_id: decision.decisionId,
            label: 'correct_block',
            note: 'exactly right',
            actor_kind: 'owner',
            owner_id: 'owner-rebuild',
          });
          const cases = rebuilt.prepare('SELECT * FROM policy_label_cases').all() as Record<string, unknown>[];
          expect(cases).toHaveLength(1);
          expect(cases[0]).toMatchObject({
            case_id: labelCase.caseId,
            rule_lineage_id: 'lineage-rebuild',
            label_id: label.labelId,
            expect: 'trigger',
          });
          expect(JSON.parse(cases[0]?.facts_json as string)).toEqual({ 'session.writeTargets': 4 });
          const decisions = rebuilt.prepare('SELECT * FROM policy_decisions').all() as Record<string, unknown>[];
          expect(decisions).toHaveLength(1);
          expect(decisions[0]).toMatchObject({ decision_id: decision.decisionId, conclusion: 'block' });
          const factRequests = rebuilt.prepare('SELECT * FROM fact_requests').all() as Record<string, unknown>[];
          expect(factRequests).toHaveLength(1);
          expect(factRequests[0]).toMatchObject({
            request_id: factRequest.requestId,
            fingerprint: factRequest.fingerprint,
            observe: 'Whether the command exited successfully',
            why: 'The trigger depends on command failure',
            possible_source: 'execute tool result exit code',
            request_count: 1,
            status: 'open',
          });
          expect(JSON.parse(factRequests[0]?.principle_ids_json as string)).toEqual(['principle-rebuild']);
        } finally {
          rebuilt.close();
        }
        // immutability triggers survive the rebuild and still protect the imported rows
        // (checked on a writable connection so the trigger — not the readonly mode — is what throws)
        const writable = new Database(statePath);
        try {
          expect(() => writable.prepare('DELETE FROM policy_labels').run()).toThrow(/immutable/);
          expect(() => writable.prepare('DELETE FROM policy_label_cases').run()).toThrow(/immutable/);
        } finally {
          writable.close();
        }
      } finally {
        fs.rmSync(project, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
