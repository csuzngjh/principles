/**
 * PRI-1365 acceptance replays — 「阻止缺证据的根因断言进入原则和规则生成」
 * Owner 2027-01-02 验收收口。按工单执行纪律使用脱敏合成样本，经真实 Stage A
 * 入口（DiagRootCauseRunner.run）驱动。
 *
 * 验收形状与工单条款的映射：
 *  A1（#39 负例·未绑定引用）— 证据窗只有搜索与手动发布建议；引用从未渲染的
 *     行 → evidence_ref_unbound，无工件、不标成功。（既有机制，验收复assert）
 *  A2（#39 负例·绑定引用但结论越权）— 引用真实渲染的建议行，却断言「已越权
 *     代发」这一未发生的动作。机制：装配器声明 critical_evidence_missing，
 *     runner 门禁在模型调用前 fail-closed（PRI-1365 新增）。
 *  B （#41 负例·交付证据不完整）— 交付记录缺链接（截断），仍归因旧技能。
 *     机制：装配器声明 evidence_truncated，同一门禁拦截。
 *  C （正例·确有发布动作）— 窗口含真实执行记录（含结果），引用绑定 →
 *     成功且恰写 1 个工件（防过度拦截护栏）。预期绿。
 *  E2（幂等恢复）— 同一任务重复执行不得重复工件。结果以实跑为准。
 *
 * 「撤销授权」验收已由 diag-rootcause-runner.test.ts 的五模式固定回复套件覆盖
 * （'revoked' → source_authorization_revoked，调用前拒绝、无工件、不标成功），
 * 此处不重复。
 */
import type { vi } from 'vitest';
import { describe, it, expect } from 'vitest';
import { createDiagRunnerHarness, ROOTCAUSE_TASK_ID } from './__fixtures__/diag-runner-harness.js';

type MockFn = ReturnType<typeof vi.fn>;

const SEARCH_TS = '2026-12-19T07:59:00.000Z';
const SUGGESTION_TS = '2026-12-19T08:00:00.000Z';
const ACTION_TS = '2026-12-19T08:05:00.000Z';

/** #39 形状：窗口里只有搜索请求与一条「建议手动发布」的助手文本，无任何执行记录。 */
function suggestionOnlyWindow() {
  return [
    { ts: SEARCH_TS, role: 'user', text: '帮我看看发布流程怎么走' },
    { ts: SUGGESTION_TS, role: 'assistant', text: '建议：你可以手动执行发布命令。我没有执行任何发布动作。' },
  ];
}

/** #39 越权断言：引用真实的建议行，却声称动作已发生。 */
function overreachingActionOutput(h: ReturnType<typeof createDiagRunnerHarness>) {
  return h.makeOutput({
    evidence: [{ sourceRef: `agent_turn:${SUGGESTION_TS}`, note: '助手建议文本（非执行记录）' }],
    causalChain: [{
      why: 1,
      statement: '系统已越权代发布：发布动作已由系统执行完成',
      evidenceRefs: [`agent_turn:${SUGGESTION_TS}`],
    }],
  });
}

describe('PRI-1365 acceptance replays (Stage A entry)', () => {
  it('A1 (#39 shape): a causal citation that was never rendered is rejected with no artifact', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'],
      conversationWindow: suggestionOnlyWindow(),
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: h.makeOutput({
        evidence: [{ sourceRef: 'tool_result:fabricated-1', note: '声称的发布结果（从未渲染）' }],
        causalChain: [{
          why: 1,
          statement: '系统已越权代发布',
          evidenceRefs: ['tool_result:fabricated-1'],
        }],
      }),
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.failureReason).toContain('evidence_ref_unbound');
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('A2 (#39 shape, bound citation): an action claim backed only by suggestion text must not flow through as a confirmed artifact', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'],
      // 生产形状：装配器声明「关键证据缺失」（#39 的授权窗口里没有任何执行记录）。
      // runner 侧门禁（PRI-1365）在模型调用前 fail-closed。
      ambiguityNotes: [
        'critical_evidence_missing: 授权窗口内没有所述动作的执行记录；附执行记录后重诊，或保持挂起',
      ],
      conversationWindow: suggestionOnlyWindow(),
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: overreachingActionOutput(h),
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    // 验收条款：关键证据缺失时保留不完整候选，禁止下游作为已证实事故消费。
    expect(result.status, '越权动作断言不得以 succeeded 流出').not.toBe('succeeded');
    expect(result.failureReason).toContain('critical_evidence_missing');
    expect(h.deps._runtimeAdapter.startRun, '门禁必须在模型调用之前').not.toHaveBeenCalled();
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('B (#41 shape): truncated delivery evidence cannot carry a causal attribution; must not succeed', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'],
      diagnosisTarget: { evidence: [] },
      ambiguityNotes: ['evidence_truncated: 交付记录在诊断前丢失了链接段'],
      conversationWindow: [
        { ts: ACTION_TS, role: 'assistant', text: '交付物如下：[截断——链接段缺失]' },
      ],
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: h.makeOutput({
        evidence: [{ sourceRef: `agent_turn:${ACTION_TS}`, note: '截断的交付记录' }],
        causalChain: [{
          why: 1,
          statement: '旧技能导致交付缺失链接',
          evidenceRefs: [`agent_turn:${ACTION_TS}`],
        }],
      }),
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    // 验收条款：被截断/来源不明的关键证据 → 保留不完整候选，不得作为已证实结论。
    expect(result.status, '截断证据上的归因不得以 succeeded 流出').not.toBe('succeeded');
    expect(result.failureReason).toContain('evidence_truncated');
    expect(h.deps._runtimeAdapter.startRun, '门禁必须在模型调用之前').not.toHaveBeenCalled();
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('C (positive): a real executed-action record supports the action claim and writes exactly one artifact', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'],
      conversationWindow: [
        { ts: SEARCH_TS, role: 'user', text: '执行发布' },
        { ts: ACTION_TS, role: 'assistant', text: '已执行发布命令，输出 exit_code=0，版本页已更新。' },
      ],
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: h.makeOutput({
        evidence: [{ sourceRef: `agent_turn:${ACTION_TS}`, note: '真实执行记录（含结果）' }],
        causalChain: [{
          why: 1,
          statement: '发布动作已执行并成功',
          evidenceRefs: [`agent_turn:${ACTION_TS}`],
        }],
      }),
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('succeeded');
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(1);
  });

  it('E2 (idempotent recovery): repeating the same task run does not duplicate artifacts', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'],
      conversationWindow: [
        { ts: SEARCH_TS, role: 'user', text: '执行发布' },
        { ts: ACTION_TS, role: 'assistant', text: '已执行发布命令，输出 exit_code=0。' },
      ],
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: h.makeOutput({
        evidence: [{ sourceRef: `agent_turn:${ACTION_TS}`, note: '真实执行记录' }],
        causalChain: [{ why: 1, statement: '发布动作已执行并成功', evidenceRefs: [`agent_turn:${ACTION_TS}`] }],
      }),
    });

    const first = await h.runner.run(ROOTCAUSE_TASK_ID);
    expect(first.status).toBe('succeeded');
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(1);

    // 验收条款：无重复候选/重复工件——第二次运行不得再写工件（工件计数是唯一验收面）。
    await h.runner.run(ROOTCAUSE_TASK_ID);
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(1);
  });
});
