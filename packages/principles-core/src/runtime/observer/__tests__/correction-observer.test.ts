import { describe, it, expect, vi } from 'vitest';
import { CorrectionObserver } from '../correction-observer.js';
import { runConfiguredProfileFailover } from '../../adapter/profile-failover.js';
import { PDRuntimeError } from '../../error-categories.js';
import { TestDoubleRuntimeAdapter } from '../../adapter/test-double-runtime-adapter.js';

describe('CorrectionObserver', () => {
  const mockPayload = {
    parentSessionId: 'session-123',
    workspaceDir: '/test/workspace',
    keywordStoreSummary: {
      totalKeywords: 2,
      terms: [
        { term: 'wrong', weight: 0.5, truePositiveCount: 8, falsePositiveCount: 2 },
        { term: 'error', weight: 0.6, truePositiveCount: 4, falsePositiveCount: 1 },
      ],
    },
    recentMessages: ['help me', 'something is wrong here'],
    trajectoryHistory: [
      { sessionId: 'session-123', timestamp: '2026-05-30T16:00:00Z', term: 'wrong', userMessage: 'this is wrong' },
    ],
  };

  it('correctly builds prompt (role declaration moved to SYSTEM_PROMPT, PRI-633)', () => {
    const prompt = CorrectionObserver.buildPrompt(mockPayload);
    expect(prompt).not.toContain('You are a correction keyword optimizer.');
    expect(CorrectionObserver.SYSTEM_PROMPT).toBe('You are a correction keyword optimizer.');
    expect(prompt).toContain('wrong');
    expect(prompt).toContain('error');
  });

  it('only recommends ADD and treats silence/unavailable evidence as unknown', () => {
    const prompt = CorrectionObserver.buildPrompt({
      ...mockPayload,
      keywordStoreSummary: { totalKeywords: 1, terms: [{ term: 'unknown cue', weight: 0.5 }] },
    });
    expect(prompt).toContain('Recommend ADD actions');
    expect(prompt).toContain('TP=unavailable, FP=unavailable');
    expect(prompt).toContain('unavailable means unknown, not zero');
    expect(prompt).toContain('Do not change existing weights or remove any cue');
    expect(prompt).toContain('Recent silence is not evidence of a false positive');
    expect(prompt).toContain('"action": "add"');
    expect(prompt).not.toContain('- UPDATE:');
    expect(prompt).not.toContain('- REMOVE:');
  });

  it('tells the model that updates keys are terms, not actions', () => {
    const prompt = CorrectionObserver.buildPrompt(mockPayload);
    expect(prompt).toContain('each KEY is a candidate term itself');
    expect(prompt).toContain('"updates": {"<term>"');
  });

  it('renders a keyword-less confirmed correction as an explicit gap', () => {
    const prompt = CorrectionObserver.buildPrompt({
      ...mockPayload,
      trajectoryHistory: [
        { sessionId: 'session-123', timestamp: '2026-05-30T16:00:00Z', term: '', userMessage: '我不清楚你改了什么' },
      ],
    });
    expect(prompt).toContain('keyword="(none matched)"');
    // 散文不再出现在词位上，模型便不会把它当成关键词原样 ADD 回库
    expect(prompt).toContain('Never copy a trajectory keyword="(none matched)" line');
  });

  it('still parses a valid legacy output without applying it', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: true,
          updates: {
            wrong: {
              action: 'update',
              weight: 0.4,
              reasoning: 'FP rate is low but weight can be adjusted',
            },
          },
          fpTerms: ['error'],
          fpAnalysisStatus: 'completed',
          summary: 'Decreased weight on wrong and noted FP on error',
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    const result = await observer.run(mockPayload);

    expect(result.updated).toBe(true);
    expect(result.updates).toBeDefined();
    expect(result.updates?.wrong?.action).toBe('update');
    expect(result.fpTerms).toEqual(['error']);
    expect(result.fpAnalysisStatus).toBe('completed');
  });

  it('throws error when validation fails', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: 'not-a-boolean',
          summary: 123,
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'CorrectionObserver output validation failed'
    );
  });

  it('throws error when updates record has invalid action', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: true,
          updates: {
            wrong: {
              action: 'invalid-action',
              reasoning: 'test',
            },
          },
          summary: 'Test',
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'updates entry action must be add|update|remove'
    );
  });

  it('throws error when updates entry has non-string reasoning', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: true,
          updates: {
            wrong: {
              action: 'update',
              reasoning: 42,
            },
          },
          summary: 'Test',
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'updates entry reasoning must be a string'
    );
  });

  it('throws error when fpTerms contains non-string', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: false,
          fpTerms: [123],
          summary: 'Test',
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'fpTerms entry must be a string'
    );
  });

  it('throws error when fpAnalysisStatus is invalid', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({
        runId,
        payload: {
          updated: false,
          fpAnalysisStatus: 'unknown',
          summary: 'Test',
        },
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'fpAnalysisStatus must be completed|skipped'
    );
  });

  it('throws error when run times out', async () => {
    const adapter = new TestDoubleRuntimeAdapter({
      onPollRun: (runId) => ({
        runId,
        status: 'running' as const,
        startedAt: new Date().toISOString(),
      }),
    });

    const observer = new CorrectionObserver({ runtimeAdapter: adapter }, { timeoutMs: 50 });
    await expect(observer.run(mockPayload)).rejects.toThrow(
      'CorrectionObserver run timed out'
    );
  });
  it('clamps valid profile, explicit shorter caller, and remaining parent allocation', () => {
    expect(CorrectionObserver.effectiveTimeoutMs(undefined)).toBe(30_000);
    expect(CorrectionObserver.effectiveTimeoutMs(Number.NaN)).toBe(30_000);
    expect(CorrectionObserver.effectiveTimeoutMs(600_000)).toBe(60_000);
    expect(CorrectionObserver.effectiveTimeoutMs(12_000,60_000)).toBe(12_000);
    expect(CorrectionObserver.effectiveTimeoutMs(60_000,7_000,5_000)).toBe(5_000);
    expect(CorrectionObserver.effectiveTimeoutMs(60_000,7_000,0)).toBe(0);
  });

  it('allows a real blocking startRun taking 12 virtual seconds under the default shared budget', async () => {
    vi.useFakeTimers();
    try {
      const start=vi.fn(async(input)=>{
        expect(input.timeoutMs).toBeGreaterThan(12_000);
        expect(input.timeoutMs).toBeLessThanOrEqual(30_000);
        await new Promise(resolve=>setTimeout(resolve,12_000));
        return {runId:'slow',runtimeKind:'test-double' as const,startedAt:new Date().toISOString()};
      });
      const adapter = new TestDoubleRuntimeAdapter({
        onStartRun:start,
        onPollRun:runId=>({runId,status:'succeeded'}),
        onFetchOutput:runId=>({runId,payload:{updated:false,summary:'synthetic'}}),
      });
      const observer = new CorrectionObserver({runtimeAdapter:adapter});
      const complete=vi.fn();
      const pending=observer.run(mockPayload).then(complete);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(complete).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      expect(complete).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
    } finally {vi.useRealTimers();}
  });

  it('never grants a fresh polling/fetch budget after startRun consumes most of the original deadline', async () => {
    vi.useFakeTimers();
    try {
      const handle={runId:'known',runtimeKind:'test-double' as const,startedAt:new Date().toISOString()};
      const cancel=vi.fn();
      const fetch=vi.fn(async(runId:string)=>{
        await new Promise(resolve=>setTimeout(resolve,9_000));return {runId,payload:{updated:false,summary:'late'}};
      });
      const adapter=new TestDoubleRuntimeAdapter({
        onStartRun:async()=>{await new Promise(resolve=>setTimeout(resolve,12_000));return handle;},
        onPollRun:runId=>({runId,status:'succeeded'}),
        onFetchOutput:fetch,onCancelRun:cancel,
      });
      const observer=new CorrectionObserver({runtimeAdapter:adapter},{timeoutMs:15_000});
      const pending=observer.run(mockPayload);
      const assertion=expect(pending).rejects.toMatchObject({category:'timeout',details:{observerDeadlineExceeded:true}});
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
      expect(fetch).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledExactlyOnceWith('known');
      await vi.advanceTimersByTimeAsync(6_000);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {vi.useRealTimers();}
  });

  it('cancels an unknown blocking startRun handle when it arrives after the deadline, without reading output', async () => {
    vi.useFakeTimers();
    try {
      const lateHandle={runId:'late-handle',runtimeKind:'test-double' as const,startedAt:new Date().toISOString()};
      const cancel=vi.fn();
      const poll=vi.fn(runId=>({runId,status:'succeeded' as const}));
      const fetch=vi.fn(runId=>({runId,payload:{updated:false,summary:'late'}}));
      const adapter=new TestDoubleRuntimeAdapter({
        onStartRun:async()=>{await new Promise(resolve=>setTimeout(resolve,20_000));return lateHandle;},
        onPollRun:poll,onFetchOutput:fetch,onCancelRun:cancel,
      });
      const observer=new CorrectionObserver({runtimeAdapter:adapter},{timeoutMs:10_000});
      const pending=observer.run(mockPayload);
      const assertion=expect(pending).rejects.toMatchObject({category:'timeout',details:{observerDeadlineExceeded:true}});
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cancel).toHaveBeenCalledExactlyOnceWith('late-handle');
      expect(poll).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });

  it('bounds configured fallback attempts using the original observer budget, never extending it', async () => {
    vi.useFakeTimers();
    try {
      const budgets:{started:number;ms:number}[]=[];
      const primary={runtimeProfileId:'local',provider:'faux',model:'local'};
      const backup={runtimeProfileId:'fallback',provider:'faux',model:'backup',apiKeyEnv:'FIXTURE_ONLY',timeoutMs:90_000};
      const began=performance.now();
      const start=vi.fn(async(input)=>runConfiguredProfileFailover({
        input,primary,backups:[backup],timeoutMs:input.timeoutMs!,
        invoke:async(_profile,ms)=>{
          budgets.push({started:performance.now()-began,ms});
          await new Promise(resolve=>setTimeout(resolve,ms));
          throw new PDRuntimeError('timeout','synthetic attempt timeout');
        },
      }));
      const adapter=new TestDoubleRuntimeAdapter({onStartRun:start});
      const observer=new CorrectionObserver({runtimeAdapter:adapter},{timeoutMs:600_000});
      const pending=observer.run(mockPayload);
      const assertion=expect(pending).rejects.toMatchObject({category:'timeout'});
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(budgets).toHaveLength(2);
      expect(budgets.every(value=>value.started+value.ms<=60_000)).toBe(true);
      expect(start.mock.calls[0]![0].timeoutMs).toBeLessThanOrEqual(60_000);
    } finally {vi.useRealTimers();}
  });

});
