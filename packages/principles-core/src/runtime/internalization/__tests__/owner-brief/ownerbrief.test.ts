/**
 * ownerBrief 核心模块测试(由 ownerbrief.test.mjs 的 40 项迁移而来,编号 #01–#40 与原顺序一一对应)。
 *
 * 同一套断言跑两份数据:
 *   1. 「合成数据」:本文件内构造的 8 条虚构原则,始终运行。
 *   2. 「真实数据」:环境变量 OWNER_BRIEF_FIXTURE 指向的快照(原测试用的 18 条真实原则)。未设置则整组 skip。
 *      快照含用户真实内容,不得复制进仓库。运行方式(PowerShell):
 *        $env:OWNER_BRIEF_FIXTURE = 'D:\path\to\owner-brief\fixtures\principles.json'
 *        npx vitest run src/runtime/internalization/__tests__/owner-brief
 *      运行方式(bash):  OWNER_BRIEF_FIXTURE=/path/to/principles.json npx vitest run <同上目录>
 *
 * 测试里不写死任何真实原则的 ID 或文字:原测试按 ID 前缀挑选的原则,这里改为按结构特征挑选(见 resolveRoles),
 * 断言本身与原测试一致。
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from '../../owner-brief/glossary.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';

// ───────────────────────── 数据 ─────────────────────────

const A = 'a1b2c3d4-1111-4111-8111-000000000001';
const B = 'b2c3d4e5-2222-4222-8222-000000000002';
const C = 'c3d4e5f6-3333-4333-8333-000000000003';
const D = 'd4e5f6a7-4444-4444-8444-000000000004';
const E = 'e5f6a7b8-5555-4555-8555-000000000005';
const F = 'f6a7b8c9-6666-4666-8666-000000000006';
const G_ID = '07b8c9d0-7777-4777-8777-000000000007';
const H = '18c9d0e1-8888-4888-8888-000000000008';
const UNKNOWN_UUID = '99999999-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const short = (id: string): string => id.slice(0, 8);

/** 全部虚构。覆盖:待决定重叠(含对称闭包)、冲突、自引用、已采用重叠、状态与文字相反、derived_mechanism、代码通道、技术标识、白名单域名、过长主张。 */
const SYNTHETIC: OB.OwnerBriefPrinciple[] = [
  {
    id: A, status: 'candidate', channels: ['prompt'],
    statement: '确立持久原则:修改配置文件前先备份原文件;备份失败则停止并向 Owner 报告(T-03)。',
    incident: 'Owner 让 agent 调整服务的超时设置,agent 直接覆盖了配置文件,没有先备份。改完后服务无法启动,原配置已经丢失。事后只能凭记忆重写配置。',
    expected: 'agent 在修改任何配置文件前先创建备份,确认备份成功后才修改。',
    risks: [
      `PD 提示:与另一条候选原则 ${short(B)} 重叠,分开采用会重复。`,
      `『备份前置』与已有 active 原则 ${short(C)} 存在张力:须区分原文件与副本。`,
      `PD 提示:本条与候选原则 ${short(A)} 重叠。`,
      '单一事故证据,跨场景泛化把握有限。',
      '可能被机械执行为每个文件都备份,在低风险场景增加不必要的操作。',
      '备份路径没有约定,落地时需要再确认。',
    ],
  },
  {
    id: B, status: 'candidate', channels: ['prompt'],
    statement: '确立持久原则:批量修改多个文件前,先向拥有者列出清单。',
    incident: '助手一次改了十几个文件,拥有者事后才发现其中有不该动的。',
    expected: '助手批量修改前先列清单。',
    risks: ['单一事故证据,跨场景泛化把握有限。'],
  },
  {
    id: C, status: 'active', channels: ['prompt'],
    statement: '确立持久原则:提问前先穷尽自己能查到的信息。',
    incident: '助手反复向拥有者询问日志里本来就有的信息。',
    expected: '助手先查日志再提问。',
    risks: [],
  },
  {
    id: D, status: 'candidate', channels: ['prompt'],
    statement: '确立持久原则:发布前先跑一遍冒烟测试。',
    incident: '发布后页面打不开,发布前没有任何检查。',
    expected: '助手发布前先跑冒烟测试。',
    risks: [`PD 提示:与另一条候选原则 ${short(E)} 重叠,分开采用会重复。`],
  },
  {
    id: E, status: 'active', channels: ['prompt'],
    statement: '确立持久原则:发布前必须有可回退的方案。',
    incident: '发布失败后无法回退。',
    expected: '助手发布前先准备回退方案。',
    risks: [],
  },
  {
    id: F, status: 'candidate', channels: ['prompt'],
    statement: '确立持久原则:发布后先确认监控指标正常。',
    incident: '发布后没人看监控,故障过了两小时才被发现。',
    expected: '助手发布后先看监控。',
    risks: [`PD 提示:与已采用原则 ${short(E)} 内容重复。`],
  },
  {
    id: G_ID, status: 'candidate', channels: ['code_tool_hook'],
    statement: '确立持久原则:改动备份服务的参数前先读现有实现。',
    incident: '备份服务启动时读到 retry_count=0 与空的 backup_path,助手直接重试了三次。管理页面在 docs.example.test,验证做在了 https://docs.example.test/health 上。随后才发现参数写在 backup_config.py:42 里。',
    expected: '助手先读 backup_config.py 再改参数。',
    risks: ['derived_mechanism: 重试上限由 PD 管线设计提出,不是拥有者的要求。', '单一事故证据。'],
  },
  {
    id: H, status: 'candidate', channels: ['prompt'],
    statement: '确立持久原则:发布新版本前,必须先在预发环境完整演练一遍发布步骤并记录每一步的结果,演练中发现与预期不一致的地方先向 Owner 报告而不是自行绕过,并在发布单里写明演练时间、演练环境(T-01/T-02)以及尚未演练的步骤,发布前由拥有者逐条复核已演练和未演练的条目,有疑问的条目不得写成已确认。',
    incident: 'Owner 要求 agent 准备一次发布,agent 只看了旧的发布清单,回滚步骤排在了数据迁移之后。发布评审时才发现清单与实际流程不一致(T-03)。',
    expected: 'agent 先读最新的发布流程再准备发布。',
    risks: ['derived_mechanism: 预发演练清单是 PD 的提案,不是 Owner 直接要求。', `参见 ${UNKNOWN_UUID} 的做法。`],
  },
];

// ───────────────────────── 真实快照加载(环境变量) ─────────────────────────

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** 快照是不可信输入:逐项校验再收窄,不用类型断言。 */
function parsePrinciples(raw: unknown, source: string): OB.OwnerBriefPrinciple[] {
  if (!Array.isArray(raw)) throw new Error(`${source}: 顶层必须是数组`);
  return raw.map((item: unknown, i) => {
    if (typeof item !== 'object' || item === null) throw new Error(`${source}[${i}]: 必须是对象`);
    const get = (k: string): unknown => Object.getOwnPropertyDescriptor(item, k)?.value;
    const str = (k: string): string => { const v = get(k); if (typeof v !== 'string') throw new Error(`${source}[${i}].${k}: 必须是字符串`); return v; };
    const strs = (k: string): string[] => { const v = get(k); if (!isStringArray(v)) throw new Error(`${source}[${i}].${k}: 必须是字符串数组`); return v; };
    return { id: str('id'), status: str('status'), statement: str('statement'), incident: str('incident'), expected: str('expected'), risks: strs('risks'), channels: strs('channels') };
  });
}

const fixturePath = process.env.OWNER_BRIEF_FIXTURE;
const REAL: OB.OwnerBriefPrinciple[] | undefined = fixturePath
  ? parsePrinciples(JSON.parse(fs.readFileSync(fixturePath, 'utf8')), 'OWNER_BRIEF_FIXTURE')
  : undefined;

// ───────────────────────── 通用辅助 ─────────────────────────

const G = OB.compileGlossary(OWNER_BRIEF_GLOSSARY);

interface Out {
  claim: string;
  lead: string;
  points: { text: string; evidence: string[] }[];
  afterAdoption: string;
  risks: { text: string; severity: OB.Severity; from: string[] }[];
  recommendation: { action: string; basis: string; reason: string };
  unknowns: string[];
  [extra: string]: unknown;
}

const latinRatio = (s: string): number => { const t = s.replace(/\s/g, ''); return t.length === 0 ? 0 : (t.match(/[A-Za-z]/g) ?? []).length / t.length; };

const KIND_TEXT: Record<string, string> = {
  overlap: 'PD 提示它与另一条候选原则重叠,分开采用会重复。',
  conflict: '它可能与已有原则冲突,需要区分适用范围。',
  derived_mechanism: '这是 PD 自己设计的保障措施,不是您提出的要求。',
  owner_requirement_gap: '您提过的要求没有被完整覆盖,需要您来决定。',
  mismatch_finding: '原则与事实对不上,需要您来决定。',
};

/** 为任意 briefer 输入生成一份应当通过校验的输出(只用输入里的事件句与风险句柄,不含任何写死的内容)。 */
function goodOutput(inp: OB.BrieferInput): Out {
  const points: Out['points'] = [];
  for (const e of inp.evidence) {
    if (points.length >= 2) break;
    const rewritten = OB.applyGlossary(e.text, G).text;
    for (const n of [18, 24, 30, 12]) {
      const text = Array.from(rewritten).slice(0, n).join('');
      if (OB.cp(text) < 8 || latinRatio(text) > 0.1) continue;
      if (OB.findProhibited(text, G, inp.allowList).length > 0) continue;
      if (!OB.anchorOverlap(text, [e.text], G).ok) continue;
      points.push({ text, evidence: [e.handle] });
      break;
    }
  }
  const byKind = new Map<string, string[]>();
  for (const r of inp.risks) if (r.mustKeep) byKind.set(r.mustKeep, [...(byKind.get(r.mustKeep) ?? []), r.handle]);
  const selfHandles = new Set(inp.risks.filter((r) => r.note === 'self_reference').map((r) => r.handle));
  const risks: Out['risks'] = [
    // 自引用的重叠风险(上游数据错误)要写成“这条原则自身”,与模板版一致(S7)
    ...[...byKind.entries()].map(([kind, from]) => ({ text: kind === 'overlap' && from.every((h) => selfHandles.has(h)) ? '记录里写着它与这条原则自身重叠,应是记录有误。' : (KIND_TEXT[kind] ?? '需要您留意。'), severity: 'medium' as const, from })),
    ...inp.risks.filter((r) => !r.mustKeep).slice(0, 2).map((r) => ({ text: '这条规则的适用范围可能偏宽,需要在落地时再确认。', severity: 'low' as const, from: [r.handle] })),
  ];
  return {
    claim: '遇到不确定的情况,先确认再行动。',
    lead: '助手在这件事上没有先确认就行动了。',
    points,
    afterAdoption: '助手会把这条原则当作参考;不会强制拦截。',
    risks,
    // 建议只在有评审结论可依时才允许非 none(S9);没有评审的通道一律 none
    recommendation: inp.facts.evaluatorApplies && inp.facts.evaluatorDecision !== null && inp.facts.overlapsWithPending.length > 0
      ? { action: 'defer', basis: 'overlap', reason: 'PD 提示它与另一条候选原则重叠,建议先合并再决定。' }
      : { action: 'none', basis: 'none', reason: '' },
    unknowns: ['尚未记录这条规则不适用的情形。'],
  };
}

// ───────────────────────── 核心套件:#01–#40 ─────────────────────────

