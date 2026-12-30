import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { selectPromptDirectivesByTier, type ActivatedPrinciple } from '@principles/core/runtime';
import {
  DEFAULT_LEXICAL_SCORING_CONFIG,
  LexicalContinuationTracker,
  getDefaultLexicalContinuationTracker,
  parseTriggerPattern,
  resetLexicalContinuationTracker,
  scorePrinciplesLexically,
} from '../src/local-lexical-principle-scorer.js';

function makePrinciple(
  index: number,
  overrides: Partial<ActivatedPrinciple> = {},
): ActivatedPrinciple {
  const hex = String(index).padStart(12, '0');
  return {
    principleId: `22222222-2222-4222-8222-${hex}`,
    text: `Principle ${index} directive body.`,
    artifactId: `art-${index}`,
    activationId: `act-${index}`,
    ...overrides,
  };
}

function buildRealisticCorpus33(): ActivatedPrinciple[] {
  const specs: readonly { text: string; triggerPattern: string; applicability: string[] }[] = [
    { text: '修改数据库表结构前必须编写可逆迁移脚本并备份线上数据', triggerPattern: 'tool:psql,sqlite3 | kw:数据库,迁移,表结构,备份', applicability: ['schema migration'] },
    { text: '提交 Git 代码前必须先检查 git diff 与暂存区状态避免误提交密钥', triggerPattern: 'tool:git | kw:提交,commit,暂存区,密钥', applicability: ['git commit'] },
    { text: '重构模块接口前先确认全部调用方与跨包契约避免破坏性变更', triggerPattern: 'kw:重构,接口,调用方,跨包,契约', applicability: ['refactoring'] },
    { text: '遇到测试失败先定位根因再修改代码禁止为了绿灯削弱断言', triggerPattern: 'tool:vitest,jest | kw:测试失败,断言,根因,绿灯', applicability: ['test failure'] },
    { text: '部署生产环境前必须经过灰度发布并保留一键回滚通道', triggerPattern: 'tool:kubectl,helm | kw:部署,生产环境,灰度,回滚', applicability: ['production deploy'] },
    { text: '清理或删除文件前先确认是否包含用户数据并默认保留', triggerPattern: 'kw:删除,清理,文件,保留,归档', applicability: ['destructive cleanup'] },
    { text: '撰写技术方案时先列出备选方案权衡表与明确不做项', triggerPattern: 'kw:技术方案,架构,权衡,不做项', applicability: ['architecture design'] },
    { text: '处理外部网络请求必须设置超时与指数退避重试上限', triggerPattern: 'tool:curl,fetch | kw:网络请求,超时,重试,退避', applicability: ['http request'] },
    { text: '输出中文文档时使用清晰简洁短句避免空洞套话与营销修饰', triggerPattern: 'kw:文档,文案,润色,总结,简洁', applicability: ['writing style'] },
    { text: '分析线上性能抖动时先采集 P99 延迟分位与火焰图证据', triggerPattern: 'tool:perf,clinic | kw:性能,延迟,p99,火焰图,卡顿', applicability: ['performance'] },
    { text: '配置环境变量密钥时禁止明文写入仓库或打印到日志输出', triggerPattern: 'kw:环境变量,密钥,日志,脱敏,secret', applicability: ['security'] },
    { text: '解析外部 JSON 输入时先执行运行时类型校验禁止盲目断言', triggerPattern: 'kw:解析,json,校验,运行时,类型断言', applicability: ['validation'] },
    { text: '发起 Pull Request 前运行完整 merge gate 并附上真实输出', triggerPattern: 'tool:gh | kw:pr,pull request,合并,gate,验证', applicability: ['pr handoff'] },
    { text: '排查 Windows 路径兼容问题时统一使用正斜杠或 path.join', triggerPattern: 'kw:windows,路径,斜杠,兼容,wsl', applicability: ['windows path'] },
    { text: '多代理协作修改同一仓库时每个任务必须使用独立 worktree', triggerPattern: 'tool:git_worktree | kw:worktree,多代理,分支,并发,锁', applicability: ['worktree'] },
    { text: '回答问题前先核实仓库当前代码事实不得凭记忆臆测旧架构', triggerPattern: 'kw:核实,代码,现状,臆测,旧架构', applicability: ['codebase inquiry'] },
    { text: '设计缓存淘汰策略时必须设定容量上限防止内存无限增长', triggerPattern: 'kw:缓存,lru,内存,淘汰,上限', applicability: ['caching'] },
    { text: '编写 SQLite 只读查询时使用批量 IN 分块避免 N+1 往返', triggerPattern: 'tool:sqlite3 | kw:sqlite,批量,查询,分块,n+1', applicability: ['sqlite query'] },
    { text: '修复前端样式前先检查设计令牌与深色模式对比度规范', triggerPattern: 'tool:storybook | kw:前端,样式,css,对比度,深色模式', applicability: ['ui styling'] },
    { text: '记录用户反馈与纠偏时保留原始上下文不要用摘要覆盖原文', triggerPattern: 'kw:反馈,纠偏,原始,上下文,摘要', applicability: ['evidence capture'] },
    { text: '变更配置文件格式时同步更新校验器与脱敏视图保证闭集', triggerPattern: 'kw:配置,yaml,校验器,脱敏,闭集', applicability: ['config schema'] },
    { text: '实现幂等接口时绑定唯一请求键防止重试导致重复副作用', triggerPattern: 'kw:幂等,重试,请求键,重复,副作用', applicability: ['idempotency'] },
    { text: '审核第三方依赖包前先检查许可证体积与安全漏洞通告', triggerPattern: 'tool:npm_audit | kw:依赖,第三方,许可证,漏洞,安全', applicability: ['dependency audit'] },
    { text: '调试异步竞态时使用可控 AbortSignal 并在取消后放弃提交', triggerPattern: 'kw:异步,竞态,abort,取消,超时', applicability: ['async race'] },
    { text: '生成图表与可视化时明确坐标轴单位与样本量统计口径', triggerPattern: 'kw:图表,可视化,单位,样本量,统计', applicability: ['data viz'] },
    { text: '撰写告警规则时给出可直接执行的排查步骤与负责人归属', triggerPattern: 'tool:prometheus | kw:告警,排查,负责人,监控,阈值', applicability: ['alerting'] },
    { text: '开展 A/B 实验时预先固定主指标与最小样本量禁止中途偷看', triggerPattern: 'kw:实验,ab,样本量,置信区间,bootstrap', applicability: ['experimentation'] },
    { text: '处理跨时区时间戳时存储层统一采用 UTC ISO 格式字符串', triggerPattern: 'kw:时区,时间戳,utc,iso,日期', applicability: ['datetime'] },
    { text: '升级 Node 或构建工具链前先在 CI 矩阵验证原生模块编译', triggerPattern: 'tool:node_gyp | kw:升级,工具链,ci,矩阵,编译', applicability: ['toolchain upgrade'] },
    { text: '执行批量数据回填脚本前先提供 dry-run 预览与回滚快照', triggerPattern: 'kw:回填,脚本,dry-run,快照,批量更新', applicability: ['backfill'] },
    { text: '对接大模型接口时显式限制 max_tokens 并处理推理截断', triggerPattern: 'tool:openai | kw:大模型,llm,tokens,截断,推理', applicability: ['llm api'] },
    { text: '编写正则表达式时避免嵌套量词防止回溯引发 ReDoS 阻塞', triggerPattern: 'kw:正则,regex,回溯,redos,量词', applicability: ['regex safety'] },
    { text: '设计权限边界时默认最小特权原则并拒绝未授权路径访问', triggerPattern: 'kw:权限,授权,边界,越权,最小特权', applicability: ['authz'] },
  ];
  return specs.map((spec, idx) => makePrinciple(idx + 1, spec));
}

