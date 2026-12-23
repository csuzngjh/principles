/**
 * PRI-788 G2 — batchConfirmPendingSignals 编排测试。
 *
 * host 路由与 store 语义各有自己的套件；这里只验证编排契约：
 * 分类器不可用整批跳过（不计失败）、失败 attempts++ 达上限转 abandoned、
 * 单条异常不中断整批。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WorkspaceContext } from '../../src/core/workspace-context.js';
import { readSignalHealth } from '../../src/core/signal-health.js';

const mockClassifier = vi.fn();
const mockConfirmPendingSignal = vi.fn();

// classifier 实例可按测试替换（null = 通道不可用）；vi.hoisted 规避提升时序。
const classifierSlot = vi.hoisted(() => ({
  instance: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('../../src/hooks/prompt.js', () => ({
  getSignalCollectorHost: vi.fn(() => ({ confirmPendingSignal: mockConfirmPendingSignal })),
}));

vi.mock('../../src/core/signal-collector-host.js', () => ({
  createSignalLlmClassifierFromConfig: vi.fn(() => classifierSlot.instance),
}));

vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));

import { batchConfirmPendingSignals } from '../../src/service/correction-observer-service.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import { createSignalLlmClassifierFromConfig } from '../../src/core/signal-collector-host.js';

beforeEach(() => {
  classifierSlot.instance = mockClassifier;
});

function makePendingRow(overrides?: Partial<{ id: string; attempts: number }>) {
  return {
    id: overrides?.id ?? 'sq_abc123',
    sessionId: 's1',
    userTurnRowid: 42,
    occurrenceId: 'occ-42',
    excerpt: '这个不对',
    terms: ['不对'],
    suggestedType: 'correction',
    status: 'pending' as const,
    attempts: overrides?.attempts ?? 0,
    createdAt: '2026-09-14T00:00:00Z',
    resolvedAt: null,
    resolution: null,
    // §6.3 snapshot columns default to UNKNOWN for legacy rows.
    referencesAssistantTurnId: null,
    priorAssistantTurnCount: null,
    assistantTurnCountKnown: false,
    recentAssistantTurns: [] as { summary: string; referenced: boolean }[],
    snapshotCapturedAt: null,
    contextVersion: null,
  };
}

function makeWctx(pendingRows: ReturnType<typeof makePendingRow>[]) {
  const trajectory = {
    listPendingSignalConfirmations: vi.fn(() => pendingRows),
    bumpSignalConfirmationAttempt: vi.fn(() => 1),
    markSignalConfirmationResult: vi.fn(() => true),
  };
  const wctx = {
    workspaceDir: '/tmp/test-ws',
    trajectory,
  } as unknown as WorkspaceContext;
  return { wctx, trajectory };
}

afterEach(() => vi.clearAllMocks());

describe('batchConfirmPendingSignals (PRI-788 G2)', () => {
  // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.3
  it('passes the enqueue-time snapshot to confirmation (no live re-read)', async () => {
    const row = {
      ...makePendingRow(),
      referencesAssistantTurnId: 9,
      priorAssistantTurnCount: 4,
      assistantTurnCountKnown: true,
      recentAssistantTurns: [{ summary: 'agent edited files', referenced: true }],
      snapshotCapturedAt: '2026-09-14T00:00:00Z',
      contextVersion: 'stage2-snapshot-v1',
    };
    const { wctx } = makeWctx([row]);
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'rejected', detail: 'none' });

    await batchConfirmPendingSignals(wctx, console);

    expect(mockConfirmPendingSignal).toHaveBeenCalledTimes(1);
    expect(mockConfirmPendingSignal.mock.calls[0][0].contextSnapshot).toEqual({
      priorAssistantTurnCount: 4,
      recentAssistantTurns: [{ summary: 'agent edited files', referenced: true }],
      referencedAssistantTurnId: 9,
    });
  });

  it('backfills an unknown enqueue snapshot from bounded pre-turn rows before classifying', async () => {
    const { wctx, trajectory } = makeWctx([makePendingRow()]);
    const getBefore = vi.fn(() => ({
      priorTurnCount: 1,
      recentTurns: [{ id: 7, sanitizedText: 'agent edited files before correction' }],
      anchorTurn: null,
    }));
    const updateContext = vi.fn(() => true);
    Object.assign(trajectory, {
      getAssistantTurnContextBeforeUserTurn: getBefore,
      updateSignalConfirmationContext: updateContext,
    });
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'rejected', detail: 'none' });

    await batchConfirmPendingSignals(wctx, console);

    expect(getBefore).toHaveBeenCalledWith('s1', 42, { recentLimit: 4 });
    expect(updateContext).toHaveBeenCalledWith('sq_abc123', expect.objectContaining({
      priorAssistantTurnCount: 1,
      recentAssistantTurns: [{ summary: 'agent edited files before correction', referenced: false }],
    }));
    expect(mockConfirmPendingSignal.mock.calls[0][0].contextSnapshot).toMatchObject({
      priorAssistantTurnCount: 1,
      recentAssistantTurns: [{ summary: 'agent edited files before correction', referenced: false }],
    });
  });

  // F5: when the backfill reconstructs the snapshot around an explicit anchor
  // (queue row carries referencesAssistantTurnId), the referenced entry gets
  // the anchor kind re-derived from the SAME message the detection-time
  // resolver used — back-reference words → explicit, otherwise inferred.
  it('backfill marks the anchored entry explicit when the excerpt has a back-reference word', async () => {
    const row = {
      ...makePendingRow(),
      excerpt: '刚才那步不对',
      referencesAssistantTurnId: 9,
    };
    const { wctx, trajectory } = makeWctx([row]);
    const getBefore = vi.fn(() => ({
      priorTurnCount: 2,
      recentTurns: [
        { id: 5, sanitizedText: 'older answer' },
        { id: 9, sanitizedText: 'the executed turn' },
      ],
      anchorTurn: null,
    }));
    const updateContext = vi.fn(() => true);
    Object.assign(trajectory, {
      getAssistantTurnContextBeforeUserTurn: getBefore,
      updateSignalConfirmationContext: updateContext,
    });
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'rejected', detail: 'none' });

    await batchConfirmPendingSignals(wctx, console);

    expect(updateContext).toHaveBeenCalledWith('sq_abc123', expect.objectContaining({
      recentAssistantTurns: [
        { summary: 'older answer', referenced: false },
        { summary: 'the executed turn', referenced: true, anchorReason: 'back_reference_tool_evidence' },
      ],
    }));
  });

  it('backfill without back-reference words marks the anchored entry inferred', async () => {
    const row = {
      ...makePendingRow(),
      excerpt: '这个不对',
      referencesAssistantTurnId: 9,
    };
    const { wctx, trajectory } = makeWctx([row]);
    const getBefore = vi.fn(() => ({
      priorTurnCount: 1,
      recentTurns: [],
      anchorTurn: { id: 9, sanitizedText: 'the latest turn' },
    }));
    const updateContext = vi.fn(() => true);
    Object.assign(trajectory, {
      getAssistantTurnContextBeforeUserTurn: getBefore,
      updateSignalConfirmationContext: updateContext,
    });
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'rejected', detail: 'none' });

    await batchConfirmPendingSignals(wctx, console);

    expect(updateContext).toHaveBeenCalledWith('sq_abc123', expect.objectContaining({
      recentAssistantTurns: [{ summary: 'the latest turn', referenced: true, anchorReason: 'latest_turn' }],
    }));
  });

  it('legacy rows are passed as UNKNOWN, never as zero prior turns', async () => {
    const { wctx } = makeWctx([makePendingRow()]);
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'rejected', detail: 'none' });

    await batchConfirmPendingSignals(wctx, console);

    expect(mockConfirmPendingSignal.mock.calls[0][0].contextSnapshot).toEqual({
      priorAssistantTurnCount: null,
      recentAssistantTurns: [],
    });
  });

  it('empty queue → 0 resolved, classifier never resolved', async () => {
    const { wctx, trajectory } = makeWctx([]);
    const resolved = await batchConfirmPendingSignals(wctx, console);
    expect(resolved).toBe(0);
    expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
    expect(mockClassifier).not.toHaveBeenCalled();
  });

  it('classifier unavailable → whole batch skipped, attempts NOT bumped (通道死≠候选失败)', async () => {
    classifierSlot.instance = null;
    const { wctx, trajectory } = makeWctx([makePendingRow()]);
    const resolved = await batchConfirmPendingSignals(wctx, console);
    expect(resolved).toBe(0);
    expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
    expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
    expect(mockConfirmPendingSignal).not.toHaveBeenCalled();
  });

  it('AUDIT-P2-02: classifier 不可用且队列非空 → stage2BatchSkipped 计数（跳过可见，不再只是 debug 日志）', async () => {
    classifierSlot.instance = null;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-p2-04-skip-count-'));
    const stateDir = path.join(tmp, '.state');
    const pending = makePendingRow();
    const trajectory = {
      listPendingSignalConfirmations: vi.fn(() => [pending]),
      bumpSignalConfirmationAttempt: vi.fn(() => 1),
      markSignalConfirmationResult: vi.fn(() => true),
    };
    const wctx = { workspaceDir: tmp, stateDir, trajectory } as unknown as WorkspaceContext;

    try {
      const resolved = await batchConfirmPendingSignals(wctx, console);
      expect(resolved).toBe(0);
      const health = readSignalHealth(stateDir);
      expect(health).not.toBeNull();
      expect(health?.stage2BatchSkipped).toBe(1);
      // 记录原样保留：不算失败、不终结。
      expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
      expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('AUDIT-P2-02: 空队列即使 classifier 不可用也不计数（没有工作被跳过）', async () => {
    classifierSlot.instance = null;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-p2-04-skip-empty-'));
    const stateDir = path.join(tmp, '.state');
    const trajectory = {
      listPendingSignalConfirmations: vi.fn(() => []),
      bumpSignalConfirmationAttempt: vi.fn(() => 1),
      markSignalConfirmationResult: vi.fn(() => true),
    };
    const wctx = { workspaceDir: tmp, stateDir, trajectory } as unknown as WorkspaceContext;

    try {
      const resolved = await batchConfirmPendingSignals(wctx, console);
      expect(resolved).toBe(0);
      // 队列为空时在解析 classifier 之前就返回——零模型调用、零跳过计数。
      expect(readSignalHealth(stateDir)).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('AUDIT-P2-04: classifier 恢复后积压记录被消费（confirmed 终态 + 计数）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-p2-04-recover-'));
    const stateDir = path.join(tmp, '.state');
    const pending = makePendingRow({ id: 'sq_recover' });
    const trajectory = {
      listPendingSignalConfirmations: vi.fn(() => [pending]),
      bumpSignalConfirmationAttempt: vi.fn(() => 1),
      markSignalConfirmationResult: vi.fn(() => true),
    };
    const wctx = { workspaceDir: tmp, stateDir, trajectory } as unknown as WorkspaceContext;
    mockConfirmPendingSignal.mockResolvedValueOnce({ disposition: 'confirmed', detail: '确认纠正' });

    try {
      const resolved = await batchConfirmPendingSignals(wctx, console);
      expect(resolved).toBe(1);
      expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_recover', 'confirmed', '确认纠正');
      const health = readSignalHealth(stateDir);
      expect(health?.stage2Confirmed).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('host dispositions forwarded: confirmed/rejected are persisted as terminal states', async () => {
    mockConfirmPendingSignal
      .mockResolvedValueOnce({ disposition: 'confirmed', detail: '确认纠正' })
      .mockResolvedValueOnce({ disposition: 'rejected', detail: 'classified none' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_a' }), makePendingRow({ id: 'sq_b' })]);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(2);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_a', 'confirmed', '确认纠正');
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_b', 'rejected', 'classified none');
  });

  it('pauses the batch through six outages and resolves both candidates on recovery', async () => {
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_a', attempts: 4 }), makePendingRow({ id: 'sq_b' })]);
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'failed', unavailable: 'rate_limit', detail: 'classifier unavailable' });
    for (let i = 0; i < 6; i++) expect(await batchConfirmPendingSignals(wctx, console)).toBe(0);
    expect(mockConfirmPendingSignal).toHaveBeenCalledTimes(6);
    expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
    expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
    expect(SystemLogger.log).toHaveBeenCalledWith(wctx.workspaceDir, 'SIGNAL_CONFIRMATION_BATCH_UNAVAILABLE', 'rate_limit');
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'confirmed', detail: 'ok' });
    expect(await batchConfirmPendingSignals(wctx, console)).toBe(2);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledTimes(2);
  });

  it('failed confirmation bumps attempts; reaching the cap transitions to abandoned', async () => {
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'failed', detail: 'classifier threw' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_cap', attempts: 4 })]);
    (trajectory.bumpSignalConfirmationAttempt as ReturnType<typeof vi.fn>).mockReturnValue(5); // 4+1=5 → 上限

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(1);
    expect(trajectory.bumpSignalConfirmationAttempt).toHaveBeenCalledWith('sq_cap');
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith(
      'sq_cap', 'abandoned', expect.stringContaining('attempts exhausted (5)'),
    );
  });

  it('failed confirmation below the cap stays pending (仍可下周期重试)', async () => {
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'failed', detail: 'timeout' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_retry', attempts: 0 })]);
    (trajectory.bumpSignalConfirmationAttempt as ReturnType<typeof vi.fn>).mockReturnValue(1);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(0);
    expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
  });

  it('W2-1 Bug 2: auth-denied confirmation does NOT bump attempts, abandon, or process remaining items', async () => {
    mockConfirmPendingSignal.mockResolvedValue({
      disposition: 'failed',
      detail: 'capture_not_authorized:consent:consent_revoked',
      authDenied: true,
    });
    const { wctx, trajectory } = makeWctx([
      makePendingRow({ id: 'sq_auth_1', attempts: 4 }),
      makePendingRow({ id: 'sq_auth_2', attempts: 0 }),
    ]);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(0);
    expect(mockConfirmPendingSignal).toHaveBeenCalledTimes(1);
    expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
    expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
  });

  it('single item throwing does not abort the batch (rc-9, 其余条目继续)', async () => {
    mockConfirmPendingSignal
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({ disposition: 'confirmed', detail: 'ok' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_x' }), makePendingRow({ id: 'sq_y' })]);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_y', 'confirmed', 'ok');
  });

  // F2: an unrecoverable excerpt is neither an outage nor an authorization
  // problem, so the REST of the batch keeps processing — but it is charged
  // like every other failed attempt: a row that never advances would sit at
  // the head of the `attempts ASC` queue for its whole TTL and starve newer
  // candidates (the invariant the throwing test below also pins).
  it('unrecoverable empty feedback is charged one attempt and the remaining items still process', async () => {
    mockConfirmPendingSignal
      .mockResolvedValueOnce({ disposition: 'failed', detail: 'feedback_text_unrecoverable', emptyFeedback: true })
      .mockResolvedValueOnce({ disposition: 'confirmed', detail: 'ok' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_empty', attempts: 3 }), makePendingRow({ id: 'sq_next' })]);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(1);
    expect(mockConfirmPendingSignal).toHaveBeenCalledTimes(2);
    expect(trajectory.bumpSignalConfirmationAttempt).toHaveBeenCalledTimes(1);
    expect(trajectory.bumpSignalConfirmationAttempt).toHaveBeenCalledWith('sq_empty');
    // While attempts remain the unrecoverable row gets no terminal write; only
    // the NEXT item settles.
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledTimes(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_next', 'confirmed', 'ok');
    expect(SystemLogger.log).toHaveBeenCalledWith(
      wctx.workspaceDir,
      'SIGNAL_CONFIRMATION_FEEDBACK_UNRECOVERABLE',
      expect.stringContaining('sq_empty'),
    );
  });

  it('an unrecoverable excerpt is abandoned WITH its reason once attempts are exhausted (it never blocks the queue forever)', async () => {
    mockConfirmPendingSignal
      .mockResolvedValueOnce({ disposition: 'failed', detail: 'feedback_text_unrecoverable', emptyFeedback: true });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_empty', attempts: 4 })]);
    (trajectory.bumpSignalConfirmationAttempt as ReturnType<typeof vi.fn>).mockReturnValue(5); // 4+1=5 → 上限

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledTimes(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith(
      'sq_empty', 'abandoned', expect.stringContaining('feedback_text_unrecoverable'),
    );
  });

  it('单条抛异常也累加 attempts，达上限转 abandoned（确定性异常不再永久 pending）', async () => {
    mockConfirmPendingSignal.mockRejectedValue(new Error('deterministic failure'));
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_throw', attempts: 4 })]);
    (trajectory.bumpSignalConfirmationAttempt as ReturnType<typeof vi.fn>).mockReturnValue(5); // 4+1=5 → 上限

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(1);
    expect(trajectory.bumpSignalConfirmationAttempt).toHaveBeenCalledWith('sq_throw');
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith(
      'sq_throw', 'abandoned', expect.stringContaining('attempts exhausted (5)'),
    );
  });

  it('单条抛异常但未达上限 → 仍是 pending，不计 resolved（可下周期重试）', async () => {
    mockConfirmPendingSignal.mockRejectedValue(new Error('transient'));
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_throw2', attempts: 0 })]);
    (trajectory.bumpSignalConfirmationAttempt as ReturnType<typeof vi.fn>).mockReturnValue(1);

    const resolved = await batchConfirmPendingSignals(wctx, console);

    expect(resolved).toBe(0);
    expect(trajectory.bumpSignalConfirmationAttempt).toHaveBeenCalledWith('sq_throw2');
    expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
  });

  it('isStale 变真后立即停手，不再处理后续条目（stop→start 竞态的单消费者边界）', async () => {
    mockConfirmPendingSignal.mockResolvedValue({ disposition: 'confirmed', detail: 'ok' });
    const { wctx, trajectory } = makeWctx([makePendingRow({ id: 'sq_1' }), makePendingRow({ id: 'sq_2' })]);
    let probes = 0;
    const isStale = () => ++probes > 1; // 处理完第 1 条后判定为失效

    const resolved = await batchConfirmPendingSignals(wctx, console, isStale);

    expect(resolved).toBe(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledTimes(1);
    expect(trajectory.markSignalConfirmationResult).toHaveBeenCalledWith('sq_1', 'confirmed', 'ok');
  });

  it('TTL: 过期行在列出前终结并计入 resolved，不触达分类器与模型（列表已空）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ttl-batch-empty-'));
    const trajectory = {
      expireStaleSignalConfirmations: vi.fn(() => 2),
      listPendingSignalConfirmations: vi.fn(() => []),
      bumpSignalConfirmationAttempt: vi.fn(() => 1),
      markSignalConfirmationResult: vi.fn(() => true),
    };
    const wctx = { workspaceDir: tmp, stateDir: path.join(tmp, '.state'), trajectory } as unknown as WorkspaceContext;

    try {
      const resolved = await batchConfirmPendingSignals(wctx, console);
      expect(resolved).toBe(2);
      expect(trajectory.expireStaleSignalConfirmations).toHaveBeenCalledTimes(1);
      expect(trajectory.listPendingSignalConfirmations).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createSignalLlmClassifierFromConfig)).not.toHaveBeenCalled();
      expect(mockConfirmPendingSignal).not.toHaveBeenCalled();
      expect(SystemLogger.log).toHaveBeenCalledWith(
        tmp,
        'SIGNAL_CONFIRMATION_TTL_EXPIRED',
        '2 pending confirmation(s) abandoned after TTL',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('TTL: classifier 不可用时未过期候选仍 skipped，过期行照常放弃并计入 resolved', async () => {
    classifierSlot.instance = null;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ttl-batch-skip-'));
    const trajectory = {
      expireStaleSignalConfirmations: vi.fn(() => 1),
      listPendingSignalConfirmations: vi.fn(() => [makePendingRow({ id: 'sq_fresh' })]),
      bumpSignalConfirmationAttempt: vi.fn(() => 1),
      markSignalConfirmationResult: vi.fn(() => true),
    };
    const wctx = { workspaceDir: tmp, stateDir: path.join(tmp, '.state'), trajectory } as unknown as WorkspaceContext;

    try {
      const resolved = await batchConfirmPendingSignals(wctx, console);
      expect(resolved).toBe(1);
      expect(trajectory.bumpSignalConfirmationAttempt).not.toHaveBeenCalled();
      expect(trajectory.markSignalConfirmationResult).not.toHaveBeenCalled();
      expect(mockConfirmPendingSignal).not.toHaveBeenCalled();
      expect(readSignalHealth(path.join(tmp, '.state'))?.stage2BatchSkipped).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