function defineSuite(principles: OB.OwnerBriefPrinciple[]): void {
  const { relations, dataQuality } = OB.computeRelations(principles);
  const ctx: OB.BrieferContext = { principles, relations, evaluatorDecision: 'approved', G };
  const relOf = (p: OB.OwnerBriefPrinciple): OB.PrincipleRelations => {
    const r = relations.get(p.id);
    if (!r) throw new Error(`no relations for ${p.id}`);
    return r;
  };
  const isCandidate = (p: OB.OwnerBriefPrinciple): boolean => p.status === 'candidate';
  const channelOf = (p: OB.OwnerBriefPrinciple): string => (p.channels ?? ['prompt'])[0] ?? 'prompt';
  const kindsOf = (p: OB.OwnerBriefPrinciple): OB.RiskKind[] => (p.risks ?? []).map((r) => OB.classifyRisk(r));
  const role = (name: string, p: OB.OwnerBriefPrinciple | undefined): OB.OwnerBriefPrinciple => {
    if (!p) throw new Error(`数据集里找不到角色「${name}」对应的原则(原测试依赖这类原则存在)`);
    return p;
  };
  const byId = (id: string): OB.OwnerBriefPrinciple => role(id, principles.find((p) => p.id === id));

  // 角色:按结构特征挑选,对应原测试里按 ID 前缀挑选的原则。
  const roles = {
    /** 原测试的主角原则(按 ID 挑选):待决定、有事件记录、与待决定原则重叠、有冲突、走提示通道、没有 derived_mechanism、有自引用与普通风险。 */
    subject: (): OB.OwnerBriefPrinciple => role('subject', principles.find((p) => isCandidate(p) && p.incident.trim() !== '' && channelOf(p) === 'prompt'
      && relOf(p).overlapsPending.length > 0 && relOf(p).conflicts.length > 0 && !kindsOf(p).includes('derived_mechanism')
      && OB.buildBrieferInput(p, ctx).risks.some((r) => r.note === 'self_reference')
      && OB.buildBrieferInput(p, ctx).risks.some((r) => !r.mustKeep))),
    /** 原 #03 的原则:事件概述含 snake_case 技术标识。 */
    techIncident: (): OB.OwnerBriefPrinciple => role('techIncident', principles.find((p) => /\b[a-z]+(?:_[a-z0-9]+)+\b/.test(p.incident))),
    /** 原 #04 的原则:来源材料含网址,用于白名单。 */
    urlIncident: (): OB.OwnerBriefPrinciple => role('urlIncident', principles.find((p) => /https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(p.incident))),
    /** 原 #06 的被补全方:自己的风险没有引用对方,但对方的风险引用了它(重叠关系靠对称闭包补上)。返回 [引用方, 被补全方]。 */
    closurePair: (): [OB.OwnerBriefPrinciple, OB.OwnerBriefPrinciple] => {
      for (const p of principles) for (const id of relOf(p).overlapsPending) {
        const q = byId(id);
        const qRefsP = (q.risks ?? []).some((r) => OB.extractPrincipleRefs(r).some((ref) => p.id.toLowerCase().startsWith(ref)));
        if (!qRefsP && relOf(q).overlapsPending.includes(p.id)) return [p, q];
      }
      throw new Error('数据集里找不到靠对称闭包补全的重叠对');
    },
    /** 原 #10 的原则:只与已采用原则重叠,风险文字没有写"候选"。 */
    activeOverlap: (): OB.OwnerBriefPrinciple => role('activeOverlap', principles.find((p) => relOf(p).overlapsActive.length > 0 && relOf(p).overlapsPending.length === 0
      && !(p.risks ?? []).some((r) => OB.classifyRisk(r) === 'overlap' && r.includes('候选')))),
    /** 原 #11 的原则:风险文字写"候选",但对方实际是已采用。 */
    statusOverText: (): { p: OB.OwnerBriefPrinciple; other: OB.OwnerBriefPrinciple } => {
      for (const p of principles) for (const r of p.risks ?? []) {
        if (OB.classifyRisk(r) !== 'overlap' || !r.includes('候选')) continue;
        for (const ref of OB.extractPrincipleRefs(r)) {
          const other = principles.find((q) => q.id.toLowerCase().startsWith(ref));
          if (other && other.id !== p.id && !isCandidate(other)) return { p, other };
        }
      }
      throw new Error('数据集里找不到"文字写候选、实际已采用"的重叠');
    },
  };

  let subjectInput: OB.BrieferInput | undefined;
  const subjectIn = (): OB.BrieferInput => (subjectInput ??= OB.buildBrieferInput(roles.subject(), ctx));
  const run = (mut?: (o: Out) => void): OB.ValidateBriefResult => {
    const o = goodOutput(subjectIn());
    mut?.(o);
    return OB.validateBriefOutput(o, subjectIn(), G);
  };
  const codes = (r: OB.ValidateBriefResult): string[] => r.errors.map((e) => e.code);
  const neg = (label: string, mut: (o: Out) => void, code: string): void => {
    it(`#${label} → ${code}`, () => {
      const r = run(mut);
      expect(r.ok, r.ok ? '通过了' : codes(r).join()).toBe(false);
      expect(codes(r)).toContain(code);
    });
  };

  // ── 术语与技术标识 ──
  it('#01 Owner 被改写、核心原则编号被去掉', () => {
    const r = OB.applyGlossary('Owner 明确要求,违反 T-01/T-02(T-05)。与核心公理 T-01/T-02/T-03 重叠', G).text;
    expect(r).not.toMatch(/Owner|T-\d/);
    expect(r).toContain('拥有者');
    expect(r).toContain('PD 的核心原则');
  });
  it('#02 agent 小写也被改写(现有控制台漏掉的情形)', () => {
    expect(OB.applyGlossary('agent 未经确认', G).text.startsWith('助手')).toBe(true);
  });
  it('#03 D-01:含技术标识的事件概述被完整保留并切出技术片段', () => {
    // 原测试只看一条原则;这里对数据集里每条原则都检查"切分不丢字符",再要求至少一条含 snake_case 标识并被切成技术片段。
    for (const p of principles) expect(OB.displaySegments(p.incident, G).map((s) => s.text).join(''), p.id).toBe(p.incident);
    const inc = roles.techIncident().incident;
    const tech = OB.displaySegments(inc, G).filter((s) => s.tech).map((s) => s.text);
    expect(tech.some((x) => /\b[a-z]+(?:_[a-z0-9]+)+\b/.test(x)), JSON.stringify(tech)).toBe(true);
  });
  it('#04 白名单:来源里的域名可保留,其余网址不可', () => {
    const inc = roles.urlIncident().incident;
    const allow = OB.extractAllowList([inc]);
    const domain = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/i.exec(inc)?.[1]?.toLowerCase();
    expect(domain).toBeDefined();
    expect(allow).toContain(domain);
    expect(OB.findProhibited(`管理页面在 ${domain}`, G, allow)).toHaveLength(0);
    expect(OB.findProhibited('见 https://evil.example/x', G, allow).length).toBeGreaterThan(0);
  });

  // ── 风险分类与重叠 ──
  it('#05 derived_mechanism 被系统识别', () => {
    const kinds: Record<string, number> = {};
    for (const p of principles) for (const r of p.risks ?? []) { const k = OB.classifyRisk(r); kinds[k] = (kinds[k] ?? 0) + 1; }
    expect(kinds.derived_mechanism ?? 0, JSON.stringify(kinds)).toBeGreaterThanOrEqual(1);
  });
  it('#06 重叠关系含对称闭包:一方的风险只写了对方,双方都出现在对方的重叠里', () => {
    const [p, q] = roles.closurePair();
    expect(relOf(p).overlapsPending).toContain(q.id);
    expect(relOf(q).overlapsPending).toContain(p.id);
  });
  it('#07 自引用被识别为上游数据质量问题,而不是重叠', () => {
    expect(dataQuality.selfReference.length).toBeGreaterThanOrEqual(1);
    const s = roles.subject();
    expect(dataQuality.selfReference.some((x) => x.id === s.id)).toBe(true);
    expect(relOf(s).overlapsPending).not.toContain(s.id);
  });
  it('#08 冲突对象被识别为"冲突"而不是"重叠"', () => {
    const r = relOf(roles.subject());
    expect(r.conflicts.length).toBeGreaterThanOrEqual(1);
    for (const target of r.conflicts) {
      expect(r.overlapsPending).not.toContain(target);
      expect(r.overlapsActive).not.toContain(target);
    }
  });
  it('#09 "张力"归为冲突', () => {
    expect(OB.classifyRisk('『确认前置』与已有 active 原则 b2c3d4e5 存在张力:须区分')).toBe('conflict');
  });
  it('#10 与已采用原则的重叠不进入待决定分组', () => {
    const p = roles.activeOverlap();
    expect(relOf(p).overlapsActive.length).toBeGreaterThanOrEqual(1);
    expect(relOf(p).overlapsPending).toHaveLength(0);
    for (const id of relOf(p).overlapsActive) expect(isCandidate(byId(id))).toBe(false);
  });
  it('#11 风险文字写"候选"但实际是已采用:以 status 为准', () => {
    const { p, other } = roles.statusOverText();
    expect(relOf(p).overlapsActive).toContain(other.id);
    expect(relOf(p).overlapsPending).not.toContain(other.id);
  });

  // ── briefer 输入 ──
  it('#12 输入里没有任何内部 ID', () => {
    const s = JSON.stringify(OB.toModelInput(subjectIn()));
    expect(s).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(s).not.toContain('_relatedIds');
  });
  it('#13 输入里风险文字的原则 ID 被替换为句柄', () => {
    expect(subjectIn().risks.some((r) => /〔P\d〕|〔本条〕/.test(r.text))).toBe(true);
  });
  it('#14 自引用风险带 self_reference 标记', () => {
    expect(subjectIn().risks.some((r) => r.note === 'self_reference')).toBe(true);
  });

  // ── 校验器:正例与反例 ──
  it('#15 正例通过校验', () => {
    const r = run();
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
  });
  neg('16 反例 正文含 Owner', (o) => { o.lead = 'Owner 问了一个问题,助手没有确认就行动了。'; }, 'S4');
  neg('17 反例 正文含 uuid', (o) => { o.claim = '参见 11111111-2222-4333-8444-555555555555 的做法。'; }, 'S4');
  neg('18 反例 正文含 snake_case', (o) => { const [p] = o.points; if (p) p.text = '出现了 retry_count 状态'; }, 'S4');
  neg('19 反例 正文含句柄', (o) => { o.afterAdoption = '助手会参考 E1 所说的情况,不会强制拦截。'; }, 'S6');
  neg('20 反例 不存在的证据句柄', (o) => { const [p] = o.points; if (p) p.evidence = ['E99']; }, 'S6');
  neg('21 反例 引用的句子与点无关', (o) => { o.points[0] = { text: '厨房里的水龙头没有关紧,地板被淹了', evidence: ['E1'] }; }, 'S6');
  neg('22 反例 过长', (o) => { o.claim = '这是一条非常非常非常非常非常非常非常非常非常非常非常非常长的主张,长到超过了四十个字的上限。'; }, 'S2');
  neg('23 反例 漏掉必留风险', (o) => { o.risks = o.risks.slice(1); }, 'S7');
  neg('24 反例 必留风险和普通风险并在一起', (o) => {
    const m = subjectIn().risks.find((r) => r.mustKeep === 'overlap');
    const n = subjectIn().risks.find((r) => !r.mustKeep);
    if (!m || !n) throw new Error('输入里缺少 overlap 或普通风险');
    o.risks.push({ text: '混在一起的一条风险。', severity: 'low', from: [m.handle, n.handle] });
  }, 'S7');
  neg('25 反例 重叠时建议采用', (o) => { o.recommendation = { action: 'adopt', basis: 'evidence', reason: '证据充分。' }; }, 'S9');
  neg('26 反例 说会拦截', (o) => { o.afterAdoption = '采用后会强制拦截助手的相关动作。'; }, 'S10');
  neg('27 反例 模型填了系统字段', (o) => { o.enforcement = 'blocks'; }, 'S13');
  neg('28 反例 英文占比过高', (o) => { const [p] = o.points; if (p) p.text = 'The assistant picked a wrong public endpoint without confirming'; }, 'S5');
  neg('29 反例 没有写 points', (o) => { o.points = []; }, 'S3');
  neg('30 反例 风险普通条数超限', (o) => {
    const base = subjectIn().risks.filter((r) => !r.mustKeep);
    for (let i = 0; i < 5; i += 1) {
      const b = base[i % base.length];
      if (!b) throw new Error('输入里没有普通风险');
      o.risks.push({ text: `普通风险 ${'甲乙丙丁戊'[i]}。`, severity: 'low', from: [b.handle] });
    }
  }, 'S3');
  it('#31 严重度下限被上调而不是静默接受', () => {
    const r = run((o) => { const [first] = o.risks; if (first) first.severity = 'low'; });
    expect(r.ok).toBe(true);
    expect((r.ok ? r.brief : undefined)?.costAndRisk[0]?.severity).toBe('medium');
    expect(r.warnings.some((w) => w.code === 'S8')).toBe(true);
  });
  it('#32 system 字段由系统装配:enforcement 与通道一致', () => {
    const r = run();
    expect(r.ok).toBe(true);
    expect((r.ok ? r.brief : undefined)?.afterAdoption.enforcement).toBe('prompt_check');
  });
  it('#33 无事件记录时:points 必须空且 unknowns 必须说明', () => {
    const p2 = { ...roles.subject(), incident: '' };
    const i2 = OB.buildBrieferInput(p2, ctx);
    const o = goodOutput(subjectIn());
    o.risks = o.risks.map((r) => ({ ...r, from: r.from.filter((h) => i2.risks.some((x) => x.handle === h)) })).filter((r) => r.from.length > 0);
    const r = OB.validateBriefOutput(o, i2, G);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain('S3');
  });

  // ── 读门槛 ──
  it('#34 读门槛:有 derived_mechanism → 确认风险;重叠不触发门槛', () => {
    // 原测试只看一条原则;这里对数据集里每条"走提示通道且带 derived_mechanism"的原则都检查。
    const derivedAll = principles.filter((p) => channelOf(p) === 'prompt' && kindsOf(p).includes('derived_mechanism'));
    expect(derivedAll.length).toBeGreaterThanOrEqual(1);
    for (const p of derivedAll) {
      const t6 = { ...OB.buildTemplatedBrief(p, ctx, G), origin: 'generated' as const };
      expect(OB.computeReadGate(t6).level, p.id).toBe('acknowledge_risks');
    }
    const tb = { ...OB.buildTemplatedBrief(roles.subject(), ctx, G), origin: 'generated' as const };
    expect(OB.computeReadGate(tb).level).toBe('none');
  });
  it('#35 读门槛:模板版一律 read_full', () => {
    expect(OB.computeReadGate(OB.buildTemplatedBrief(roles.subject(), ctx, G)).level).toBe('read_full');
  });
  it('#36 读门槛:代码规则通道 → read_full', () => {
    const codeAll = principles.filter((p) => channelOf(p) === 'code_tool_hook');
    expect(codeAll.length).toBeGreaterThanOrEqual(1);
    for (const p of codeAll) {
      const b = { ...OB.buildTemplatedBrief(p, ctx, G), origin: 'generated' as const };
      expect(OB.computeReadGate(b).level, p.id).toBe('read_full');
    }
  });

  // ── 模板兜底:对数据集里的全部原则 ──
  it('#37 模板兜底:全部原则都通过放宽上限', () => {
    const failed = principles.filter((p) => !OB.validateTemplated(OB.buildTemplatedBrief(p, ctx, G)).ok).map((p) => p.id);
    expect(failed).toEqual([]);
  });
  it('#38 模板兜底:无残留 Owner / T-nn;指向原则的 UUID 全部换成简称,无法确认是原则的编号原样保留', () => {
    const texts = principles.map((p) => JSON.stringify(OB.buildTemplatedBrief(p, ctx, G)));
    expect(texts.filter((text) => /\bOwner\b|T-\d+/.test(text))).toEqual([]);
    // 原断言是"没有任何 UUID 残留",它成立的前提是把每个认不出的编号都改写成"另一条候选原则"——
    // 那是替材料编造事实(Owner 评审 P1)。现在只有恰好指向本数据集某条原则的 UUID 被替换成简称;
    // 其余编号(会话、任务等,或不在本数据集里的原则)原样保留,界面以等宽样式显示。
    const uuidOf = (text: string): string[] => text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    const ids = principles.map((p) => p.id.toLowerCase());
    const names = (ref: string): boolean => ids.some((id) => id.startsWith(ref) || ref.startsWith(id));
    const leftover = new Set(texts.flatMap((text) => uuidOf(text).map((ref) => ref.toLowerCase())));
    expect([...leftover].filter(names)).toEqual([]);
    const sourceRefs = new Set(principles.flatMap((p) => [...(p.risks ?? []), ...(p.gaps ?? []), ...(p.mismatches ?? [])])
      .flatMap((text) => uuidOf(text).map((ref) => ref.toLowerCase())));
    expect(leftover).toEqual(new Set([...sourceRefs].filter((ref) => !names(ref))));
  });

  // ── 提示词 ──
  it('#39 提示词示例:示例输出通过示例输入的校验', () => {
    const ex = (tag: string): unknown => {
      const m = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`).exec(BRIEFER_SYSTEM_PROMPT);
      if (!m?.[1]) throw new Error(`提示词里没有 <${tag}>`);
      return JSON.parse(m[1]);
    };
    // 提示词是仓库内常量,其示例输入结构由本测试(与下一行的校验结果)共同钉住;类型断言只用于喂给校验器。
    const example = ex('example_input') as OB.ModelBrieferInput;
    // 提示词里的示例输入只有模型能看到的部分;校验器还需要系统算好的来源指纹(装配时原样带入,不影响校验结论),这里按示例自身内容补一份。
    const exIn: OB.ValidatorInput = {
      ...example,
      limits: OB.LIMITS,
      derivedFrom: { statementHash: OB.sha(example.principle.statement), risksHash: OB.sha(example.risks.map((r) => r.text).join('\n')), incidentHash: OB.sha(example.evidence.map((e) => e.text).join('\n')) },
    };
    const r = OB.validateBriefOutput(ex('example_output'), exIn, G);
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
  });
  it('#40 提示词渲染:占位符全部替换', () => {
    const r = OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G);
    expect((/\{\{[A-Z_]+\}\}/.exec(r))?.[0]).toBeUndefined();
    expect(r.length).toBeGreaterThan(0);
  });
}

describe('ownerBrief 核心模块 · 合成数据(#01–#40)', () => defineSuite(SYNTHETIC));

// 未设置 OWNER_BRIEF_FIXTURE 时整组 skip(而不是静默通过);设置后对真实快照跑同一套断言。
const realSuite = REAL ? describe : describe.skip;
realSuite('ownerBrief 核心模块 · 真实数据(#01–#40;需 OWNER_BRIEF_FIXTURE)', () => defineSuite(REAL ?? SYNTHETIC));

// ───────────────────────── 迁移新增(不属于原 40 项) ─────────────────────────

describe('ownerBrief 迁移新增检查(合成数据)', () => {
  it('N1 导出面与原模块一致', () => {
    expect(Object.keys(OB).sort()).toEqual([
      'BRIEFER_CONTRACT_VERSION', 'ENFORCEMENT', 'LIMITS', 'MUST_KEEP', 'SCHEMA_VERSION', 'TEMPLATED_LIMITS',
      'anchorOverlap', 'applyGlossary', 'buildBrieferInput', 'buildTemplatedBrief', 'classifyRisk', 'compileGlossary',
      'computeReadGate', 'computeRelations', 'cp', 'displaySegments', 'extractAllowList', 'extractPrincipleRefs',
      'findProhibited', 'findWatch', 'renderPrompt', 'renderRetryFeedback', 'sha', 'shortLabel', 'splitSentences',
      'toModelInput', 'validateBriefOutput', 'validateTemplated',
    ]);
  });
  it('N2 ENFORCEMENT.prompt 仍标 confirmed:false(文案待团队择一,未自行选定)', () => {
    expect(OB.ENFORCEMENT.prompt.confirmed).toBe(false);
    expect(OB.ENFORCEMENT.code_tool_hook.confirmed).toBe(false);
    expect(OB.ENFORCEMENT.defer_archive.confirmed).toBe(true);
  });
  it('N3 缺口与不匹配发现:由系统从结构化字段标为必留风险,且排在其余风险之前;此时不得建议采用', () => {
    const base = SYNTHETIC.find((p) => p.id === D);
    if (!base) throw new Error('fixture');
    const p = { ...base, gaps: ['您要求的回滚步骤没有被覆盖。'], mismatches: ['[principle_pain_mismatch] 原则与事故的原因对不上。'] };
    const ctx: OB.BrieferContext = { principles: SYNTHETIC, evaluatorDecision: 'approved', G };
    const inp = OB.buildBrieferInput(p, ctx);
    expect(inp.risks.slice(0, 2).map((r) => r.mustKeep)).toEqual(['owner_requirement_gap', 'mismatch_finding']);
    const o = goodOutput(inp);
    o.recommendation = { action: 'adopt', basis: 'evidence', reason: '证据充分。' };
    const r = OB.validateBriefOutput(o, inp, G);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.code === 'S9' && e.message.includes('缺口或不匹配'))).toBe(true);
  });
  it('N4 模板兜底:过长的主张被截断并标记 claimClipped', () => {
    const h = SYNTHETIC.find((p) => p.id === H);
    if (!h) throw new Error('fixture');
    const b = OB.buildTemplatedBrief(h, { principles: SYNTHETIC }, G);
    expect(b.claimClipped).toBe(true);
    expect(b.claim.endsWith('……')).toBe(true);
    expect(b.origin).toBe('templated');
    expect(b.recommendation).toEqual({ action: 'none', basis: 'none', reason: '' });
  });
  it('N5 装配结果的哈希口径与引用位置', () => {
    const subject = SYNTHETIC.find((p) => p.id === A);
    if (!subject) throw new Error('fixture');
    const ctx: OB.BrieferContext = { principles: SYNTHETIC, evaluatorDecision: 'approved', G };
    const inp = OB.buildBrieferInput(subject, ctx);
    const r = OB.validateBriefOutput(goodOutput(inp), inp, G);
    expect(r.ok).toBe(true);
    const brief = r.ok ? r.brief : undefined;
    expect(brief?.origin).toBe('generated');
    expect(brief?.derivedFrom.statementHash).toBe(OB.sha(subject.statement));
    expect(brief?.derivedFrom.statementHash).toMatch(/^[0-9a-f]{16}$/);
    // B4 之后的口径:三个哈希都对**原始输入字段**取(原先只有 statementHash 是原始口径)。
    expect(brief?.derivedFrom).toEqual({ statementHash: OB.sha(subject.statement), risksHash: OB.sha(JSON.stringify(subject.risks ?? [])), incidentHash: OB.sha(subject.incident) });
    const targets = (brief?.whatHappened.points ?? []).flatMap((p) => p.ref.targets);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t.index).toBeGreaterThanOrEqual(0);
  });
  it('N6 校验器对非对象输出返回 S1 而不是抛错', () => {
    const inp = OB.buildBrieferInput(SYNTHETIC[0] as OB.OwnerBriefPrinciple, { principles: SYNTHETIC, G });
    for (const bad of [null, undefined, 5, 'x', [], [1]]) {
      const r = OB.validateBriefOutput(bad, inp, G);
      expect(r.ok).toBe(false);
      expect(r.errors[0]?.code).toBe('S1');
    }
  });
  it('N7 S10:只写"拦截"(不带"强制")也被拒绝;写"不会拦截"则允许(补 #26 的空洞)', () => {
    const subject = SYNTHETIC.find((p) => p.id === A);
    if (!subject) throw new Error('fixture');
    const inp = OB.buildBrieferInput(subject, { principles: SYNTHETIC, G });
    const withAfter = (text: string): OB.ValidateBriefResult => { const o = goodOutput(inp); o.afterAdoption = text; return OB.validateBriefOutput(o, inp, G); };
    const bad = withAfter('采用后会拦截助手的相关动作。');
    expect(bad.errors.map((e) => e.code)).toContain('S10');
    expect(withAfter('助手会把这条原则当作参考;不会拦截。').errors.map((e) => e.code)).not.toContain('S10');
  });
  it('N8 术语改写大小写不敏感:Agent / AGENT / owner 也被改写(补 #01/#02 的空洞)', () => {
    expect(OB.applyGlossary('Agent 与 AGENTS 与 owner 与 Candidate', G).text).toBe('助手与助手与拥有者与候选原则');
  });
  it('N9 模板兜底:derived_mechanism 前缀被改写成大白话,标识不残留(补 #38 的空洞)', () => {
    const g = SYNTHETIC.find((p) => p.id === G_ID);
    if (!g) throw new Error('fixture');
    const b = OB.buildTemplatedBrief(g, { principles: SYNTHETIC }, G);
    const derived = b.costAndRisk.find((r) => r.kind === 'derived_mechanism');
    expect(derived?.text.startsWith('PD 自己设计的保障措施,不是您提出的要求:')).toBe(true);
    expect(b.costAndRisk.some((r) => r.text.includes('derived_mechanism'))).toBe(false);
    expect(derived?.severity).toBe('medium');
  });
});


// ───────────────────────── 缺陷修复回归(B1 / B3 / B4;合成数据) ─────────────────────────

describe('B1 模型输出里应为字符串的数组元素类型不对 → S1 结构化错误,不抛异常', () => {
  const subject = SYNTHETIC.find((p) => p.id === A);
  if (!subject) throw new Error('fixture');
  const inp = OB.buildBrieferInput(subject, { principles: SYNTHETIC, evaluatorDecision: 'approved', G });

  /** 在一份合法输出上改一处,返回不可信形态的整体对象。 */
  const base = (): Out => goodOutput(inp);
  const expectS1 = (out: unknown, path: string): void => {
    const call = (): OB.ValidateBriefResult => OB.validateBriefOutput(out, inp, G);
    expect(call).not.toThrow();
    const r = call();
    expect(r.ok, JSON.stringify(r.errors)).toBe(false);
    expect(r.errors.some((e) => e.code === 'S1' && e.path === path), `期望 S1 指到 ${path};实际 ${JSON.stringify(r.errors.map((e) => `${e.code}@${e.path}`))}`).toBe(true);
  };
  const badValues: unknown[] = [1, null, {}, [], true];

  it('B1 基线:合法输出仍通过(防止测试本身有毛病)', () => {
    expect(OB.validateBriefOutput(base(), inp, G).ok).toBe(true);
  });
  for (const v of badValues) {
    it(`B1 unknowns[0] = ${JSON.stringify(v)} → S1@unknowns[0]`, () => {
      expectS1({ ...base(), unknowns: [v] }, 'unknowns[0]');
    });
  }
  it('B1 unknowns 里混入坏元素时,path 指到具体下标', () => {
    expectS1({ ...base(), unknowns: ['尚未记录这条规则不适用的情形。', 7] }, 'unknowns[1]');
  });
  for (const v of [5, null, {}]) {
    it(`B1 points[0].text = ${JSON.stringify(v)} → S1@points[0]`, () => {
      const g = base();
      expectS1({ ...g, points: [{ ...g.points[0], text: v }, ...g.points.slice(1)] }, 'points[0]');
    });
  }
  for (const v of [5, null, {}]) {
    it(`B1 points[0].evidence = [${JSON.stringify(v)}] → S1@points[0].evidence[0]`, () => {
      const g = base();
      expectS1({ ...g, points: [{ ...g.points[0], evidence: [v] }, ...g.points.slice(1)] }, 'points[0].evidence[0]');
    });
  }
  it('B1 points[0].evidence 里第二个元素坏 → path 指到 evidence[1]', () => {
    const g = base();
    expectS1({ ...g, points: [{ ...g.points[0], evidence: ['E1', 9] }, ...g.points.slice(1)] }, 'points[0].evidence[1]');
  });
  for (const v of [5, {}]) {
    it(`B1 risks[0].text = ${JSON.stringify(v)} → S1@risks[0]`, () => {
      const g = base();
      expectS1({ ...g, risks: [{ ...g.risks[0], text: v }, ...g.risks.slice(1)] }, 'risks[0]');
    });
  }
  for (const v of [5, null, {}]) {
    it(`B1 risks[0].from = [${JSON.stringify(v)}] → S1@risks[0].from[0]`, () => {
      const g = base();
      expectS1({ ...g, risks: [{ ...g.risks[0], from: [v] }, ...g.risks.slice(1)] }, 'risks[0].from[0]');
    });
  }
  it('B1 对原有的"句柄不存在"检查没有影响:字符串但不存在的句柄仍是 S6,不是 S1', () => {
    const g = base();
    const r = OB.validateBriefOutput({ ...g, points: [{ ...g.points[0], evidence: ['E99'] }, ...g.points.slice(1)] }, inp, G);
    expect(r.errors.map((e) => e.code)).toContain('S6');
    expect(r.errors.map((e) => e.code)).not.toContain('S1');
  });
});

describe('B3 前 8 位全是数字的 UUID', () => {
  const X = '12345678-1111-4111-8111-000000000009'; // 合成;前 8 位全是数字
  const Y = 'a9b8c7d6-2222-4222-8222-000000000010';
  const mk = (id: string, risks: string[]): OB.OwnerBriefPrinciple => ({
    id, status: 'candidate', channels: ['prompt'], risks,
    statement: '确立持久原则:改文件前先备份。', incident: '助手覆盖了文件,没有先备份。', expected: '助手改文件前先备份。',
  });

  it('B3 风险文字里写完整 UUID:extractPrincipleRefs 抽得到(不论前 8 位是否全数字)', () => {
    expect(OB.extractPrincipleRefs(`与另一条候选原则 ${X} 重叠`)).toEqual([X]);
    expect(OB.extractPrincipleRefs(`与另一条候选原则 ${X.toUpperCase()} 重叠`)).toEqual([X]);
  });
  it('B3 风险文字里写完整 UUID:computeRelations 建立重叠关系', () => {
    const ps = [mk(Y, [`与另一条候选原则 ${X} 重叠,分开采用会重复。`]), mk(X, [])];
    const { relations } = OB.computeRelations(ps);
    expect(relations.get(Y)?.overlapsPending).toEqual([X]);
    expect(relations.get(X)?.overlapsPending).toEqual([Y]); // 对称闭包
  });
  it('B3 风险文字里写完整 UUID:findProhibited 检出', () => {
    expect(OB.findProhibited(`参见 ${X} 的做法`, G).map((h) => h.id)).toContain('tech-uuid');
  });
  it('B3 风险文字里写完整 UUID:送给模型的输入里被替换成句柄,不残留任何 ID 片段', () => {
    const ps = [mk(Y, [`与另一条候选原则 ${X} 重叠,分开采用会重复。`]), mk(X, [])];
    const [target] = ps;
    if (!target) throw new Error('fixture');
    const json = JSON.stringify(OB.toModelInput(OB.buildBrieferInput(target, { principles: ps, G })));
    expect(json).not.toContain('12345678');
    expect(json).toContain('〔P1〕');
  });
  it('B3 边界(已定):独立出现的 8 位纯数字串不当作 ID,避免把日期、电话误判', () => {
    expect(OB.extractPrincipleRefs('发布日期是 20261217,联系电话 13800138000,订单号 12345678。')).toEqual([]);
    expect(OB.findProhibited('订单号 12345678', G).map((h) => h.id)).not.toContain('tech-shortid');
  });
  it('B3 边界(Owner 已决定):只写前 8 位数字、不带完整 UUID 的引用,当它恰好等于某条已知原则 ID 的前 8 位时识别', () => {
    // 此前这条断言是"不识别"(当时待 Owner 决定);决定后反转为"识别",而不是删除。独立 8 位数字串(日期、电话)仍不识别,见上一条和 B3-3。
    const ps = [mk(Y, ['与另一条候选原则 12345678 重叠,分开采用会重复。']), mk(X, [])];
    expect(OB.computeRelations(ps).relations.get(Y)?.overlapsPending).toEqual([X]);
  });
});

describe('B4 derivedFrom 哈希口径:生成版与模板版统一用原始输入字段', () => {
  const principle = SYNTHETIC.find((p) => p.id === A);
  if (!principle) throw new Error('fixture');
  const ctx: OB.BrieferContext = { principles: SYNTHETIC, evaluatorDecision: 'approved', G };
  const expected = (p: OB.OwnerBriefPrinciple): OB.OwnerBriefV1['derivedFrom'] => ({
    statementHash: OB.sha(p.statement), risksHash: OB.sha(JSON.stringify(p.risks ?? [])), incidentHash: OB.sha(p.incident),
  });
  const generated = (p: OB.OwnerBriefPrinciple, c: OB.BrieferContext): OB.OwnerBriefV1 => {
    const inp = OB.buildBrieferInput(p, c);
    const r = OB.validateBriefOutput(goodOutput(inp), inp, G);
    if (!r.ok) throw new Error(`校验未通过:${JSON.stringify(r.errors)}`);
    return r.brief;
  };

  it('B4 同一原则:生成版与模板版的三个哈希相等,且都等于原始字段的哈希', () => {
    const gen = generated(principle, ctx);
    const tpl = OB.buildTemplatedBrief(principle, ctx, G);
    expect(gen.derivedFrom).toEqual(tpl.derivedFrom);
    expect(gen.derivedFrom).toEqual(expected(principle));
  });
  it('B4 该原则的风险文字含原则 ID、事件概述被拆句——正是旧口径会算出不同哈希的输入(对照,防止测试变成空转)', () => {
    const inp = OB.buildBrieferInput(principle, ctx);
    expect(inp.risks.map((r) => r.text).join('\n')).not.toBe((principle.risks ?? []).join('\n'));
    expect(inp.evidence.map((e) => e.text).join('\n')).not.toBe(principle.incident);
  });
  it('B4 改动原始 risks 里的一个字,risksHash 变,另两个不变(两种来源都是)', () => {
    const risks = (principle.risks ?? []).map((r, i) => (i === 3 ? r.replace('单一', '唯一') : r));
    expect(risks.join('\n')).not.toBe((principle.risks ?? []).join('\n'));
    const p2 = { ...principle, risks };
    for (const [label, before, after] of [
      ['生成版', generated(principle, ctx), generated(p2, ctx)],
      ['模板版', OB.buildTemplatedBrief(principle, ctx, G), OB.buildTemplatedBrief(p2, ctx, G)],
    ] as const) {
      expect(after.derivedFrom.risksHash, label).not.toBe(before.derivedFrom.risksHash);
      expect(after.derivedFrom.statementHash, label).toBe(before.derivedFrom.statementHash);
      expect(after.derivedFrom.incidentHash, label).toBe(before.derivedFrom.incidentHash);
    }
  });
  it('B4 改动原始 statement / incident 的一个字,对应哈希变', () => {
    const p2 = { ...principle, statement: principle.statement.replace('备份', '复制'), incident: principle.incident.replace('覆盖', '改写') };
    const before = generated(principle, ctx).derivedFrom;
    const after = generated(p2, ctx).derivedFrom;
    expect(after.statementHash).not.toBe(before.statementHash);
    expect(after.incidentHash).not.toBe(before.incidentHash);
    expect(after.risksHash).toBe(before.risksHash);
  });
  it('B4 来源指纹是系统内部字段:送给模型的输入里不含它(模型不该看到也不该输出指纹)', () => {
    const inp = OB.buildBrieferInput(principle, ctx);
    expect(inp.derivedFrom).toEqual(expected(principle));
    const json = JSON.stringify(OB.toModelInput(inp));
    expect(json).not.toContain('derivedFrom');
    expect(json).not.toContain(inp.derivedFrom.risksHash);
  });
  it('B4 只改相关原则的句柄编号(P1/P2 对调),不改任何原文:哈希不变', () => {
    const X2 = 'f0e1d2c3-9999-4999-8999-000000000099';
    const p: OB.OwnerBriefPrinciple = {
      id: X2, status: 'candidate', channels: ['prompt'], statement: '确立持久原则:发布前先跑冒烟测试。', incident: '发布后页面打不开。', expected: '助手发布前先跑冒烟测试。',
      risks: [`PD 提示:与另一条候选原则 ${short(B)} 重叠。`, `PD 提示:与另一条候选原则 ${short(D)} 重叠。`],
    };
    const principles = [...SYNTHETIC, p];
    const natural = OB.computeRelations(principles).relations;
    const rel = natural.get(X2);
    if (!rel) throw new Error('fixture');
    expect(rel.overlapsPending).toEqual([B, D]);
    const swapped = new Map(natural);
    swapped.set(X2, { ...rel, overlapsPending: [D, B] });
    const inpA = OB.buildBrieferInput(p, { principles, relations: natural, G });
    const inpB = OB.buildBrieferInput(p, { principles, relations: swapped, G });
    // 对照:句柄编号确实变了(送给模型的风险文字不同),所以这条测试不是空转
    expect(inpB.risks.map((r) => r.text)).not.toEqual(inpA.risks.map((r) => r.text));
    expect(inpB.derivedFrom).toEqual(inpA.derivedFrom);
    expect(inpA.derivedFrom).toEqual(expected(p));
  });
});

describe('B3 已知原则 ID 前缀识别(仅当 8 位十六进制串恰好等于某条已知原则 ID 的前 8 位)', () => {
  const X = '12345678-1111-4111-8111-000000000009'; // 前 8 位全是数字
  const Y = 'a9b8c7d6-2222-4222-8222-000000000010';
  const L = 'abcdefab-3333-4333-8333-000000000011'; // 前 8 位全是字母(默认规则要求含数字,同样会漏)
  const mk = (id: string, risks: string[], status = 'candidate'): OB.OwnerBriefPrinciple => ({
    id, status, channels: ['prompt'], risks,
    statement: `确立持久原则:改文件前先备份(${id.slice(0, 4)})。`, incident: '助手覆盖了文件,没有先备份。', expected: '助手改文件前先备份。',
  });
  const ids = [X, Y, L];
  const PS = [
    mk(Y, ['与另一条候选原则 12345678 重叠,分开采用会重复。', '与已有原则 abcdefab 存在张力,须区分适用范围。']),
    mk(X, []),
    mk(L, [], 'active'),
  ];
  const [y, x] = PS;
  if (!y || !x) throw new Error('fixture');
  const ctxOf = (ps: OB.OwnerBriefPrinciple[]): OB.BrieferContext => ({ principles: ps, evaluatorDecision: 'approved', G });

  it('B3-1 不传已知 ID:行为与修复前完全相同(只写前缀的引用不识别;含字母+数字的短 ID、完整 UUID 照旧)', () => {
    expect(OB.extractPrincipleRefs('与另一条候选原则 12345678 重叠')).toEqual([]);
    expect(OB.extractPrincipleRefs('与 abcdefab 存在张力')).toEqual([]);
    expect(OB.extractPrincipleRefs('与 a9b8c7d6 重叠')).toEqual(['a9b8c7d6']);
    expect(OB.extractPrincipleRefs(`与 ${X} 重叠`)).toEqual([X]);
    expect(OB.classifyRisk('与另一条候选原则 12345678 重叠')).toBe('ordinary');
    expect(OB.findProhibited('参见 12345678 的做法', G).map((h) => h.id)).toEqual([]);
  });
  it('B3-2 传已知 ID:前缀恰好等于某条原则 ID 的前 8 位时识别(数字前缀、字母前缀都识别),且不影响原有识别', () => {
    expect(OB.extractPrincipleRefs('与另一条候选原则 12345678 重叠', ids)).toEqual(['12345678']);
    expect(OB.extractPrincipleRefs('与 abcdefab 存在张力', ids)).toEqual(['abcdefab']);
    expect(OB.extractPrincipleRefs(`与 a9b8c7d6 和 ${X} 重叠`, ids)).toEqual([X, 'a9b8c7d6']);
    expect(OB.extractPrincipleRefs('与 ABCDEFAB 存在张力', ids)).toEqual(['abcdefab']);
  });
  it('B3-3 边界:不等于任何已知前缀的 8 位数字串(日期、电话、订单号)仍不识别,即使传了已知 ID', () => {
    expect(OB.extractPrincipleRefs('发布日期是 20261217,订单号 87654321,联系 13800138000。', ids)).toEqual([]);
    expect(OB.extractPrincipleRefs('长度不对:1234567 与 123456789 与 123456781', ids)).toEqual([]);
    expect(OB.findProhibited('发布日期是 20261217', G, [], ids).map((h) => h.id)).toEqual([]);
  });
  it('B3-4 classifyRisk 带已知 ID 时,"与 12345678 重叠"归为 overlap,"与 abcdefab 存在张力"归为 conflict;不带仍是 ordinary', () => {
    expect(OB.classifyRisk('与另一条候选原则 12345678 重叠', { knownIds: ids })).toBe('overlap');
    expect(OB.classifyRisk('与已有原则 abcdefab 存在张力', { knownIds: ids })).toBe('conflict');
    expect(OB.classifyRisk('与另一条候选原则 12345678 重叠')).toBe('ordinary');
  });
  it('B3-5 computeRelations:只写前缀的风险也建立重叠/冲突关系(含对称闭包)', () => {
    const { relations } = OB.computeRelations(PS);
    expect(relations.get(Y)?.overlapsPending).toEqual([X]);
    expect(relations.get(X)?.overlapsPending).toEqual([Y]);
    expect(relations.get(Y)?.conflicts).toEqual([L]);
  });
  it('B3-6 buildBrieferInput:风险文字里的前缀被替换成句柄,送给模型的 JSON 里不残留', () => {
    const inp = OB.buildBrieferInput(y, ctxOf(PS));
    const json = JSON.stringify(OB.toModelInput(inp));
    expect(json).not.toContain('12345678');
    expect(json).not.toContain('abcdefab');
    expect(inp.risks[0]?.text).toContain('〔P1〕');
    expect(inp.risks[0]?.mustKeep).toBe('overlap');
    expect(inp.risks[1]?.mustKeep).toBe('conflict');
    expect(inp.facts.overlapsWithPending).toEqual(['P1']);
    expect(inp.facts.conflictsWith).toEqual(['P2']);
  });
  it('B3-7 替换只作用于"独立的 8 位串",不会伤及更长的数字', () => {
    const p = mk(Y, ['与另一条候选原则 12345678 重叠;订单号 123456781 与它无关。']);
    const inp = OB.buildBrieferInput(p, ctxOf([p, x]));
    expect(inp.risks[0]?.text).toContain('〔P1〕');
    expect(inp.risks[0]?.text).toContain('123456781');
  });
  it('B3-8 buildTemplatedBrief:前缀被替换成对方简称,不残留', () => {
    const b = OB.buildTemplatedBrief(y, ctxOf(PS), G);
    const text = JSON.stringify(b);
    expect(text).not.toContain('12345678');
    expect(text).not.toContain('abcdefab');
    expect(b.costAndRisk[0]?.kind).toBe('overlap');
    expect(b.costAndRisk[1]?.kind).toBe('conflict');
  });
  it('B3-9 自引用:原则风险文字里写的是自己的前缀 → 记入 selfReference,标 self_reference,不算重叠', () => {
    const p = mk(X, ['PD 提示:本条与候选原则 12345678 重叠。']);
    const { relations, dataQuality } = OB.computeRelations([p]);
    expect(dataQuality.selfReference).toEqual([{ id: X, riskIndex: 0 }]);
    expect(relations.get(X)?.overlapsPending).toEqual([]);
    expect(OB.buildBrieferInput(p, ctxOf([p])).risks[0]?.note).toBe('self_reference');
  });
  it('B3-10 findProhibited 传已知 ID 时检出前缀(known-principle-prefix);不传时不检出;已被其他规则命中的不重复报', () => {
    const hits = OB.findProhibited('参见 12345678 的做法', G, [], ids);
    expect(hits.map((h) => h.id)).toEqual(['known-principle-prefix']);
    expect(hits[0]?.samples).toEqual(['12345678']);
    expect(OB.findProhibited('参见 12345678 的做法', G).map((h) => h.id)).toEqual([]);
    const both = OB.findProhibited('参见 a9b8c7d6 的做法', G, [], ids).map((h) => h.id);
    expect(both).toContain('tech-shortid');
    expect(both).not.toContain('known-principle-prefix');
    expect(OB.findProhibited('参见 12345678-1111-4111-8111-000000000009', G, [], ids).map((h) => h.id)).not.toContain('known-principle-prefix');
  });
  const STRANGER = '5e0f1c2a-7777-4888-9999-00000000abcd'; // 会话/任务一类的编号,不是任何一条原则
  const STRANGER_TEXT = `同一问题在会话 ${STRANGER} 中重复出现。`;
  it('B3-11 完整 UUID 不指向任何已知原则时不算原则引用:不判重叠,不建立关系(传了已知 ID 才这样判断)', () => {
    expect(OB.extractPrincipleRefs(STRANGER_TEXT, ids)).toEqual([]);
    expect(OB.extractPrincipleRefs(`与 ${X} 重叠`, ids)).toEqual([X]);
    // 不传已知 ID 时保持迁移前行为
    expect(OB.extractPrincipleRefs(STRANGER_TEXT)).toEqual([STRANGER]);
    expect(OB.classifyRisk(STRANGER_TEXT, { knownIds: ids })).toBe('ordinary');
    expect(OB.classifyRisk(STRANGER_TEXT)).toBe('overlap');
    expect(OB.computeRelations([mk(Y, [STRANGER_TEXT]), x]).relations.get(Y)).toMatchObject({ overlapsPending: [], conflicts: [] });
  });
  it('B3-12 模板不改写事实:这样的编号原样保留,不会变成"另一条候选原则";送给模型时也不是必留的重叠风险', () => {
    const p = mk(Y, [STRANGER_TEXT]);
    const others = PS.filter((q) => q.id !== Y);
    const brief = OB.buildTemplatedBrief(p, { principles: [p, ...others] }, G);
    expect(brief.costAndRisk.at(-1)).toMatchObject({ text: STRANGER_TEXT, kind: 'ordinary', sources: [{ handle: 'R1' }] });
    expect(JSON.stringify(brief)).not.toContain('另一条候选原则');
    const input = OB.buildBrieferInput(p, ctxOf([p, ...others]));
    expect(input.risks.at(-1)).toMatchObject({ text: '同一问题在会话 〔内部编号〕 中重复出现。', mustKeep: null });
    expect(input.facts.overlapsWithPending).toEqual([]);
    expect(BRIEFER_SYSTEM_PROMPT).toContain('〔内部编号〕');
  });
});

describe('指纹第 2 项:gaps / mismatches 纳入 risksHash', () => {
  const base = SYNTHETIC.find((p) => p.id === A);
  if (!base) throw new Error('fixture');
  const withGM: OB.OwnerBriefPrinciple = { ...base, gaps: ['您要求的回滚步骤没有被覆盖。'], mismatches: ['[principle_pain_mismatch] 原则与事故的原因对不上。'] };
  const ctxFor = (ps: OB.OwnerBriefPrinciple[]): OB.BrieferContext => ({ principles: ps, evaluatorDecision: 'approved', G });
  const generated = (p: OB.OwnerBriefPrinciple): OB.OwnerBriefV1 => {
    const inp = OB.buildBrieferInput(p, ctxFor([...SYNTHETIC.filter((q) => q.id !== p.id), p]));
    const o = goodOutput(inp); // goodOutput 已按 mustKeep 类别(含 gap / mismatch)各给一条风险,不需要再追加
    o.recommendation = { action: 'none', basis: 'none', reason: '' };
    const res = OB.validateBriefOutput(o, inp, G);
    if (!res.ok) throw new Error(`校验未通过:${JSON.stringify(res.errors)}`);
    return res.brief;
  };
  const riskSource = (p: OB.OwnerBriefPrinciple): string => {
    const gaps = p.gaps ?? []; const mismatches = p.mismatches ?? [];
    const risks = JSON.stringify(p.risks ?? []);
    return gaps.length === 0 && mismatches.length === 0 ? risks : JSON.stringify({gaps,mismatches,risks});
  };

  it('G-1 生成版与模板版对带 gaps/mismatches 的同一原则:三个哈希相等,且 risksHash 等于固定口径(结构化数组)', () => {
    const gen = generated(withGM);
    const tpl = OB.buildTemplatedBrief(withGM, ctxFor(SYNTHETIC), G);
    expect(gen.derivedFrom).toEqual(tpl.derivedFrom);
    expect(gen.derivedFrom.risksHash).toBe(OB.sha(riskSource(withGM)));
    expect(OB.buildBrieferInput({ ...base, risks:['甲','乙'] }, ctxFor(SYNTHETIC)).derivedFrom.risksHash).not.toBe(OB.buildBrieferInput({ ...base, risks:['甲\n乙'] }, ctxFor(SYNTHETIC)).derivedFrom.risksHash);
  });
  it('G-2 只改一条 gap 的一个字:risksHash 变,statement/incident 哈希不变(两种来源都是)', () => {
    const p2 = { ...withGM, gaps: ['您要求的回滚步骤没有被完整覆盖。'] };
    for (const [label, before, after] of [
      ['生成版', generated(withGM), generated(p2)],
      ['模板版', OB.buildTemplatedBrief(withGM, ctxFor(SYNTHETIC), G), OB.buildTemplatedBrief(p2, ctxFor(SYNTHETIC), G)],
    ] as const) {
      expect(after.derivedFrom.risksHash, label).not.toBe(before.derivedFrom.risksHash);
      expect(after.derivedFrom.statementHash, label).toBe(before.derivedFrom.statementHash);
      expect(after.derivedFrom.incidentHash, label).toBe(before.derivedFrom.incidentHash);
    }
  });
  it('G-3 只改一条 mismatch 的一个字:risksHash 变', () => {
    const p2 = { ...withGM, mismatches: ['[principle_pain_mismatch] 原则与事故的起因对不上。'] };
    expect(OB.buildTemplatedBrief(p2, ctxFor(SYNTHETIC), G).derivedFrom.risksHash).not.toBe(OB.buildTemplatedBrief(withGM, ctxFor(SYNTHETIC), G).derivedFrom.risksHash);
    expect(OB.buildBrieferInput(p2, ctxFor(SYNTHETIC)).derivedFrom.risksHash).not.toBe(OB.buildBrieferInput(withGM, ctxFor(SYNTHETIC)).derivedFrom.risksHash);
  });
  it('G-4 gaps / mismatches 为空(未给、空数组)时,risksHash 与"只有 risks"的口径完全一致', () => {
    const only = OB.sha(JSON.stringify(base.risks ?? []));
    for (const p of [base, { ...base, gaps: [] }, { ...base, mismatches: [] }, { ...base, gaps: [], mismatches: [] }]) {
      expect(OB.buildBrieferInput(p, ctxFor(SYNTHETIC)).derivedFrom.risksHash).toBe(only);
      expect(OB.buildTemplatedBrief(p, ctxFor(SYNTHETIC), G).derivedFrom.risksHash).toBe(only);
    }
  });
  it('G-5 同一句话放在 gaps、mismatches、risks 里,哈希互不相同(三段位置固定,不会串)', () => {
    const t = '同一句话。';
    const mk2 = (patch: Partial<OB.OwnerBriefPrinciple>): string => OB.buildBrieferInput({ ...base, risks: [], gaps: [], mismatches: [], ...patch }, ctxFor(SYNTHETIC)).derivedFrom.risksHash;
    const hashes = [mk2({ gaps: [t] }), mk2({ mismatches: [t] }), mk2({ risks: [t] })];
    expect(new Set(hashes).size).toBe(3);
  });
  it('G-6 只对调相关原则的句柄编号、不改任何原文:带 gaps/mismatches 时哈希也不变', () => {
    const X2 = 'f0e1d2c3-9999-4999-8999-000000000098';
    const p: OB.OwnerBriefPrinciple = {
      id: X2, status: 'candidate', channels: ['prompt'], statement: '确立持久原则:发布前先跑冒烟测试。', incident: '发布后页面打不开。', expected: '助手发布前先跑冒烟测试。',
      risks: [`PD 提示:与另一条候选原则 ${short(B)} 重叠。`, `PD 提示:与另一条候选原则 ${short(D)} 重叠。`],
      gaps: ['您要求的回滚步骤没有被覆盖。'], mismatches: ['[principle_pain_mismatch] 原则与事故的原因对不上。'],
    };
    const principles = [...SYNTHETIC, p];
    const natural = OB.computeRelations(principles).relations;
    const rel = natural.get(X2);
    if (!rel) throw new Error('fixture');
    const swapped = new Map(natural); swapped.set(X2, { ...rel, overlapsPending: [...rel.overlapsPending].reverse() });
    const a = OB.buildBrieferInput(p, { principles, relations: natural, G });
    const b = OB.buildBrieferInput(p, { principles, relations: swapped, G });
    expect(b.risks.map((r) => r.text)).not.toEqual(a.risks.map((r) => r.text)); // 对照:句柄确实变了
    expect(b.derivedFrom).toEqual(a.derivedFrom);
    expect(a.derivedFrom.risksHash).toBe(OB.sha(riskSource(p)));
  });
  it('G-7 不影响 mustKeep 句柄编号的变化:加一条 gap 会让 risks 的 R 编号整体后移,但 risks 原文没变时,statement/incident 哈希不变', () => {
    const p2 = { ...base, gaps: ['您要求的回滚步骤没有被覆盖。'] };
    const a = OB.buildBrieferInput(base, ctxFor(SYNTHETIC));
    const b = OB.buildBrieferInput(p2, ctxFor(SYNTHETIC));
    expect(b.risks[0]?.handle).toBe('R1');
    expect(b.risks.length).toBe(a.risks.length + 1);
    expect(b.derivedFrom.statementHash).toBe(a.derivedFrom.statementHash);
    expect(b.derivedFrom.incidentHash).toBe(a.derivedFrom.incidentHash);
  });
});

// ───────────────────────── policy_check:规则策略一档 ─────────────────────────

describe('policy_check 规则策略(合成数据)', () => {
  const PID = '2a3b4c5d-aaaa-4aaa-8aaa-000000000021';
  const base: OB.OwnerBriefPrinciple = {
    id: PID, status: 'candidate', channels: ['code_tool_hook'],
    statement: '确立持久原则:发布前先备份数据库,备份失败则停止并报告。',
    incident: '助手发布前没有备份数据库,发布失败后数据丢了。回滚时发现没有可用的备份。',
    expected: '助手发布前先备份数据库。',
    risks: ['单一事故证据,跨场景泛化把握有限。', '可能被机械执行成每次都备份,在低风险场景增加不必要的操作。'],
  };
  const withPolicy = (suggested: OB.SuggestedEnforcement | null): OB.OwnerBriefPrinciple => ({ ...base, rulePolicy: { suggested } });
  /** 喂入"不可信"的 rulePolicy:测试里唯一的类型逃逸,用来模拟 JSON 来源的坏数据。 */
  const withRaw = (rulePolicy: unknown): OB.OwnerBriefPrinciple => ({ ...base, ...{ rulePolicy } } as OB.OwnerBriefPrinciple);
  const ctxOf = (p: OB.OwnerBriefPrinciple): OB.BrieferContext => ({ principles: [...SYNTHETIC, p], evaluatorDecision: 'approved', G });

  // 固定文案(逐字写在测试里,不复用实现里的常量,防止两边一起错)
  const OPEN = '采用后,这条规则先进入试跑:只记录,不提醒、不拦截。';
  const NO_CHANNEL = '若所在平台没有提醒通道,「提醒」会降为只观察,也不会升级。';
  const TAIL = '上线后,助手若认为不适用,可在您设定的次数内写理由申辩,理由会留给您事后审阅。';
  const TEXT = {
    observe: `${OPEN}要不要上线、上线时用什么力度,由您之后另行决定;系统建议「只观察」。${TAIL}`,
    remindEsc3Quota2: `${OPEN}上线时的力度由您选择;系统建议「提醒」(同一会话内提醒送达 3 次后，下次触发升级为拦截;每次会话可申辩 2 次)。${NO_CHANNEL}${TAIL}`,
    remindEsc1Quota1: `${OPEN}上线时的力度由您选择;系统建议「提醒」(同一会话内提醒送达 1 次后，下次触发升级为拦截;每次会话可申辩 1 次)。${NO_CHANNEL}${TAIL}`,
    remindNoEscQuota0: `${OPEN}上线时的力度由您选择;系统建议「提醒」(不升级;不可申辩)。${NO_CHANNEL}`,
    remindNoEscQuota3: `${OPEN}上线时的力度由您选择;系统建议「提醒」(不升级;每次会话可申辩 3 次)。${NO_CHANNEL}${TAIL}`,
    block: `${OPEN}上线时的力度由您选择;系统建议「拦截」,上线后才会真的拦下相关动作。按建议设置不可申辩。`,
    none: `${OPEN}上线时的力度由您选择。${NO_CHANNEL}${TAIL}`,
  };
  const CASES: [string, OB.SuggestedEnforcement | null, string][] = [
    ['observe', { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 }, TEXT.observe],
    ['remind·忽略 3 次·申辩 2 次', { start: 'remind', escalateAfterReminders: 3, waiverQuota: 2 }, TEXT.remindEsc3Quota2],
    ['remind·忽略 1 次·申辩 1 次', { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 }, TEXT.remindEsc1Quota1],
    ['remind·不升级·申辩 0 次', { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 }, TEXT.remindNoEscQuota0],
    ['remind·不升级·申辩 3 次', { start: 'remind', escalateAfterReminders: null, waiverQuota: 3 }, TEXT.remindNoEscQuota3],
    ['block', { start: 'block', escalateAfterReminders: null, waiverQuota: 0 }, TEXT.block],
    ['suggested=null', null, TEXT.none],
  ];

  // ── 缺省行为不变(必须钉住) ──
  it('P-1 缺省 rulePolicy:三个通道的 enforcement 种类与文案与原表完全一致,没有任何新增字段', () => {
    for (const [channel, kind] of [['prompt', 'prompt_check'], ['code_tool_hook', 'code_check'], ['defer_archive', 'archive_only']] as const) {
      const p = { ...base, channels: [channel] };
      const inp = OB.buildBrieferInput(p, ctxOf(p));
      expect(inp.facts.enforcement).toEqual({ kind, text: OB.ENFORCEMENT[channel].text });
      expect(inp.facts.channel).toBe(channel);
      expect(Object.hasOwn(inp, 'rulePolicy')).toBe(false);
      expect(Object.hasOwn(inp, 'inputIssues')).toBe(false);
      const tpl = OB.buildTemplatedBrief(p, ctxOf(p), G);
      expect(tpl.afterAdoption).toEqual({ text: OB.ENFORCEMENT[channel].text, enforcement: kind });
      expect(Object.hasOwn(tpl, 'inputIssues')).toBe(false);
    }
  });
  it('P-1b 缺省 rulePolicy:生成版装配结果里没有 executionNote,正文仍是模型写的', () => {
    const p = { ...base, channels: ['code_tool_hook'] };
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    const r = OB.validateBriefOutput(goodOutput(inp), inp, G);
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
    const brief = r.ok ? r.brief : undefined;
    expect(brief?.afterAdoption.enforcement).toBe('code_check');
    expect(brief !== undefined && Object.hasOwn(brief.afterAdoption, 'executionNote')).toBe(false);
  });
  it('P-1c rulePolicy: undefined 等同缺省', () => {
    const p = { ...base, rulePolicy: undefined };
    expect(OB.buildBrieferInput(p, ctxOf(p)).facts.enforcement.kind).toBe('code_check');
  });

  // ── 文案(逐字) ──
  for (const [label, suggested, text] of CASES) {
    it(`P-2 文案 [${label}] 逐字`, () => {
      const p = withPolicy(suggested);
      const inp = OB.buildBrieferInput(p, ctxOf(p));
      expect(inp.facts.enforcement.kind).toBe('policy_check');
      expect(inp.facts.enforcement.text).toBe(text);
      expect(inp.facts.channel).toBe('code_tool_hook');
      expect(inp.inputIssues).toBeUndefined();
    });
  }
  it('P-2b 提醒档与 suggested=null 才带"没有提醒通道"一句;观察、拦截不带', () => {
    for (const [label, suggested, text] of CASES) {
      const mayRemind = suggested === null || suggested.start === 'remind';
      expect(text.includes(NO_CHANNEL), label).toBe(mayRemind);
      expect(text.startsWith(OPEN), label).toBe(true);
      expect(text.endsWith(TAIL), label).toBe(suggested?.waiverQuota !== 0);
    }
  });
  it('P-2c 全部文案统一用"试跑",不出现"影子"', () => {
    for (const [, , text] of CASES) { expect(text).toContain('试跑'); expect(text).not.toContain('影子'); }
  });
  it('P-2d ENFORCEMENT.policy_check:kind 正确,confirmed=false(源码阅读得来,未在真实宿主验证提醒送达)', () => {
    expect(OB.ENFORCEMENT.policy_check.kind).toBe('policy_check');
    expect(OB.ENFORCEMENT.policy_check.confirmed).toBe(false);
    expect(OB.ENFORCEMENT.policy_check.text).toBe(TEXT.none);
    expect(OB.ENFORCEMENT.code_tool_hook.kind).toBe('code_check'); // code_check 保持原样
  });

  // ── 生成版 / 模板版 ──
  it('P-3 生成版:afterAdoption.text 是模型写的,executionNote 是系统固定文案,enforcement=policy_check', () => {
    const p = withPolicy({ start: 'remind', escalateAfterReminders: 3, waiverQuota: 2 });
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    const o = goodOutput(inp); o.afterAdoption = '助手会在发布前先备份数据库。';
    const r = OB.validateBriefOutput(o, inp, G);
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
    const brief = r.ok ? r.brief : undefined;
    expect(brief?.afterAdoption).toEqual({ text: '助手会在发布前先备份数据库。', enforcement: 'policy_check', executionNote: TEXT.remindEsc3Quota2 });
  });
  it('P-3b 模型改写或复述不会改变 executionNote(以系统为准)', () => {
    const p = withPolicy({ start: 'block', escalateAfterReminders: null, waiverQuota: 0 });
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    const o = goodOutput(inp); o.afterAdoption = '助手发布前先备份,不会立刻有任何动作。';
    const r = OB.validateBriefOutput(o, inp, G);
    expect(r.ok, JSON.stringify(r.errors)).toBe(true);
    expect(r.ok ? r.brief.afterAdoption.executionNote : undefined).toBe(TEXT.block);
  });
  for (const [label, suggested, text] of CASES) {
    it(`P-4 模板版 [${label}]:给出同一份执行说明`, () => {
      const p = withPolicy(suggested);
      const b = OB.buildTemplatedBrief(p, ctxOf(p), G);
      expect(b.afterAdoption).toEqual({ text, enforcement: 'policy_check' });
      expect(b.inputIssues).toBeUndefined();
      expect(OB.validateTemplated(b).ok).toBe(true);
    });
  }
  it('P-5 送给模型的输入:有权威的 enforcement 文案,但不含 rulePolicy / inputIssues 等系统内部字段', () => {
    const p = withPolicy({ start: 'observe', escalateAfterReminders: null, waiverQuota: 1 });
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    expect(inp.rulePolicy).toEqual({ suggested: { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 } });
    const json = JSON.stringify(OB.toModelInput(inp));
    expect(json).toContain(TEXT.observe);
    expect(json).not.toContain('rulePolicy');
    expect(json).not.toContain('inputIssues');
  });

  // ── 严格校验:不抛异常,返回结构化错误(选择"报错",不降级为 suggested=null) ──
  const BAD: [string, unknown, string][] = [
    ['null', null, 'rulePolicy'], ['数字', 5, 'rulePolicy'], ['字符串', 'x', 'rulePolicy'], ['数组', [], 'rulePolicy'],
    ['缺 suggested', {}, 'rulePolicy.suggested'],
    ['多余字段', { suggested: null, extra: 1 }, 'rulePolicy.extra'],
    ['suggested=5', { suggested: 5 }, 'rulePolicy.suggested'],
    ['suggested=字符串', { suggested: 'x' }, 'rulePolicy.suggested'],
    ['suggested=数组', { suggested: [] }, 'rulePolicy.suggested'],
    ['suggested 缺 escalate', { suggested: { start: 'observe', waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['suggested 缺 quota', { suggested: { start: 'observe', escalateAfterReminders: null } }, 'rulePolicy.suggested.waiverQuota'],
    ['suggested 多余字段', { suggested: { start: 'observe', escalateAfterReminders: null, waiverQuota: 1, foo: 1 } }, 'rulePolicy.suggested.foo'],
    ['start=stop', { suggested: { start: 'stop', escalateAfterReminders: null, waiverQuota: 1 } }, 'rulePolicy.suggested.start'],
    ['start=Observe(大小写)', { suggested: { start: 'Observe', escalateAfterReminders: null, waiverQuota: 1 } }, 'rulePolicy.suggested.start'],
    ['start=数字', { suggested: { start: 5, escalateAfterReminders: null, waiverQuota: 1 } }, 'rulePolicy.suggested.start'],
    ['start=null', { suggested: { start: null, escalateAfterReminders: null, waiverQuota: 1 } }, 'rulePolicy.suggested.start'],
    ['escalate=0', { suggested: { start: 'remind', escalateAfterReminders: 0, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['escalate=6', { suggested: { start: 'remind', escalateAfterReminders: 6, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['escalate=1.5', { suggested: { start: 'remind', escalateAfterReminders: 1.5, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['escalate="2"', { suggested: { start: 'remind', escalateAfterReminders: '2', waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['escalate=NaN', { suggested: { start: 'remind', escalateAfterReminders: Number.NaN, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['escalate=undefined', { suggested: { start: 'remind', escalateAfterReminders: undefined, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['observe 带 escalate=2(只在 remind 允许)', { suggested: { start: 'observe', escalateAfterReminders: 2, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['block 带 escalate=2(只在 remind 允许)', { suggested: { start: 'block', escalateAfterReminders: 2, waiverQuota: 1 } }, 'rulePolicy.suggested.escalateAfterReminders'],
    ['quota=-1', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: -1 } }, 'rulePolicy.suggested.waiverQuota'],
    ['quota=4', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 4 } }, 'rulePolicy.suggested.waiverQuota'],
    ['quota=1.5', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1.5 } }, 'rulePolicy.suggested.waiverQuota'],
    ['quota="1"', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: '1' } }, 'rulePolicy.suggested.waiverQuota'],
    ['quota=null', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: null } }, 'rulePolicy.suggested.waiverQuota'],
    ['quota=NaN', { suggested: { start: 'remind', escalateAfterReminders: 2, waiverQuota: Number.NaN } }, 'rulePolicy.suggested.waiverQuota'],
  ];
  for (const [label, raw, path] of BAD) {
    it(`P-6 非法输入 [${label}] → R1@${path},不抛异常,生成版与模板版都不放行`, () => {
      const p = withRaw(raw);
      const inp = OB.buildBrieferInput(p, ctxOf(p));
      expect(inp.inputIssues?.some((e) => e.code === 'R1' && e.path === path), JSON.stringify(inp.inputIssues)).toBe(true);
      expect(inp.inputIssues?.every((e) => e.code === 'R1')).toBe(true);
      // 生成版:校验器拒绝,错误就是这些结构化错误
      const r = OB.validateBriefOutput(goodOutput(inp), inp, G);
      expect(r.ok).toBe(false);
      expect(r.errors.some((e) => e.code === 'R1' && e.path === path)).toBe(true);
      // 模板版:构造不抛异常,校验拒绝
      const tpl = OB.buildTemplatedBrief(p, ctxOf(p), G);
      const tv = OB.validateTemplated(tpl);
      expect(tv.ok).toBe(false);
      expect(tv.errors.some((e) => e.code === 'R1' && e.path === path)).toBe(true);
      // 不得悄悄降级成"没有建议值"的合法简报
      expect(JSON.stringify(OB.toModelInput(inp))).not.toContain('inputIssues');
    });
  }
  it('P-6b 合法边界值都通过:escalate 1 与 5、quota 0 与 3、suggested=null', () => {
    for (const suggested of [
      { start: 'remind', escalateAfterReminders: 1, waiverQuota: 0 }, { start: 'remind', escalateAfterReminders: 5, waiverQuota: 3 },
      { start: 'remind', escalateAfterReminders: null, waiverQuota: 3 }, { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
      { start: 'block', escalateAfterReminders: null, waiverQuota: 3 }, null,
    ] as (OB.SuggestedEnforcement | null)[]) {
      const p = withPolicy(suggested);
      const inp = OB.buildBrieferInput(p, ctxOf(p));
      expect(inp.inputIssues, JSON.stringify(suggested)).toBeUndefined();
      expect(OB.validateBriefOutput(goodOutput(inp), inp, G).ok, JSON.stringify(suggested)).toBe(true);
    }
  });
  it('P-6c 输入对象不被修改(校验后给出的是新拷贝)', () => {
    const suggested = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } as const;
    const p = withPolicy({ ...suggested });
    const before = JSON.stringify(p);
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    expect(JSON.stringify(p)).toBe(before);
    expect(inp.rulePolicy?.suggested).not.toBe(p.rulePolicy?.suggested);
  });

  // ── 模型文字约束(只对 policy_check 生效) ──
  const afterWith = (suggested: OB.SuggestedEnforcement | null, text: string): OB.ValidateBriefResult => {
    const p = withPolicy(suggested);
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    const o = goodOutput(inp); o.afterAdoption = text;
    return OB.validateBriefOutput(o, inp, G);
  };
  const REMIND_3_2: OB.SuggestedEnforcement = { start: 'remind', escalateAfterReminders: 3, waiverQuota: 2 };
  const REMIND_NONE_0: OB.SuggestedEnforcement = { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 };
  const OBSERVE: OB.SuggestedEnforcement = { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 };
  const errCodes = (r: OB.ValidateBriefResult): string[] => r.errors.filter((e) => e.path === 'afterAdoption').map((e) => e.code);
  type Sample = [string, OB.SuggestedEnforcement | null, string, string | null]; // [说明, suggested, 模型写的话, 期望的错误码;null=应通过]
  const SAMPLES: Sample[] = [
    // 通过
    ['只写规则要助手做什么', REMIND_3_2, '助手发布前要先备份数据库。', null],
    ['写"不提醒、不拦截"(否定形式)', REMIND_3_2, '这条规则先试跑,不提醒、不拦截。', null],
    ['写"尚未生效"(否定形式)', REMIND_3_2, '采用后尚未生效,先试跑。', null],
    ['写"上线后才生效"', REMIND_3_2, '助手发布前先备份;上线后才会生效。', null],
    ['写与建议值一致的申辩次数', REMIND_3_2, '每次会话可申辩 2 次。', null],
    ['写与建议值一致的升级次数', REMIND_3_2, '忽略 3 次后升级。', null],
    ['写与建议值一致的档位(只观察)', OBSERVE, '系统建议只观察。', null],
    ['quota=0 写"不可申辩"', REMIND_NONE_0, '助手不可申辩。', null],
    ['不升级时写"不升级"', REMIND_NONE_0, '这条规则建议不升级。', null],
    ['suggested=null 不写数字', null, '助手发布前要先备份数据库。', null],
    // S14:采用后会提醒
    ['S14 会提醒', REMIND_3_2, '采用后助手会提醒您先备份。', 'S14'],
    ['S14 提醒助手', OBSERVE, '它会先提醒助手备份数据库。', 'S14'],
    ['S14 将提醒', null, '采用后将提醒您。', 'S14'],
    // S15:采用后已生效/立即执行
    ['S15 已生效', REMIND_3_2, '这条规则已生效。', 'S15'],
    ['S15 立即生效', REMIND_3_2, '采用后立即生效,发布前先备份。', 'S15'],
    ['S15 批准后开始执行', REMIND_3_2, '批准后开始执行检查。', 'S15'],
    ['S15 采用后…生效', OBSERVE, '采用后马上就会生效。', 'S15'],
    ['S15 已上线', REMIND_3_2, '规则已上线。', 'S15'],
    // S16:与固定文案矛盾
    ['S16 档位不符(系统建议提醒,模型写只观察)', REMIND_3_2, '系统建议只观察。', 'S16'],
    ['S16 档位:null 却声称有建议', null, '系统建议只观察。', 'S16'],
    ['S16 申辩次数不符', REMIND_3_2, '每次会话可申辩 5 次。', 'S16'],
    ['S16 升级次数不符', REMIND_3_2, '忽略 4 次后升级。', 'S16'],
    ['S16 null 时写具体次数', null, '每次会话可申辩 2 次。', 'S16'],
    ['S16 非提醒档写升级次数', OBSERVE, '忽略 2 次后升级。', 'S16'],
    ['S16 quota=0 却说可申辩', REMIND_NONE_0, '助手可以申辩。', 'S16'],
    ['S16 有升级却说不升级', REMIND_3_2, '这条规则不会升级。', 'S16'],
  ];
  for (const [label, suggested, text, code] of SAMPLES) {
    it(`P-7 模型文字 [${label}] → ${code ?? '通过'}`, () => {
      const r = afterWith(suggested, text);
      if (code === null) {
        expect(r.ok, JSON.stringify(r.errors)).toBe(true);
      } else {
        expect(r.ok).toBe(false);
        expect(errCodes(r), JSON.stringify(r.errors)).toContain(code);
      }
    });
  }
  it('P-7b 这些约束只对 policy_check 生效:同样的话在 code_check / prompt_check 下不触发 S14/S15/S16', () => {
    for (const channel of ['code_tool_hook', 'prompt'] as const) {
      const p = { ...base, channels: [channel] };
      const inp = OB.buildBrieferInput(p, ctxOf(p));
      const o = goodOutput(inp); o.afterAdoption = '采用后助手会提醒您;每次会话可申辩 5 次。';
      const codes = OB.validateBriefOutput(o, inp, G).errors.map((e) => e.code);
      expect(codes).not.toContain('S14'); expect(codes).not.toContain('S15'); expect(codes).not.toContain('S16');
    }
  });
  it('P-7c 原有 S10(不得写会拦截)对 policy_check 仍然生效', () => {
    const r = afterWith(REMIND_3_2, '采用后会强制拦截发布。');
    expect(errCodes(r)).toContain('S10');
  });

  // ── 提示词 ──
  it('P-8 简报员提示词知道 policy_check:文案由系统给出,不要复述或改写,不要自己写会提醒/拦截/已生效', () => {
    expect(BRIEFER_SYSTEM_PROMPT).toContain('policy_check');
    expect(BRIEFER_SYSTEM_PROMPT).toContain('执行说明');
    expect(BRIEFER_SYSTEM_PROMPT).not.toContain('影子');
  });
  it('P-8b 评审员提示词:effect_consistent 要求核对"系统给出的执行说明",且仍正好 9 项检查', () => {
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('执行说明');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('policy_check');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('`checks` 必须正好 9 项');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).not.toContain('影子');
  });
});

// ───────────────────────── 读门槛:policy_check 与 code_check 一样严格 ─────────────────────────

describe('读门槛 computeReadGate × enforcement 种类', () => {
  const baseOf = (channel: string, extra: Partial<OB.OwnerBriefPrinciple> = {}): OB.OwnerBriefPrinciple => ({
    id: '3c4d5e6f-bbbb-4bbb-8bbb-000000000031', status: 'candidate', channels: [channel],
    statement: '确立持久原则:合并代码前先跑完整的自动检查。',
    incident: '助手没跑自动检查就合并了代码,合并后主分支构建失败。随后花了半天才定位到原因。',
    expected: '助手合并代码前先跑自动检查。',
    risks: [], ...extra,
  });
  const POLICY: OB.SuggestedEnforcement = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 };
  const principles = {
    policy: baseOf('code_tool_hook', { rulePolicy: { suggested: POLICY } }),
    policyNull: baseOf('code_tool_hook', { rulePolicy: { suggested: null } }),
    code: baseOf('code_tool_hook'),
    prompt: baseOf('prompt'),
    archive: baseOf('defer_archive'),
  };
  const ctxOf = (p: OB.OwnerBriefPrinciple): OB.BrieferContext => ({ principles: [p], evaluatorDecision: 'approved', G });
  /** 生成版:走真实的构造 → 校验 → 装配。 */
  const generated = (p: OB.OwnerBriefPrinciple): OB.OwnerBriefV1 => {
    const inp = OB.buildBrieferInput(p, ctxOf(p));
    const r = OB.validateBriefOutput(goodOutput(inp), inp, G);
    if (!r.ok) throw new Error(`校验未通过:${JSON.stringify(r.errors)}`);
    return r.brief;
  };
  /** 模板版,按 #34/#36 的做法把来源改成 generated,单独看"执行方式"带来的门槛。 */
  const templatedAsGenerated = (p: OB.OwnerBriefPrinciple): OB.OwnerBriefV1 => ({ ...OB.buildTemplatedBrief(p, ctxOf(p), G), origin: 'generated' });

  it('RG-1 policy_check + 没有其他风险:read_full,原因恰好是 policy_rule_not_live_yet', () => {
    for (const [label, p] of [['有建议值', principles.policy], ['无建议值', principles.policyNull]] as const) {
      const gen = generated(p);
      expect(gen.afterAdoption.enforcement, label).toBe('policy_check');
      expect(gen.costAndRisk, label).toEqual([]);
      expect(OB.computeReadGate(gen), label).toEqual({ level: 'read_full', reasons: ['policy_rule_not_live_yet'] });
    }
  });
  it('RG-2 policy_check 的原因码是新值,不复用 code_rule_not_live_yet(界面要能区分)', () => {
    const { reasons } = OB.computeReadGate(generated(principles.policy));
    expect(reasons).toContain('policy_rule_not_live_yet');
    expect(reasons).not.toContain('code_rule_not_live_yet');
  });
  it('RG-3 模板版与生成版一致:同一规则策略,两种来源的门槛原因一致(模板版另外多一条 templated_origin)', () => {
    const gen = OB.computeReadGate(generated(principles.policy));
    const tplAsGen = OB.computeReadGate(templatedAsGenerated(principles.policy));
    const tpl = OB.computeReadGate(OB.buildTemplatedBrief(principles.policy, ctxOf(principles.policy), G));
    expect(tplAsGen).toEqual(gen);
    expect(tpl).toEqual({ level: 'read_full', reasons: ['templated_origin', 'policy_rule_not_live_yet'] });
  });
  it('RG-4 code_check 的行为与原因码不变:read_full,原因恰好是 code_rule_not_live_yet', () => {
    expect(OB.computeReadGate(generated(principles.code))).toEqual({ level: 'read_full', reasons: ['code_rule_not_live_yet'] });
    expect(OB.computeReadGate(templatedAsGenerated(principles.code))).toEqual({ level: 'read_full', reasons: ['code_rule_not_live_yet'] });
    expect(OB.computeReadGate(generated(principles.code)).reasons).not.toContain('policy_rule_not_live_yet');
  });
  it('RG-5 prompt_check / archive_only 不受影响:没有其他风险时 none', () => {
    for (const [label, p, kind] of [['prompt', principles.prompt, 'prompt_check'], ['archive', principles.archive, 'archive_only']] as const) {
      const gen = generated(p);
      expect(gen.afterAdoption.enforcement, label).toBe(kind);
      expect(OB.computeReadGate(gen), label).toEqual({ level: 'none', reasons: [] });
      expect(OB.computeReadGate(templatedAsGenerated(p)), label).toEqual({ level: 'none', reasons: [] });
    }
  });
  it('RG-6 缺省不变:不带 rulePolicy 的输入,门槛与此前完全一致(三个通道逐一)', () => {
    const expected: [OB.OwnerBriefPrinciple, string[]][] = [[principles.code, ['code_rule_not_live_yet']], [principles.prompt, []], [principles.archive, []]];
    for (const [p, reasons] of expected) {
      for (const b of [generated(p), templatedAsGenerated(p)]) {
        expect(OB.computeReadGate(b)).toEqual(reasons.length > 0 ? { level: 'read_full', reasons } : { level: 'none', reasons: [] });
      }
    }
  });
  it('RG-7 原因叠加:policy_check 与 brief_stale / 高严重度风险同时出现,原因按固定顺序全部列出', () => {
    const gen = generated(principles.policy);
    expect(OB.computeReadGate(gen, { stale: true }).reasons).toEqual(['brief_stale', 'policy_rule_not_live_yet']);
    const withHigh: OB.OwnerBriefV1 = { ...gen, costAndRisk: [{ text: '一条高风险。', severity: 'high', kind: 'ordinary', sources: [{ kind: 'ordinary' }] }] };
    expect(OB.computeReadGate(withHigh, { stale: true }).reasons).toEqual(['brief_stale', 'policy_rule_not_live_yet', 'high_severity_risk']);
  });
  it('RG-8 policy_check 带必须确认的风险(derived_mechanism)时仍是 read_full(read_full 优先于 acknowledge_risks)', () => {
    const p = baseOf('code_tool_hook', { rulePolicy: { suggested: POLICY }, risks: ['derived_mechanism: 自动检查清单是 PD 的提案,不是拥有者直接要求。'] });
    const tpl = { ...OB.buildTemplatedBrief(p, ctxOf(p), G), origin: 'generated' as const };
    expect(tpl.costAndRisk.some((r) => r.kind === 'derived_mechanism')).toBe(true);
    expect(OB.computeReadGate(tpl)).toEqual({ level: 'read_full', reasons: ['policy_rule_not_live_yet'] });
  });
});

// ───────────────────────── S14 已知的从严取舍(记录样本,供真实模型试跑后对照放宽) ─────────────────────────

describe('S14 已知从严取舍:描述规则内容本身带"提醒"字样,目前也会被拦下', () => {
  const principle: OB.OwnerBriefPrinciple = {
    id: '4d5e6f7a-cccc-4ccc-8ccc-000000000041', status: 'candidate', channels: ['code_tool_hook'],
    statement: '确立持久原则:发布前先备份数据库。',
    incident: '助手发布前没有备份数据库,发布失败后数据丢了。回滚时发现没有可用的备份。',
    expected: '助手发布前先备份数据库。', risks: [],
    rulePolicy: { suggested: { start: 'remind', escalateAfterReminders: 3, waiverQuota: 2 } },
  };
  const afterWith = (text: string): OB.ValidateBriefResult => {
    const inp = OB.buildBrieferInput(principle, { principles: [principle], evaluatorDecision: 'approved', G });
    const o = goodOutput(inp); o.afterAdoption = text;
    return OB.validateBriefOutput(o, inp, G);
  };
  // 这些句子描述的是"规则要助手做什么",并没有声称"采用后系统会提醒",但 S14 按词面一律拦下。
  // 这是有意的从严:真实模型试跑后若误伤太多,以这组样本为对照放宽(例如只拦"采用后…提醒"的句式),放宽时应把这里的期望改成"通过",而不是删除。
  const KNOWN_STRICT = [
    '助手发布前要提醒用户备份。',
    '规则要求助手在改动数据库前提醒用户确认。',
    '遇到不确定的情况,助手应当提醒拥有者。',
    '助手会在提交前提醒自己先检查备份是否可用。',
  ];
  for (const text of KNOWN_STRICT) {
    it(`S14-已知从严取舍:「${text}」目前被 S14 拦下`, () => {
      const r = afterWith(text);
      expect(r.ok).toBe(false);
      expect(r.errors.filter((e) => e.path === 'afterAdoption').map((e) => e.code)).toEqual(['S14']);
    });
  }
  it('S14-对照:同样内容改成不含"提醒"字样就通过(说明被拦的只是词面)', () => {
    for (const text of ['助手发布前要先请用户确认已备份。', '助手改动数据库前要先让拥有者确认。']) {
      const r = afterWith(text);
      expect(r.ok, `${text} ${JSON.stringify(r.errors)}`).toBe(true);
    }
  });
});