function buildSyntheticCorpus(size: number): ActivatedPrinciple[] {
  const result: ActivatedPrinciple[] = [];
  for (let i = 1; i <= size; i += 1) {
    const kws = Array.from({ length: 10 }, (_, k) => `term_${i}_${k}`).join(',');
    const body = `Rule ${i} governs domain_${i % 17} reliability, invariant verification, rollback safety, bounded latency, deterministic output, and evidence preservation. `.repeat(2).slice(0, 150);
    result.push(makePrinciple(i, {
      text: body,
      triggerPattern: `tool:custom_tool_${i % 20} | kw:${kws}`,
      applicability: [`domain_${i % 17} checks`],
    }));
  }
  return result;
}

afterEach(() => {
  resetLexicalContinuationTracker();
});

describe('parseTriggerPattern', () => {
  it('parses standard tool|kw, reversed order, and Chinese punctuation with dedup/lowercase', () => {
    expect(parseTriggerPattern('tool:Git, GH; git | kw:提交，PR；Commit, commit')).toEqual({
      tools: ['git', 'gh'],
      keywords: ['提交', 'pr', 'commit'],
    });
    expect(parseTriggerPattern('KW:迁移，备份 | TOOL:SQLite3；psql')).toEqual({
      tools: ['sqlite3', 'psql'],
      keywords: ['迁移', '备份'],
    });
  });

  it('falls back to keywords when no tool:/kw: prefix is present', () => {
    expect(parseTriggerPattern('迁移, 备份，回滚; Rollback')).toEqual({
      tools: [],
      keywords: ['迁移', '备份', '回滚', 'rollback'],
    });
  });

  it('never throws on empty, non-string, or malformed inputs', () => {
    expect(parseTriggerPattern(undefined)).toEqual({ tools: [], keywords: [] });
    expect(parseTriggerPattern('')).toEqual({ tools: [], keywords: [] });
    expect(parseTriggerPattern('   |  |  ')).toEqual({ tools: [], keywords: [] });
    expect(parseTriggerPattern('tool: | kw: , ; ，；')).toEqual({ tools: [], keywords: [] });
    expect(parseTriggerPattern(12345 as unknown as string)).toEqual({ tools: [], keywords: [] });
    expect(parseTriggerPattern({} as unknown as string)).toEqual({ tools: [], keywords: [] });
    const throwingObj = {
      toString(): string {
        throw new Error('boom');
      },
    };
    expect(() => parseTriggerPattern(throwingObj as unknown as string)).not.toThrow();
    expect(parseTriggerPattern(throwingObj as unknown as string)).toEqual({ tools: [], keywords: [] });
  });
});

