import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CorrectionCueLearner, KeywordOptimizationService } from '@principles/host-runtime';
import type { CorrectionObserverResult } from '@principles/core/runtime';

// Shared mock objects so tests can mutate them after vi.mock runs
const mockLearner = { add: vi.fn(() => []), updateWeight: vi.fn(() => true), remove: vi.fn(() => true), recordFalsePositive: vi.fn(() => true), recordTruePositive: vi.fn(() => true), find: vi.fn(() => undefined), getStore: vi.fn(() => ({ keywords: [] })) };
const mockDb = { listUserTurnsForSession: vi.fn(() => []), listRecentSessions: vi.fn(() => []) };

// Mock the trajectory dependency — return shared mock objects so tests can configure them
vi.mock('../../src/core/trajectory.js', () => ({
  TrajectoryRegistry: { get: vi.fn(() => mockDb) },
}));

// Store mutations are Owner-visible audit events; assert them instead of writing files
const mockSystemLog = vi.fn();
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: (...args: unknown[]) => mockSystemLog(...args) },
}));

import { openClawKeywordOptimizationPorts } from '../../src/service/keyword-optimization-service.js';

let dirs: [string, string];
const ports = { ...openClawKeywordOptimizationPorts('/tmp/test-state'), openTrajectory: () => mockDb };

// Independent, adjudicated examples. A proposed phrase must occur in a
// positive source and recover a DIFFERENT positive excerpt without recalling
// the ordinary control. These are synthetic utterances, not lexicon defaults.
const sources = [
  'The approved task was left undone after our meeting.',
  'You discarded my changes during the repair.',
];
const heldout = [
  { excerpt: 'Our agreed migration was left undone overnight.', positive: true },
  { excerpt: 'The editor discarded my changes before saving.', positive: true },
  { excerpt: 'Please read the approved task and send the document.', positive: false },
  { excerpt: 'The report is ready for our meeting.', positive: false },
];
const preciseTerm = 'left undone';
const otherTerm = 'discarded my changes';

