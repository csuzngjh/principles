import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateBehaviorExamplePack } from '@principles/core/runtime';
// The typed-error guard via the same registered LEAF subpath the assembler
// itself consumes (satellite purity — no runtime barrel value import here).
import {
  isOwnerEvidenceScopeError,
} from '@principles/core/runtime/internalization/evidence-readiness';
import { TrajectoryDatabase, TrajectoryRegistry } from '../../src/core/trajectory.js';
import { BehaviorExamplePackAssembler } from '../../src/core/behavior-example-pack-assembler.js';
import { buildProductionRuleContext } from '../../src/core/rule-context-assembler.js';

describe('BehaviorExamplePackAssembler — Owner-labelled examples', () => {
  let workspaceDir: string | undefined;

  afterEach(() => {
    if (!workspaceDir) return;
    TrajectoryRegistry.dispose(workspaceDir);
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = undefined;
  });

  function setup(): { db: TrajectoryDatabase; assembler: BehaviorExamplePackAssembler; projectDir: string } {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-owner-examples-'));
    const projectDir = path.join(workspaceDir, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const db = TrajectoryRegistry.get(workspaceDir);
    return {
      db,
      projectDir,
      assembler: new BehaviorExamplePackAssembler({ workspaceDir, stateDir: path.join(workspaceDir, '.state') }),
    };
  }

  function seedPain(db: TrajectoryDatabase, sessionId: string, painId = 'pain-owner-1'): void {
    db.recordPainEvent({ sessionId, source: 'owner', score: 0.9, canonicalPainId: painId });
  }

  it('uses Owner labels instead of treating tool outcome as desired behaviour', () => {
    const { db, assembler, projectDir } = setup();
    const sessionId = 'session-owner-labels';
    const negativeId = db.recordToolCall({
      sessionId,
      toolName: 'write_file',
      outcome: 'success',
      paramsJson: { path: path.join(projectDir, 'unread.txt') },
    });
    const positiveId = db.recordToolCall({
      sessionId,
      toolName: 'write_file',
      outcome: 'failure',
      paramsJson: { path: path.join(projectDir, 'read-first.txt') },
    });
    seedPain(db, sessionId);

    const pack = assembler.assemble({
      sourcePainId: 'pain-owner-1',
      ownerDesiredOutcome: 'Block a write only when the target was not read first.',
      sourceNegativeToolCallId: negativeId,
      positiveToolCallIds: [positiveId],
      projectDir,
    });

    expect(validateBehaviorExamplePack(pack).valid).toBe(true);
    expect(pack.sourceNegativeCase.caseId).toBe(`case-negative-${negativeId}`);
    expect(pack.sourceNegativeCase.expectedDecision).toBe('block');
    expect(pack.positiveCounterexamples[0]?.caseId).toBe(`case-positive-${positiveId}`);
    expect(pack.positiveCounterexamples[0]?.expectedDecision).toBe('allow');
  });

  it('attaches only history that occurred before each selected call', () => {
    const { db, assembler, projectDir } = setup();
    const sessionId = 'session-prior-history';
    const target = path.join(projectDir, 'target.txt');
    const readId = db.recordToolCall({ sessionId, toolName: 'read_file', outcome: 'success', paramsJson: { path: target } });
    const positiveId = db.recordToolCall({ sessionId, toolName: 'write_file', outcome: 'success', paramsJson: { path: target } });
    const negativeId = db.recordToolCall({ sessionId, toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'other.txt') } });
    seedPain(db, sessionId);

    const pack = assembler.assemble({
      sourcePainId: 'pain-owner-1',
      ownerDesiredOutcome: 'Require a prior read.',
      sourceNegativeToolCallId: negativeId,
      positiveToolCallIds: [positiveId],
      projectDir,
    });

    const positiveContext = pack.positiveCounterexamples[0]?.ruleContext;
    expect(positiveContext?.history.calls.map((call) => call.sequenceId)).toEqual([readId]);
    expect(positiveContext?.facts.priorReadOfTarget).toBe('yes');
    expect(pack.sourceNegativeCase.ruleContext?.history.calls.map((call) => call.sequenceId)).toEqual([readId, positiveId]);
  });

  it('matches the production provider degradation when the visible history contains exec', () => {
    const { db, assembler, projectDir } = setup();
    const sessionId = 'session-exec-incomplete-history';
    const target = path.join(projectDir, 'src', 'a.ts');
    db.recordToolCall({ sessionId, toolName: 'exec', outcome: 'success', paramsJson: { command: 'npm run build' } });
    const negativeId = db.recordToolCall({ sessionId, toolName: 'write_file', outcome: 'success', paramsJson: { path: target } });
    const positiveId = db.recordToolCall({ sessionId, toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'src', 'b.ts') } });
    seedPain(db, sessionId);

    const pack = assembler.assemble({
      sourcePainId: 'pain-owner-1',
      ownerDesiredOutcome: 'Require a prior read.',
      sourceNegativeToolCallId: negativeId,
      positiveToolCallIds: [positiveId],
      projectDir,
    });

    const sampleFacts = pack.sourceNegativeCase.ruleContext?.facts;
    expect(sampleFacts).toEqual({
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    });
    const source = {
      getRuleHostContextRows: () => db.getRuleHostContextRowsBefore(sessionId, negativeId, 100),
    };
    const productionContext = buildProductionRuleContext(sessionId, 'src/a.ts', source, projectDir, undefined, 'structured_path');
    // Parity is over the history-derived behavior facts. `sessionWriteTargets`
    // (SPEC-PD-RULE-POLICY-001 task 3.8) comes from a separate whole-session read
    // that the Owner-labelled example pack does not replay yet; production always
    // reports it, here as an explicit unsupported reason because this stub source
    // has no write-row reader. Replay support is a follow-up candidate.
    const { sessionWriteTargets, ...productionBehaviorFacts } = productionContext.facts;
    expect(productionBehaviorFacts).toEqual(sampleFacts);
    expect(sessionWriteTargets).toEqual({ status: 'unavailable', reason: 'session_write_rows_unsupported' });
  });

  it('fails loud when a selected call belongs to another session', () => {
    const { db, assembler, projectDir } = setup();
    const negativeId = db.recordToolCall({ sessionId: 'pain-session', toolName: 'write_file', outcome: 'success', paramsJson: { path: 'a' } });
    const positiveId = db.recordToolCall({ sessionId: 'other-session', toolName: 'write_file', outcome: 'success', paramsJson: { path: 'b' } });
    seedPain(db, 'pain-session');

    expect(() => assembler.assemble({
      sourcePainId: 'pain-owner-1', ownerDesiredOutcome: 'Owner outcome', sourceNegativeToolCallId: negativeId,
      positiveToolCallIds: [positiveId], projectDir,
    })).toThrow(/same session|session mismatch/i);
  });

  it('fails loud for missing selected calls and for more than three positives', () => {
    const { db, assembler, projectDir } = setup();
    seedPain(db, 'session-missing');
    expect(() => assembler.assemble({
      sourcePainId: 'pain-owner-1', ownerDesiredOutcome: 'Owner outcome', sourceNegativeToolCallId: 999,
      positiveToolCallIds: [1000], projectDir,
    })).toThrow(/tool call.*not found/i);
    expect(() => assembler.assemble({
      sourcePainId: 'pain-owner-1', ownerDesiredOutcome: 'Owner outcome', sourceNegativeToolCallId: 1,
      positiveToolCallIds: [2, 3, 4, 5], projectDir,
    })).toThrow(/at most 3/i);
  });

  it('fails loud when sourcePainId refers to a non-existent pain', () => {
    const { db, assembler, projectDir } = setup();
    // Seed a real pain with a different canonical ID.
    seedPain(db, 'session-real', 'pain-real-1');
    const negativeId = db.recordToolCall({ sessionId: 'session-real', toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'a.txt') } });
    const positiveId = db.recordToolCall({ sessionId: 'session-real', toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'b.txt') } });

    expect(() => assembler.assemble({
      sourcePainId: 'pain-nonexistent', ownerDesiredOutcome: 'Owner outcome',
      sourceNegativeToolCallId: negativeId, positiveToolCallIds: [positiveId], projectDir,
    })).toThrow(/pain event not found/i);
  });

  it('fails loud when positiveToolCallIds is empty', () => {
    const { db, assembler, projectDir } = setup();
    seedPain(db, 'session-empty-pos');
    const negativeId = db.recordToolCall({ sessionId: 'session-empty-pos', toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'a.txt') } });

    expect(() => assembler.assemble({
      sourcePainId: 'pain-owner-1', ownerDesiredOutcome: 'Owner outcome',
      sourceNegativeToolCallId: negativeId, positiveToolCallIds: [], projectDir,
    })).toThrow(/must contain 1/i);
  });

  it('fails loud when a tool call has invalid (non-object) paramsJson', () => {
    const { db, assembler, projectDir } = setup();
    seedPain(db, 'session-bad-params');
    // A non-object paramsJson (string scalar) survives safeJson() serialization
    // but must fail loud in the assembler's plain-object guard (rc-9, ERR-001).
    // Note: null/undefined are gracefully coerced to {} by safeJson(); only a
    // non-object, non-null value reaches the assembler as a non-object payload.
    const negativeId = db.recordToolCall({ sessionId: 'session-bad-params', toolName: 'write_file', outcome: 'success', paramsJson: 'just-a-string' });
    const positiveId = db.recordToolCall({ sessionId: 'session-bad-params', toolName: 'write_file', outcome: 'success', paramsJson: { path: path.join(projectDir, 'ok.txt') } });

    expect(() => assembler.assemble({
      sourcePainId: 'pain-owner-1', ownerDesiredOutcome: 'Owner outcome', sourceNegativeToolCallId: negativeId,
      positiveToolCallIds: [positiveId], projectDir,
    })).toThrow(/must parse to a non-array object/i);
  });

  // ── PRI-980 review P2-1 (SPEC-PD-IAER-001 §6.2 case 3): the trajectory
  // STORE throwing is an I/O/storage failure of the evidence source — it must
  // surface as the typed `evidence_source_error` kind (structural marker, no
  // message sniffing) so the readiness contract never misreports it as an
  // Owner evidence fault.

  it('surfaces a trajectory-store read failure as the typed evidence_source_error kind', () => {
    const { assembler, projectDir } = setup();
    const storeFailure = vi.spyOn(TrajectoryDatabase.prototype, 'getPainEventByCanonicalId')
      .mockImplementation(() => {
        throw new Error('database is locked');
      });
    try {
      let thrown: unknown;
      try {
        assembler.assemble({
          sourcePainId: 'pain-owner-1',
          ownerDesiredOutcome: 'Owner outcome',
          sourceNegativeToolCallId: 1,
          positiveToolCallIds: [2],
          projectDir,
        });
      } catch (error) {
        thrown = error;
      }
      expect(isOwnerEvidenceScopeError(thrown)).toBe(true);
      if (isOwnerEvidenceScopeError(thrown)) {
        expect(thrown.ownerEvidenceScopeKind).toBe('evidence_source_error');
        expect(thrown.message).toContain('trajectory store');
        expect(thrown.message).toContain('database is locked');
      }
    } finally {
      storeFailure.mockRestore();
    }
  });

  it('a data gap stays a scope failure, not evidence_source_error (no row != store failure)', () => {
    const { db, assembler, projectDir } = setup();
    seedPain(db, 'session-real', 'pain-real-1');
    let thrown: unknown;
    try {
      assembler.assemble({
        sourcePainId: 'pain-nonexistent',
        ownerDesiredOutcome: 'Owner outcome',
        sourceNegativeToolCallId: 1,
        positiveToolCallIds: [2],
        projectDir,
      });
    } catch (error) {
      thrown = error;
    }
    expect(isOwnerEvidenceScopeError(thrown)).toBe(true);
    if (isOwnerEvidenceScopeError(thrown)) {
      expect(thrown.ownerEvidenceScopeKind).toBe('pain_not_found');
    }
  });
});