describe('scorePrinciplesLexically', () => {
  const CHITCHAT_PROMPTS = [
    '你好',
    '早上好呀',
    '谢谢你',
    '晚安，辛苦了',
    '今天天气真不错',
    '哈哈明白收到',
    'hi there thanks',
    'good morning',
  ];

  it('keeps dynamicCount === 0 for all true chitchat prompts', () => {
    const corpus = buildRealisticCorpus33();
    for (const prompt of CHITCHAT_PROMPTS) {
      const result = scorePrinciplesLexically({
        currentInstruction: prompt,
        candidates: corpus,
      });
      const aboveThreshold = [...result.scores.values()].filter(
        (score) => score >= DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold,
      );
      expect(aboveThreshold, `chitchat prompt "${prompt}" should yield 0 dynamic hits`).toHaveLength(0);
      expect(result.inheritedContinuation).toBe(false);
      expect(result.nextContinuationDepth).toBe(0);
    }
  });

  const SHORT_CONTINUATIONS = [
    '继续', '接着', '接着做', '按这个改', '按这个来', '按上面来',
    '确认', '同意', '可以', '行', '好', '好的', '没问题', '开始吧', '直接开始',
    'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'go ahead', 'proceed', 'do it',
    'looks good', 'lgtm', '嗯', '再试', '行吧', '好滴', '继续吧', '继续！',
  ];

  it('inherits 1..3 dynamic principles across 31+ short continuations and resets on depth 4', () => {
    const corpus = buildRealisticCorpus33();
    const prevIds = ['act-1', 'act-2', 'act-3', 'act-4'];
    expect(SHORT_CONTINUATIONS.length).toBeGreaterThanOrEqual(31);

    for (const prompt of SHORT_CONTINUATIONS) {
      const result = scorePrinciplesLexically({
        currentInstruction: prompt,
        candidates: corpus,
        previousDynamicActivationIds: prevIds,
        consecutiveContinuationDepth: 0,
      });
      const inheritedIds = [...result.scores.entries()]
        .filter(([, score]) => score >= DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold)
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id);
      expect(inheritedIds.length, `short continuation "${prompt}" must inherit 1..3`).toBeGreaterThanOrEqual(1);
      expect(inheritedIds.length).toBeLessThanOrEqual(3);
      expect(inheritedIds).toEqual(['act-1', 'act-2', 'act-3']);
      expect(result.inheritedContinuation).toBe(true);
      expect(result.nextContinuationDepth).toBe(1);
    }

    // Depth progression: 0 -> 1 -> 2 -> 3 -> reset (false, 0)
    const d1 = scorePrinciplesLexically({
      currentInstruction: '继续',
      candidates: corpus,
      previousDynamicActivationIds: prevIds,
      consecutiveContinuationDepth: 0,
    });
    expect(d1.inheritedContinuation).toBe(true);
    expect(d1.nextContinuationDepth).toBe(1);

    const d2 = scorePrinciplesLexically({
      currentInstruction: '好的',
      candidates: corpus,
      previousDynamicActivationIds: prevIds,
      consecutiveContinuationDepth: d1.nextContinuationDepth,
    });
    expect(d2.inheritedContinuation).toBe(true);
    expect(d2.nextContinuationDepth).toBe(2);

    const d3 = scorePrinciplesLexically({
      currentInstruction: 'ok',
      candidates: corpus,
      previousDynamicActivationIds: prevIds,
      consecutiveContinuationDepth: d2.nextContinuationDepth,
    });
    expect(d3.inheritedContinuation).toBe(true);
    expect(d3.nextContinuationDepth).toBe(3);

    const d4 = scorePrinciplesLexically({
      currentInstruction: '继续',
      candidates: corpus,
      previousDynamicActivationIds: prevIds,
      consecutiveContinuationDepth: d3.nextContinuationDepth,
    });
    expect(d4.inheritedContinuation).toBe(false);
    expect(d4.nextContinuationDepth).toBe(0);
    expect(
      [...d4.scores.values()].filter((s) => s >= DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold),
    ).toHaveLength(0);
  });

  it('renormalizes tool-less principles to wKw=0.375 / wLex=0.625 and allows reaching 1.0', () => {
    const toolLess = makePrinciple(1, {
      text: 'alpha beta',
      triggerPattern: 'kw:alpha,beta',
    });
    const kwOnly = scorePrinciplesLexically({
      currentInstruction: 'alpha beta gamma',
      candidates: [toolLess],
    }, {
      // Disable lex contribution via huge lexNormCap to verify wKw' = 0.375 exactly.
      lexNormCap: 1e9,
    });
    expect(kwOnly.scores.get('act-1')).toBeCloseTo(0.375, 6);

    const fullHit = scorePrinciplesLexically({
      currentInstruction: 'alpha beta',
      candidates: [toolLess],
    }, {
      // Low lexNormCap so lex === 1.0 and kw === 1.0 -> total === 1.0.
      lexNormCap: 0.1,
    });
    expect(fullHit.scores.get('act-1')).toBeCloseTo(1.0, 6);
  });

  it('does not use min-max normalization so a single accidental common hit stays below 0.14', () => {
    const corpus = [
      makePrinciple(1, {
        text: '数据库表结构迁移索引事务隔离连接池复制备份恢复校验规范设计策略执行流程细节记录说明手册',
        triggerPattern: 'tool:psql',
      }),
      makePrinciple(2, {
        text: '前端渲染组件状态路由布局表单弹窗动画主题字号间距色彩无障碍测试方案规范手册',
        triggerPattern: 'tool:storybook',
      }),
      makePrinciple(3, {
        text: '部署容器集群镜像探针扩缩容灰度发布回滚日志监控告警规范手册',
        triggerPattern: 'tool:kubectl',
      }),
    ];
    // Shares only a single generic 2-gram ("规范") present across ALL 3 principles -> low IDF, no min-max boost.
    const result = scorePrinciplesLexically({
      currentInstruction: '随便聊聊规范这个词而已完全无关的其他话题',
      candidates: corpus,
    });
    for (const score of result.scores.values()) {
      expect(score).toBeLessThan(DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold);
    }
  });

  it('excludes generic tools from tool(p) matching', () => {
    const pGeneric = makePrinciple(1, {
      text: 'alpha beta gamma xyzabc',
      triggerPattern: 'tool:read,write,edit,exec,bash,sh,grep,glob,ls,find,search,run_command',
    });
    const pSpecific = makePrinciple(2, {
      text: 'delta epsilon zeta pqrstu',
      triggerPattern: 'tool:kubectl',
    });
    const result = scorePrinciplesLexically({
      currentInstruction: 'completely unrelated prompt',
      candidates: [pGeneric, pSpecific],
      recentToolNames: ['read', 'bash', 'grep', 'run_command', 'kubectl'],
    });
    expect(result.scores.get('act-1')).toBe(0);
    expect(result.scores.get('act-2')).toBeCloseTo(DEFAULT_LEXICAL_SCORING_CONFIG.wTool, 6);
  });

  it('caps qualified non-alwaysOn scores to maxDynamicItems and excludes alwaysOn ids', () => {
    const corpus = Array.from({ length: 8 }, (_, i) => makePrinciple(i + 1, {
      text: `alpha beta shared rule ${i + 1}`,
      triggerPattern: 'kw:alpha,beta',
    }));
    const alwaysOn = new Set([corpus[0]!.principleId]);
    const result = scorePrinciplesLexically({
      currentInstruction: 'alpha beta',
      candidates: corpus,
      alwaysOnPrincipleIds: alwaysOn,
    }, {
      maxDynamicItems: 5,
    });
    expect(result.scores.has('act-1')).toBe(false);
    const qualified = [...result.scores.entries()].filter(([, score]) => score >= 0.14);
    expect(qualified).toHaveLength(5);
    expect(qualified.map(([id]) => id)).toEqual(['act-2', 'act-3', 'act-4', 'act-5', 'act-6']);
    expect(result.scores.get('act-7')).toBe(0);
    expect(result.scores.get('act-8')).toBe(0);
  });

  it('keeps LexicalContinuationTracker idempotent on duplicate (sessionKey, runId) retries and enforces LRU bound', () => {
    const tracker = getDefaultLexicalContinuationTracker();
    tracker.record({
      workspaceDir: '/ws',
      sessionId: 's1',
      runId: 'r1',
      dynamicActivationIds: ['act-1', 'act-2'],
      nextContinuationDepth: 0,
    });
    tracker.record({
      workspaceDir: '/ws',
      sessionId: 's1',
      runId: 'r2',
      dynamicActivationIds: ['act-1', 'act-2'],
      nextContinuationDepth: 1,
    });
    // Retry of r2 must see pre-r2 depth (0) and must not advance depth to 2.
    expect(tracker.get({ workspaceDir: '/ws', sessionId: 's1', runId: 'r2' })?.continuationDepth).toBe(0);
    tracker.record({
      workspaceDir: '/ws',
      sessionId: 's1',
      runId: 'r2',
      dynamicActivationIds: ['act-3'],
      nextContinuationDepth: 2,
    });
    expect(tracker.get({ workspaceDir: '/ws', sessionId: 's1', runId: 'r2' })).toMatchObject({
      lastDynamicIds: ['act-1', 'act-2'], continuationDepth: 0,
    });
    expect(tracker.get({ workspaceDir: '/ws', sessionId: 's1', runId: 'r3' })).toMatchObject({
      lastDynamicIds: ['act-3'], continuationDepth: 1,
    });

    const bounded = new LexicalContinuationTracker(128);
    for (let i = 0; i < 150; i += 1) {
      bounded.record({
        workspaceDir: '/ws',
        sessionId: `sess-${i}`,
        runId: `run-${i}`,
        dynamicActivationIds: ['act-1'],
        nextContinuationDepth: 0,
      });
    }
    expect(bounded.size).toBe(128);
    expect(bounded.get({ workspaceDir: '/ws', sessionId: 'sess-0' })).toBeUndefined();
    expect(bounded.get({ workspaceDir: '/ws', sessionId: 'sess-149' })).toBeDefined();
  });

  it('stays under 5ms P99 for both N=33 and N=500 corpora', () => {
    const measureP99 = (corpus: ActivatedPrinciple[], prompt: string): number => {
      // Warm up both corpus sizes before measuring the steady-state hot path.
      for (let i = 0; i < 100; i += 1) {
        scorePrinciplesLexically({ currentInstruction: prompt, candidates: corpus, recentToolNames: ['custom_tool_3'] });
      }
      const durations: number[] = [];
      // 80 samples made P99 equal to the maximum, not a meaningful tail distribution.
      for (let i = 0; i < 1000; i += 1) {
        const start = performance.now();
        scorePrinciplesLexically({ currentInstruction: prompt, candidates: corpus, recentToolNames: ['custom_tool_3'] });
        durations.push(performance.now() - start);
      }
      durations.sort((a, b) => a - b);
      return durations[Math.ceil(durations.length * 0.99) - 1]!;
    };

    const p99At33 = measureP99(buildRealisticCorpus33(), '请帮我检查数据库迁移脚本并确认回滚方案');
    const p99At500 = measureP99(buildSyntheticCorpus(500), 'check term_3_0 term_3_1 domain_3 rollback safety latency');
    expect(p99At33).toBeLessThan(5);
    expect(p99At500).toBeLessThan(5);
  });

  it('enforces maxDynamicItems even when relevanceThreshold is 0', () => {
    const corpus = Array.from({ length: 8 }, (_, i) => makePrinciple(i + 1, {
      text: `alpha beta shared rule ${i + 1}`,
      triggerPattern: 'kw:alpha,beta',
    }));
    const result = scorePrinciplesLexically({
      currentInstruction: 'alpha beta',
      candidates: corpus,
    }, {
      relevanceThreshold: 0,
      maxDynamicItems: 3,
    });
    expect(result.scores.size).toBe(3);
    const tiered = selectPromptDirectivesByTier({
      candidates: corpus,
      budgetChars: 10000,
      baseChars: 50,
      blockCharsByActivationId: new Map(corpus.map((p) => [p.activationId, 50])),
      relevanceScores: result.scores,
      relevanceThreshold: 0,
      alwaysOnPrincipleIds: new Set(),
      passthroughMaxItems: 0,
    });
    expect(tiered.included).toHaveLength(3);
    expect(tiered.withheld.every((w) => w.reason === 'unscored_while_scored_active')).toBe(true);
  });

  it('scales short-continuation inherit score above an elevated relevanceThreshold', () => {
    const corpus = [
      makePrinciple(1, { text: 'database migration safety rule', triggerPattern: 'kw:migration' }),
      makePrinciple(2, { text: 'unrelated styling rule', triggerPattern: 'kw:css' }),
    ];
    const result = scorePrinciplesLexically({
      currentInstruction: '继续',
      candidates: corpus,
      previousDynamicActivationIds: ['act-1'],
      consecutiveContinuationDepth: 0,
    }, {
      relevanceThreshold: 0.4,
    });
    expect(result.inheritedContinuation).toBe(true);
    expect(result.scores.get('act-1')).toBeGreaterThanOrEqual(0.4);
    const tiered = selectPromptDirectivesByTier({
      candidates: corpus,
      budgetChars: 10000,
      baseChars: 50,
      blockCharsByActivationId: new Map(corpus.map((p) => [p.activationId, 50])),
      relevanceScores: result.scores,
      relevanceThreshold: 0.4,
      alwaysOnPrincipleIds: new Set(),
      passthroughMaxItems: 0,
    });
    expect(tiered.included.map((p) => p.activationId)).toEqual(['act-1']);
  });

  it('refreshes tokenization when the same activation changes, including applicability fallback', () => {
    const withText = (text: string, applicability: string[]) => makePrinciple(1, { text, triggerPattern: '', applicability });
    const score = (p: ActivatedPrinciple) => scorePrinciplesLexically({ currentInstruction: 'migration',
      candidates: [p] }).scores.get(p.activationId);
    expect(score(withText('red', ['migration']))).toBeGreaterThan(0);
    expect(score(withText('red', ['typography']))).toBe(0);
    expect(score(withText('migration', ['typography']))).toBeGreaterThan(0);
  });

  it('keeps over-budget scored winners withheld instead of filling with rejected candidates at threshold zero', () => {
    const corpus = Array.from({ length: 7 }, (_, i) => makePrinciple(i + 1, { text: 'alpha', triggerPattern: 'kw:alpha' }));
    const protectedIds = new Set([corpus[6]!.principleId]);
    const result = scorePrinciplesLexically({ currentInstruction: 'alpha', candidates: corpus, alwaysOnPrincipleIds: protectedIds },
      { relevanceThreshold: 0, maxDynamicItems: 2 });
    const plan = selectPromptDirectivesByTier({ candidates: corpus, budgetChars: 100, baseChars: 10,
      blockCharsByActivationId: new Map(corpus.map((p, i) => [p.activationId, i < 2 ? 110 : 10] as const)),
      relevanceScores: result.scores, completeScoreSet: true, relevanceThreshold: 0, alwaysOnPrincipleIds: protectedIds, passthroughMaxItems: 5 });
    expect(plan.included.map(p => p.principleId)).toEqual([corpus[6]!.principleId]);
    expect(plan.withheld).toHaveLength(6);
  });

  it('respects a reduced cap when inheriting at a high threshold', () => {
    const corpus = Array.from({ length: 5 }, (_, i) => makePrinciple(i + 1, { text: 'alpha', triggerPattern: 'kw:alpha' }));
    const result = scorePrinciplesLexically({ currentInstruction: '继续', candidates: corpus,
      previousDynamicActivationIds: corpus.slice(0, 3).map(p => p.activationId), consecutiveContinuationDepth: 2 },
      { relevanceThreshold: 0.7, maxDynamicItems: 2 });
    const plan = selectPromptDirectivesByTier({ candidates: corpus, budgetChars: 100, baseChars: 10,
      blockCharsByActivationId: new Map(corpus.map(p => [p.activationId, 10])), relevanceScores: result.scores,
      completeScoreSet: true, relevanceThreshold: 0.7 });
    expect(result.nextContinuationDepth).toBe(3);
    expect(plan.included.map(p => p.activationId)).toEqual(['act-1','act-2']);
    const fourth = scorePrinciplesLexically({ currentInstruction: '继续', candidates: corpus,
      previousDynamicActivationIds: ['act-1','act-2'], consecutiveContinuationDepth: 3 }, { relevanceThreshold: 0.7, maxDynamicItems: 2 });
    expect(fourth.inheritedContinuation).toBe(false);
  });

  it('uses independent disposable SQLite rows across long- and short-lived hosts, without replay increments', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-lexical-cont-'));
    try {
      const a = new LexicalContinuationTracker();
      const b = new LexicalContinuationTracker();
      const write = (tracker: LexicalContinuationTracker, hostKind: string, sessionId: string, runId: string, id: string, depth: number) =>
        tracker.record({ workspaceDir, hostKind, sessionId, runId, dynamicActivationIds: [id], nextContinuationDepth: depth });
      write(a, 'codex', 'same', 'r1', 'x', 0);
      write(b, 'codex', 'other', 'r1', 'y', 0);
      write(b, 'openclaw', 'same', 'r1', 'z', 0);
      write(a, 'codex', 'same', 'r2', 'x', 1);
      write(b, 'codex', 'same', 'r2', 'latest-rescore', 2);
      expect(b.get({ workspaceDir, sessionId: 'same', runId: 'r2', hostKind: 'codex' })).toMatchObject({ lastDynamicIds: ['x'], continuationDepth: 0 });
      expect(b.get({ workspaceDir, sessionId: 'same', runId: 'r3', hostKind: 'codex' })).toMatchObject({ lastDynamicIds: ['latest-rescore'], continuationDepth: 1 });
      expect(a.get({ workspaceDir, sessionId: 'other', runId: 'r2', hostKind: 'codex' })?.lastDynamicIds).toEqual(['y']);
      expect(a.get({ workspaceDir, sessionId: 'same', runId: 'r2', hostKind: 'openclaw' })?.lastDynamicIds).toEqual(['z']);
      expect(fs.existsSync(path.join(workspaceDir, '.pd', 'lexical-continuation-state.json'))).toBe(false);
    } finally { fs.rmSync(workspaceDir, { recursive: true, force: true }); }
  });
});