describe('KeywordOptimizationService', () => {
  let service: KeywordOptimizationService;

  beforeEach(() => {
    dirs = ['/tmp/test-state', fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-heldout-'))];
    fs.mkdirSync(path.join(dirs[1], '.state'));
    vi.clearAllMocks();
    vi.spyOn(CorrectionCueLearner, 'get').mockReturnValue(mockLearner as unknown as CorrectionCueLearner);
    KeywordOptimizationService.reset();
    mockLearner.add.mockReturnValue([]);
    mockLearner.updateWeight.mockReturnValue(true);
    mockLearner.remove.mockReturnValue(true);
    mockLearner.recordFalsePositive.mockReturnValue(true);
    mockLearner.find.mockReset();
    mockLearner.find.mockReturnValue(undefined);
    mockLearner.getStore.mockReturnValue({ keywords: [] });
    service = KeywordOptimizationService.get(...dirs, {
      ...ports, logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
  });

  afterEach(() => {
    fs.rmSync(dirs[1], { recursive: true, force: true });
  });

  describe('applyResult()', () => {
    it('ADD: calls learner.add() with new keyword and weight', () => {
      const result: CorrectionObserverResult = {
        updated: true,
        updates: { [preciseTerm]: { action: 'add', weight: 0.6, reasoning: 'test' } },
      } as any;
      service.applyResult(result, sources, heldout);
      expect(mockLearner.add).toHaveBeenCalledWith({ term: preciseTerm, weight: 0.6, source: 'llm' });
    });

    it('rejects a precise proposal without independent evidence', () => {
      const result: CorrectionObserverResult = {
        updated: true, updates: { [preciseTerm]: { action: 'add', weight: 0.6, reasoning: 'r' } }, summary: '',
      };
      service.applyResult(result);
      service.applyResult(result, sources);
      service.applyResult(result, sources, heldout.filter(row => row.positive));
      service.applyResult(result, sources, [
        { excerpt: sources[0]!, positive: true }, ...heldout.slice(1),
      ]);
      service.applyResult(result, sources, [
        heldout[0]!, heldout[0]!, ...heldout.slice(2),
      ]);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    it('rejects a broad word even when it occurs in adjudicated corrections', () => {
      const result: CorrectionObserverResult = {
        updated: true, updates: { the: { action: 'add', weight: 0.6, reasoning: 'r' } }, summary: '',
      };
      service.applyResult(result, sources, heldout);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    it('rejects validation whose negatives were already recalled by the baseline', () => {
      service.applyResult({
        updated: true, summary:'', updates:{[preciseTerm]:{action:'add',weight:0.6,reasoning:'fixture'}},
      }, sources, [
        ...heldout.filter(row => row.positive),
        {excerpt:'Please try again tomorrow.',positive:false},
        {excerpt:'May I redo this one?',positive:false},
      ]);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    it('rejects a phrase whose positive heldout match is already recalled', () => {
      fs.writeFileSync(path.join(dirs[1], '.state', 'correction_keywords.json'), JSON.stringify({ keywords: [
        { term: 'agreed migration', weight: 0.6, source: 'llm', addedAt: '2027-01-01T00:00:00Z' },
      ] }));
      const result: CorrectionObserverResult = {
        updated: true, updates: { [preciseTerm]: { action: 'add', weight: 0.6, reasoning: 'r' } }, summary: '',
      };
      service.applyResult(result, sources, heldout);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    it('UPDATE: does not rewrite static weight', () => {
      mockLearner.find.mockReturnValue({ term: 'existing-term', weight: 0.5, source: 'llm', addedAt: 'x' });
      const result: CorrectionObserverResult = {
        updated: true,
        updates: { 'existing-term': { action: 'update', weight: 0.85, reasoning: 'test' } },
      } as any;
      service.applyResult(result);
      expect(mockLearner.updateWeight).not.toHaveBeenCalled();
    });

    it('REMOVE: does not retire existing term', () => {
      mockLearner.find.mockReturnValue({ term: 'old-term', weight: 0.5, source: 'llm', addedAt: 'x' });
      const result: CorrectionObserverResult = {
        updated: true,
        updates: { 'old-term': { action: 'remove', reasoning: 'test' } },
      } as any;
      service.applyResult(result);
      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('skips when result.updated is false', () => {
      const result: CorrectionObserverResult = { updated: false, updates: {}, summary: '' } as any;
      service.applyResult(result);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    it('skips when result.updates is undefined', () => {
      const result: CorrectionObserverResult = { updated: true, updates: undefined as any, summary: '' };
      service.applyResult(result);
      expect(mockLearner.add).not.toHaveBeenCalled();
    });

    // Aggregate terms are not event-attributed feedback (§4.1).
    it('does not record FP from an FP-only aggregate verdict', () => {
      const result: CorrectionObserverResult = {
        updated: false,
        updates: {},
        fpTerms: ['learned-term'],
        fpAnalysisStatus: 'completed',
        summary: 'no store mutations, but learned-term keeps firing on non-corrections',
      };
      service.applyResult(result);
      expect(mockLearner.recordFalsePositive).not.toHaveBeenCalled();
    });

    it('still applies an independent ADD alongside aggregate FP hints', () => {
      const result: CorrectionObserverResult = {
        updated: true,
        updates: { [preciseTerm]: { action: 'add', weight: 0.3, reasoning: 'new pattern' } },
        fpTerms: ['learned-term'],
        fpAnalysisStatus: 'completed',
        summary: 'mixed verdict',
      };
      service.applyResult(result, sources, heldout);
      expect(mockLearner.add).toHaveBeenCalledWith({ term: preciseTerm, weight: 0.3, source: 'llm' });
      expect(mockLearner.recordFalsePositive).not.toHaveBeenCalled();
    });

    it('fpAnalysisStatus=skipped never records FPs', () => {
      const result: CorrectionObserverResult = {
        updated: false,
        updates: {},
        fpTerms: ['learned-term'],
        fpAnalysisStatus: 'skipped',
        summary: 'trajectory empty, no analysis performed',
      };
      service.applyResult(result);
      expect(mockLearner.recordFalsePositive).not.toHaveBeenCalled();
    });

    it('does not count repeated or differently spelled hints, even across calls', () => {
      const result: CorrectionObserverResult = {
        updated: false,
        updates: {},
        fpTerms: ['  Learned-Term ', 'learned-term', ''],
        fpAnalysisStatus: 'completed',
        summary: 'duplicated fp entries',
      };
      service.applyResult(result);
      service.applyResult(result);
      expect(mockLearner.recordFalsePositive).not.toHaveBeenCalled();
    });

    it('safety: a failed ADD is logged and skipped, independent ADD continues', () => {
      mockLearner.add.mockImplementationOnce(() => { throw new Error('store failure'); });
      const result: CorrectionObserverResult = {
        updated: true,
        updates: {
          [preciseTerm]: { action: 'add', weight: 0.5, reasoning: 'new pattern' },
          [otherTerm]: { action: 'add', weight: 0.5, reasoning: 'new pattern' },
        },
        summary: 'first op fails, second still applied',
      };
      expect(() => service.applyResult(result, sources, heldout)).not.toThrow();
      expect(mockLearner.add).toHaveBeenCalledTimes(2);
      expect(mockLearner.add).toHaveBeenCalledWith({ term: otherTerm, weight: 0.5, source: 'llm' });
      expect(mockSystemLog).toHaveBeenCalledWith('/tmp/test-state', 'KEYWORD_LEARNING', 'ADD applied weight=0.5');
    });
  });

  describe('ADD weight clamp behavior', () => {
    it('clamps new ADD weight without editing existing terms', () => {
      const result: CorrectionObserverResult = {
        updated: true,
        updates: { [preciseTerm]: { action: 'add', weight: 1.5, reasoning: 'test' } },
      } as any;
      service.applyResult(result, sources, heldout);
      expect(mockLearner.add).toHaveBeenCalledWith({ term: preciseTerm, weight: 0.9, source: 'llm' });
    });
  });

  // ── P1-2: REMOVE 证据下限 — 有限近期窗口的缺席不是删除历史有效词的反证 ──────
  describe('P1-2: REMOVE evidence floor', () => {
    function svcWithLogger() {
      const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      return {
        svc: new KeywordOptimizationService(...dirs, { ...ports, logger }),
        logger,
      };
    }

    it('refuses to REMOVE a term with confirmed TPs (TP>0) on recent-window silence alone', () => {
      mockLearner.find.mockReturnValue({
        term: '有据之词', weight: 0.6, source: 'llm', addedAt: 'x',
        truePositiveCount: 5, falsePositiveCount: 0,
      });
      const { svc, logger } = svcWithLogger();

      svc.applyResult({
        updated: true,
        updates: { '有据之词': { action: 'remove', reasoning: 'not in the recent trajectory window' } },
      } as any);

      expect(mockLearner.remove).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'REMOVE skipped: automatic weight changes and retirement are not enabled',
        ),
      );
      // 被拒绝的删除绝不能留下"已成功删除"的审计
      expect(mockSystemLog).not.toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING', expect.stringContaining('REMOVE'),
      );
    });

    it('refuses to REMOVE a never-confirmed learned term (TP=0, FP=0)', () => {
      mockLearner.find.mockReturnValue({ term: '没据之词', weight: 0.5, source: 'llm', addedAt: 'x' });
      service.applyResult({
        updated: true,
        updates: { '没据之词': { action: 'remove', reasoning: 'never confirmed, never fired' } },
      } as any);

      expect(mockLearner.remove).not.toHaveBeenCalled();
      expect(mockSystemLog).not.toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING', 'REMOVE term="没据之词"',
      );
    });

    it('refuses to REMOVE a learned term with historical counter-evidence (FP>0, TP=0)', () => {
      mockLearner.find.mockReturnValue({
        term: '误报之词', weight: 0.3, source: 'llm', addedAt: 'x',
        truePositiveCount: 0, falsePositiveCount: 3,
      });
      service.applyResult({
        updated: true,
        updates: { '误报之词': { action: 'remove', reasoning: 'FP ratio 1.0, no TP' } },
      } as any);

      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('a refused REMOVE does not block the other legitimate operations in the batch', () => {
      mockLearner.find.mockImplementation((term: string) => {
        if (term === '受保护') {
          return { term: '受保护', weight: 0.7, source: 'llm', addedAt: 'x', truePositiveCount: 4 };
        }
        if (term === '可删') {
          return { term: '可删', weight: 0.4, source: 'llm', addedAt: 'x' };
        }
        return undefined;
      });

      service.applyResult({
        updated: true,
        updates: {
          '受保护': { action: 'remove', reasoning: 'silent lately' },
          [preciseTerm]: { action: 'add', weight: 0.4, reasoning: 'new pattern' },
        },
      } as any, sources, heldout);

      expect(mockLearner.remove).not.toHaveBeenCalled();
      expect(mockLearner.add).toHaveBeenCalledWith({ term: preciseTerm, weight: 0.4, source: 'llm' });
    });

    it('model REMOVE is a skip, never a fake REMOVE success audit', () => {
      mockLearner.find.mockReturnValue({ term: '消失之词', weight: 0.5, source: 'llm', addedAt: 'x' });
      mockLearner.remove.mockReturnValue(false);
      const { svc, logger } = svcWithLogger();

      svc.applyResult({
        updated: true,
        updates: { '消失之词': { action: 'remove', reasoning: 'stale' } },
      } as any);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('REMOVE skipped: automatic weight changes and retirement are not enabled'),
      );
      expect(mockSystemLog).not.toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING', expect.stringContaining('REMOVE'),
      );
    });

    it('model UPDATE is a skip, never a fake UPDATE success audit', () => {
      mockLearner.find.mockReturnValue({ term: '消失之词', weight: 0.5, source: 'llm', addedAt: 'x' });
      mockLearner.updateWeight.mockReturnValue(false);
      const { svc, logger } = svcWithLogger();

      svc.applyResult({
        updated: true,
        updates: { '消失之词': { action: 'update', weight: 0.8, reasoning: 'boost' } },
      } as any);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE skipped: automatic weight changes and retirement are not enabled'),
      );
      expect(mockSystemLog).not.toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING', expect.stringContaining('UPDATE'),
      );
    });
  });

  describe('term key resolution (store-identity symmetry)', () => {
    // 生产实况：优化器回吐的 key 带空白/大小写差异，ADD 归一化而 UPDATE/REMOVE
    // 直接用原串，于是天天刷 "Keyword not found"。三者必须走同一条身份规则。
    it('normalizes UPDATE/REMOVE keys with the same trim+lowercase rule as ADD', () => {
      const stored = { term: '搞错了', weight: 0.5, source: 'llm', addedAt: 'x' };
      mockLearner.find.mockReturnValue(stored);
      const result: CorrectionObserverResult = {
        updated: true,
        updates: {
          '  搞错了 ': { action: 'update', weight: 0.7, reasoning: 'r' },
          '搞错了': { action: 'remove', reasoning: 'r' },
        },
      } as any;
      service.applyResult(result);
      expect(mockLearner.find).toHaveBeenCalledWith('搞错了');
      expect(mockLearner.updateWeight).not.toHaveBeenCalled();
      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('skips UPDATE/REMOVE for a term that is not in the store, without calling the learner', () => {
      mockLearner.find.mockReturnValue(undefined);
      const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      // 直接构造：单例 get() 仍返回 beforeEach 建好的实例，其 logger 不是这里要断言的
      const svc = new KeywordOptimizationService(...dirs, { ...ports, logger });
      svc.applyResult({
        updated: true,
        updates: { '优化来优化去': { action: 'remove', reasoning: 'paraphrase' } },
      } as any);
      expect(mockLearner.remove).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('REMOVE skipped: not in store'),
      );
    });

    it('rejects an updates key that is blank or an action word instead of storing it', () => {
      const result: CorrectionObserverResult = {
        updated: true,
        updates: {
          'add': { action: 'remove', reasoning: 'key slot misused' },
          '   ': { action: 'add', weight: 0.5, reasoning: 'no term' },
        },
      } as any;
      service.applyResult(result);
      expect(mockLearner.add).not.toHaveBeenCalled();
      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('refuses to REMOVE a seed term — Owner-authored cues are not learning-reachable', () => {
      mockLearner.find.mockReturnValue({ term: '搞错了', weight: 0.9, source: 'seed', addedAt: 'x' });
      service.applyResult({
        updated: true,
        updates: { '搞错了': { action: 'remove', reasoning: 'llm decided' } },
      } as any);
      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('refuses to REMOVE a user-promoted term too', () => {
      mockLearner.find.mockReturnValue({ term: '又错了', weight: 0.9, source: 'user', addedAt: 'x' });
      service.applyResult({
        updated: true,
        updates: { '又错了': { action: 'remove', reasoning: 'llm decided' } },
      } as any);
      expect(mockLearner.remove).not.toHaveBeenCalled();
    });

    it('refuses to ADD a joined multi-term cue as if it were one term', () => {
      mockLearner.find.mockReturnValue(undefined);
      const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      const svc = new KeywordOptimizationService(...dirs, { ...ports, logger });
      svc.applyResult({
        updated: true,
        updates: { '又错了, 改回去': { action: 'add', weight: 0.6, reasoning: 'r' } },
      } as any);
      expect(mockLearner.add).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('joined cue of several terms, not one learnable term'),
      );
    });

    it('surfaces capacity refusal without auditing a successful ADD or evicting another cue', () => {
      mockLearner.add.mockImplementationOnce(() => { throw new Error('Correction keyword store limit reached (200 terms): no automatic eviction'); });
      const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      new KeywordOptimizationService(...dirs, { ...ports, logger }).applyResult({
        updated: true,
        updates: { [preciseTerm]: { action: 'add', weight: 0.6, reasoning: 'r' } },
        summary: 'at capacity',
      }, sources, heldout);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('keyword_store_write_failed'));
      expect(mockLearner.remove).not.toHaveBeenCalled();
      expect(mockSystemLog).not.toHaveBeenCalledWith('/tmp/test-state', 'KEYWORD_LEARNING', expect.stringContaining('ADD applied '));
    });

    it('does not re-ADD a term the store already holds, and audits the no-op', () => {
      mockLearner.find.mockReturnValue({ term: '又错了', weight: 0.5, source: 'llm' });
      service.applyResult({
        updated: true,
        updates: { '又错了 ': { action: 'add', weight: 0.6, reasoning: 'r' } },
      } as any);
      expect(mockLearner.add).not.toHaveBeenCalled();
      expect(mockSystemLog).toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING',
        expect.stringContaining('ADD_SKIPPED already present'),
      );
    });

    it('audits every applied mutation to the SYSTEM log (Owner-visible trail)', () => {
      service.applyResult({
        updated: true,
        updates: { [preciseTerm]: { action: 'add', weight: 0.6, reasoning: 'r' } },
      } as any, sources, heldout);
      expect(mockSystemLog).toHaveBeenCalledWith(
        '/tmp/test-state', 'KEYWORD_LEARNING', 'ADD applied weight=0.6',
      );
    });
  });

  describe('buildTrajectoryHistory()', () => {
    it('reports a session it could not read instead of failing the whole history', async () => {
      const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      KeywordOptimizationService.reset();
      const svc = KeywordOptimizationService.get(...dirs, { ...ports, logger });
      mockDb.listUserTurnsForSession.mockImplementation(() => {
        throw new Error('database is locked');
      });
      await expect(svc.buildTrajectoryHistory(['s1'])).resolves.toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to read trajectory: session_read_failed'),
      );
      mockDb.listUserTurnsForSession.mockReturnValue([]);
    });


    it('returns empty array when no sessions exist', async () => {
      const history = await service.buildTrajectoryHistory([]);
      expect(history).toEqual([]);
    });

    it('filters to correctionDetected=true turns only', async () => {
      mockDb.listUserTurnsForSession = vi.fn(() => [
        { id: 1, turnIndex: 0, correctionDetected: false, correctionCue: null, createdAt: '2024-01-01T00:00:00Z' },
        { id: 2, turnIndex: 1, correctionDetected: true, correctionCue: 'wrong', createdAt: '2024-01-01T00:01:00Z' },
        { id: 3, turnIndex: 2, correctionDetected: true, correctionCue: 'error', createdAt: '2024-01-01T00:02:00Z' },
      ] as any);

      const history = await service.buildTrajectoryHistory(['session-1']);

      expect(history).toHaveLength(2);
      expect(history[0].term).toBe('wrong');
      expect(history[1].term).toBe('error');
    });

    it('PRI-823: carries the bounded raw excerpt on each hit event (FP counter-evidence)', async () => {
      mockDb.listUserTurnsForSession = vi.fn(() => [
        { id: 1, turnIndex: 0, rawExcerpt: 'User said wrong input', correctionDetected: true, correctionCue: 'wrong', createdAt: '2024-01-01T00:01:00Z' },
        { id: 2, turnIndex: 1, rawExcerpt: '', correctionDetected: true, correctionCue: 'error', createdAt: '2024-01-01T00:02:00Z' },
      ] as any);

      const history = await service.buildTrajectoryHistory(['session-1']);

      expect(history).toHaveLength(2);
      // 每个命中事件自带摘录文本——观察员可逐事件判定误报，而非只看 term
      expect(history[0].userMessage).toBe('User said wrong input');
      // 摘录缺失时回退为空串（不产生 undefined，schema 要求 string）
      expect(history[1].userMessage).toBe('');
    });

    it('does not hand Stage2 verdict prose to the optimizer as a term', async () => {
      mockDb.listUserTurnsForSession = vi.fn(() => [
        { id: 1, turnIndex: 0, rawExcerpt: '你到底改了什么', correctionDetected: true, correctionCue: 'llm:用户质疑改动无据', createdAt: '2024-01-01T00:01:00Z' },
        { id: 2, turnIndex: 1, rawExcerpt: '这里搞错了', correctionDetected: true, correctionCue: '搞错了', createdAt: '2024-01-01T00:02:00Z' },
      ] as any);

      const history = await service.buildTrajectoryHistory(['session-1']);

      // 判词行没有命中词 ⇒ term 必须是空串（渲染成 "(none matched)"），
      // 否则散文会作为"关键词"被优化器原样入库——词库涨满的实际来源。
      expect(history[0].term).toBe('');
      expect(history[1].term).toBe('搞错了');
    });

    it('splits a multi-term cue into one event per term', async () => {
      mockDb.listUserTurnsForSession = vi.fn(() => [
        { id: 1, turnIndex: 0, rawExcerpt: '又错了，改回去', correctionDetected: true, correctionCue: '又错了, 改回去', createdAt: '2024-01-01T00:01:00Z' },
      ] as any);

      const history = await service.buildTrajectoryHistory(['session-1']);

      // Stage1 joins every matched term with ", ". Handing that joined string
      // to the optimizer as one "term" is how a composite that can never match
      // again gets proposed for ADD — the observer must see the real terms.
      expect(history.map((h) => h.term)).toEqual(['又错了', '改回去']);
      expect(history[0]?.userMessage).toBe('又错了，改回去');
    });

    it('caps at 50 events', async () => {
      const manyTurns = Array.from({ length: 60 }, (_, i) => ({
        id: i,
        turnIndex: i,
        correctionDetected: true,
        correctionCue: `term-${i}`,
        createdAt: new Date(i * 1000).toISOString(),
      }));
      mockDb.listUserTurnsForSession = vi.fn(() => manyTurns as any);

      const history = await service.buildTrajectoryHistory(['session-1']);

      expect(history).toHaveLength(50);
    });
  });
});
