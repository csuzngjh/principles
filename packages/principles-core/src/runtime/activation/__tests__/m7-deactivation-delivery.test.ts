/**
 * M7 offline acceptance (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §6.3):
 * 停用后在新的无残留会话验证旧 activation 不再投递或执行；恢复后只命中
 * 当前有效版本；停用只影响自己的通道，不波及其他投递面。
 *
 * Driven through the REAL dispatcher (Owner-approved activation path), the
 * REAL state store and the REAL production delivery filter
 * (`filterPromptActivations` — exactly what a new session's injection read
 * applies). The full natural-session proof (G3) stays with the Owner's
 * real-host acceptance; this pins the deterministic core.
 */
import { describe, it, expect } from 'vitest';
import {
  ActivationDispatcher,
  MemoryActivationStateStore,
  MemoryArtifactReadModel,
  MemoryApprovalQueueStore,
  PromptWriter,
  DeferArchiveWriter,
  filterPromptActivations,
  type PIArtifactSnapshot,
  type DispatchInput,
} from '../index.js';
import { ApprovalCompletionService } from '../../index.js';
import { createTestWorkspace, createProductionDispatcher, makeArtifactReadModel, seedArtifactToDb } from './helpers.js';

const PID_A = 'a0000000-0000-4000-8000-000000000001';
const PID_B = 'b0000000-0000-4000-8000-000000000002';

function makePrincipleArtifact(overrides: Partial<PIArtifactSnapshot> = {}): PIArtifactSnapshot {
  return {
    artifactId: 'art-001',
    artifactKind: 'principle',
    sourceTaskId: 'task-001',
    sourcePrincipleId: PID_A,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ principleId: PID_A, text: 'Test principle' }),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDispatchInput(overrides: Partial<DispatchInput> = {}): DispatchInput {
  return {
    artifactId: 'art-001',
    channel: 'prompt',
    rolloutDecision: 'auto_activate',
    actor: { kind: 'system', source: 'rollout_reviewer' },
    now: '2026-05-17T00:00:00.000Z',
    confirm: false,
    ...overrides,
  };
}

describe('M7 offline — deactivation stops delivery, isolates channels, restore hits only the current version', () => {
  function makeWorld() {
    const stateStore = new MemoryActivationStateStore();
    const artifactStore = new MemoryArtifactReadModel();
    const approvalStore = new MemoryApprovalQueueStore();
    const dispatcher = new ActivationDispatcher(artifactStore, stateStore, {
      writers: [new PromptWriter(), new DeferArchiveWriter()],
      approvalQueueStore: approvalStore,
    });
    return { stateStore, artifactStore, approvalStore, dispatcher };
  }

  /** The Owner-approved activation path: queue → approve → activated. */
  async function activate(world: ReturnType<typeof makeWorld>, artifactId: string): Promise<string> {
    const queued = await world.dispatcher.dispatch(makeDispatchInput({ artifactId, channel: 'prompt', confirm: true }));
    expect(queued.decision).toBe('queued_for_approval');
    if (queued.decision !== 'queued_for_approval') throw new Error('not queued');
    const approved = await world.approvalStore.approve(queued.approvalId, 'owner-test');
    expect(approved.ok).toBe(true);
    const result = await world.dispatcher.dispatch(makeDispatchInput({ artifactId, channel: 'prompt', confirm: true, rolloutDecision: 'approved', approvalId: queued.approvalId }));
    expect(result.decision).toBe('activated');
    if (result.decision !== 'activated') throw new Error('not activated');
    return result.activationId;
  }

  it('停用后：a brand-new session injection read carries NO trace of the old activation', async () => {
    const world = makeWorld();
    world.artifactStore.addArtifact(makePrincipleArtifact());
    const activationId = await activate(world, 'art-001');

    // Deactivate (the Owner's stop decision)…
    expect(await world.stateStore.deactivateActivation(activationId, '2026-05-18T00:00:00.000Z')).toBe(true);

    // …then a NEW session reads the live list and applies the production
    // filter: nothing is delivered, nothing executes.
    const live = await world.stateStore.listPromptActivations(false);
    expect(live).toHaveLength(0);
    expect(filterPromptActivations(live)).toHaveLength(0);

    // The historical record survives for audit (includeDeactivated) — the
    // deactivation stopped DELIVERY, it did not erase evidence.
    const history = await world.stateStore.listPromptActivations(true);
    expect(history).toHaveLength(1);
    expect(history[0]?.deactivatedAt).toBe('2026-05-18T00:00:00.000Z');
  });

  it('隔离：deactivating one principle leaves the other principle delivering', async () => {
    const world = makeWorld();
    world.artifactStore.addArtifact(makePrincipleArtifact());
    const firstId = await activate(world, 'art-001');

    // A second, independent principle on the same channel.
    world.artifactStore.addArtifact(makePrincipleArtifact({
      artifactId: 'art-002',
      sourcePrincipleId: PID_B,
      contentJson: JSON.stringify({ principleId: PID_B, text: 'Independent principle' }),
    }));
    const secondId = await activate(world, 'art-002');
    expect(secondId).not.toBe(firstId);

    // Stop ONLY the first: the second keeps delivering to every new session.
    expect(await world.stateStore.deactivateActivation(firstId, '2026-05-18T00:00:00.000Z')).toBe(true);
    const live = filterPromptActivations(await world.stateStore.listPromptActivations(false));
    expect(live.map((row) => row.activationId)).toEqual([secondId]);
    // The host-threshold dimension of cross-host isolation (another host's
    // samples can never satisfy a target host) is pinned by
    // host-promotion-attribution.test.ts — not duplicated here.
  });

  it('恢复后：a new approved version is the ONLY live delivery — the stopped one stays history', async () => {
    const world = makeWorld();
    world.artifactStore.addArtifact(makePrincipleArtifact());
    const firstId = await activate(world, 'art-001');
    expect(await world.stateStore.deactivateActivation(firstId, '2026-05-18T00:00:00.000Z')).toBe(true);

    // The replacement version (new artifact, new principle) is approved.
    world.artifactStore.addArtifact(makePrincipleArtifact({
      artifactId: 'art-002',
      sourcePrincipleId: PID_B,
      contentJson: JSON.stringify({ principleId: PID_B, text: 'Replacement principle' }),
    }));
    const secondId = await activate(world, 'art-002');
    expect(secondId).not.toBe(firstId);

    // A new session delivers exactly ONE activation — the current valid
    // version. The deactivated one appears only in history.
    const live = filterPromptActivations(await world.stateStore.listPromptActivations(false));
    expect(live.map((row) => row.activationId)).toEqual([secondId]);
    const history = await world.stateStore.listPromptActivations(true);
    expect(history.filter((row) => row.deactivatedAt === null).map((row) => row.activationId)).toEqual([secondId]);
    expect(history.filter((row) => row.deactivatedAt !== null).map((row) => row.activationId)).toEqual([firstId]);
  });
  it('恢复同一原则的新版本：only the new approved artifact is delivered from SQLite', async () => {
    const ws = createTestWorkspace();
    try {
      const first = makePrincipleArtifact();
      const replacement = makePrincipleArtifact({
        artifactId: 'art-002',
        sourceTaskId: 'task-002',
        sourcePrincipleId: PID_A,
        lineageArtifactIds: [first.artifactId],
        contentJson: JSON.stringify({ principleId: PID_A, text: 'Replacement principle' }),
      });
      seedArtifactToDb(ws, first);
      seedArtifactToDb(ws, replacement);
      const dispatcher = createProductionDispatcher(makeArtifactReadModel([first, replacement]), ws.stateStore, ws.approvalStore);
      const completion = new ApprovalCompletionService(ws.approvalStore, dispatcher, ws.stateStore);
      const approveVersion = async (artifactId: string, now: string) => {
        const pending = await ws.approvalStore.enqueue({
          artifactId, channel: 'prompt', riskLevel: 'low', summary: 'version', triggerReason: 'pain-signal-detected',
        }, now);
        expect((await ws.approvalStore.approve(pending.approvalId, 'owner-test')).ok).toBe(true);
        const result = await completion.completeApproval({
          approvalId: pending.approvalId, actor: { kind: 'human', userId: 'owner-test' }, now,
        });
        expect(result.ok).toBe(true);
        if (!result.ok || result.decision.decision !== 'activated') throw new Error('activation did not complete');
        return result.decision.activationId;
      };

      const oldId = await approveVersion(first.artifactId, '2026-05-17T00:00:00.000Z');
      expect(filterPromptActivations(await ws.stateStore.listPromptActivations(false)).map(row => row.artifactId)).toEqual([first.artifactId]);
      expect(await ws.stateStore.deactivateActivation(oldId, '2026-05-18T00:00:00.000Z')).toBe(true);
      expect(filterPromptActivations(await ws.stateStore.listPromptActivations(false))).toHaveLength(0);
      const newId = await approveVersion(replacement.artifactId, '2026-05-19T00:00:00.000Z');
      expect(newId).not.toBe(oldId);
      expect(filterPromptActivations(await ws.stateStore.listPromptActivations(false)).map(row => row.artifactId)).toEqual([replacement.artifactId]);
      expect((await ws.stateStore.listPromptActivations(true)).map(row => [row.artifactId, row.deactivatedAt])).toEqual([
        [first.artifactId, '2026-05-18T00:00:00.000Z'],
        [replacement.artifactId, null],
      ]);
    } finally {
      ws.cleanup();
    }
  });
});
