// ownerbrief.ts — ownerBrief 核心模块(由 ownerbrief.mjs 迁移为 TypeScript)
//
// 说明:
// - 纯函数,无 I/O、无模型调用。模型调用只发生在 briefer / reviewer 两个阶段(见 owner-brief-runner.ts)。
// - JSDoc 类型提升为 interface/type;术语表与提示词是 TS 常量(见 glossary.ts / prompts.ts)。
// - 迁移之后在本文件内继续修订(输入句柄化、校验规则、模板兜底),与原模块不再逐字一致。
// - 生产调用方:OwnerBriefRunner(生成与校验)、projection.ts(审批简报的指纹、复核与模板兜底,
//   经 host-runtime 的审批读取进入 pd-console)。
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 1;
export const BRIEFER_CONTRACT_VERSION = 'owner-brief.briefer.v1';

// ───────────────────────── 类型 ─────────────────────────

export type GlossaryMode = 'rewrite' | 'tech' | 'watch';

/** 词表条目。`from`/`evidence`/`why`/`hint` 只用于提示词渲染与说明,不参与匹配。 */
export interface GlossaryEntry {
  id: string;
  mode: GlossaryMode;
  pattern: string;
  flags?: string;
  to?: string;
  hint?: string;
  why?: string;
  evidence?: string;
  from?: string;
}

export interface CompiledGlossaryEntry extends GlossaryEntry {
  re: RegExp;
}

export interface CompiledGlossary {
  entries: CompiledGlossaryEntry[];
  rewrite: CompiledGlossaryEntry[];
  tech: CompiledGlossaryEntry[];
  watch: CompiledGlossaryEntry[];
}

export interface OwnerBriefLimits {
  claim: number;
  lead: number;
  point: number;
  after: number;
  risk: number;
  reason: number;
  unknown: number;
  points: number;
  ordinaryRisks: number;
  totalRisks: number;
  unknowns: number;
  firstLayerTarget: number;
  firstLayerHard: number;
  latinRatio: number;
}

export type EnforcementChannel = 'prompt' | 'code_tool_hook' | 'defer_archive';
export type EnforcementKind = 'prompt_check' | 'code_check' | 'archive_only' | 'policy_check';

export interface EnforcementSpec {
  kind: EnforcementKind;
  /** false 表示控制台里文案不一致,需要团队择一后才算定稿。 */
  confirmed: boolean;
  text: string;
  source: string[];
}

/** 已知通道有具名属性;任意字符串通道查表可能得到 undefined,调用方以 `?? ENFORCEMENT.prompt` 兜底。 */
export interface EnforcementTable {
  readonly [channel: string]: EnforcementSpec | undefined;
  readonly prompt: EnforcementSpec;
  readonly code_tool_hook: EnforcementSpec;
  readonly defer_archive: EnforcementSpec;
  /** 规则策略(RulePolicy)。它与规则代码共用 code_tool_hook 通道,不是一个通道名;这里只存放它的文案约定(confirmed、来源)。 */
  readonly policy_check: EnforcementSpec;
}

/** 规则策略的起始力度(拥有者上线时选择;这里是系统的建议值)。 */
export type PolicyStart = 'observe' | 'remind' | 'block' | 'pushback';

/** 产物里的 suggestedEnforcement(系统建议,不是拥有者的决定)。 */
export interface SuggestedEnforcement {
  start: PolicyStart;
  /** 1–5,只在 start 为 remind 时允许;null 表示不升级。 */
  escalateAfterReminders: number | null;
  /** 0–3,每次会话可申辩的次数。 */
  waiverQuota: number;
}

/** 原则输入里的规则策略标记:字段存在即表示这是规则策略;suggested 为 null 表示没有可读的建议值。 */
export interface RulePolicyInput {
  suggested: SuggestedEnforcement | null;
}

export type Severity = 'low' | 'medium' | 'high';
export type MustKeepKind = 'owner_requirement_gap' | 'mismatch_finding' | 'derived_mechanism' | 'overlap' | 'conflict';
export type RiskKind = MustKeepKind | 'ordinary';
export type RecommendationAction = 'adopt' | 'decline' | 'defer' | 'none';
export type RecommendationBasis = 'evidence' | 'risk' | 'overlap' | 'none';

/** 来自 `owner-decision-view` 的原则视图(只列本模块用到的字段)。 */
export interface OwnerBriefPrinciple {
  id: string;
  /** 'candidate' = 待决定;其余视为已采用。以此为准,不信风险文字里的"候选/活跃"字样。 */
  status: string;
  statement: string;
  incident: string;
  expected: string;
  risks?: string[];
  channels?: string[];
  gaps?: string[];
  mismatches?: string[];
  nonApplicability?: string | null;
  /** 存在 ⇒ 这是规则策略(enforcement 为 policy_check);缺省 ⇒ 按 channels 取通道文案,与此前完全一致。 */
  rulePolicy?: RulePolicyInput;
}

export interface PrincipleRelations {
  overlapsPending: string[];
  overlapsActive: string[];
  conflicts: string[];
}

export interface RelationsResult {
  relations: Map<string, PrincipleRelations>;
  dataQuality: { selfReference: { id: string; riskIndex: number }[] };
}

export interface BrieferContext {
  principles: readonly OwnerBriefPrinciple[];
  relations?: ReadonlyMap<string, PrincipleRelations>;
  evaluatorDecision?: string | null;
  failedChecks?: string[];
  openMaterialGates?: number | null;
  /** 用于相关原则简称的术语改写;缺省则不改写。 */
  G?: CompiledGlossary;
}

export interface TemplatedContext {
  principles: readonly OwnerBriefPrinciple[];
  relations?: ReadonlyMap<string, PrincipleRelations>;
}

export interface EvidenceSentence {
  handle: string;
  text: string;
}

export interface BrieferRisk {
  handle: string;
  text: string;
  mustKeep: MustKeepKind | null;
  note?: 'self_reference';
}

export interface RelatedPrincipleView {
  handle: string;
  shortLabel: string;
  status: '待决定' | '已采用';
}

export interface BrieferFacts {
  channel: string;
  /** 这条原则所在的通道有没有自动评审(code_tool_hook / skill 有,prompt / defer_archive 没有)。没有时,评审结论永远是 null,不代表"评审还没给出"。 */
  evaluatorApplies: boolean;
  enforcement: { kind: EnforcementKind; text: string };
  evaluatorDecision: string | null;
  failedChecks: string[];
  openMaterialGates: number | null;
  overlapsWithPending: string[];
  overlapsWithActive: string[];
  conflictsWith: string[];
}

/** 序列化给模型的 briefer 输入。 */
export interface ModelBrieferInput {
  promptContractVersion: string;
  language: 'zh-CN';
  facts: BrieferFacts;
  principle: { statement: string; expectedBehavior: string; nonApplicability: string | null };
  evidence: EvidenceSentence[];
  risks: BrieferRisk[];
  related: RelatedPrincipleView[];
  allowList: string[];
  limits: OwnerBriefLimits;
}

/**
 * 简报来源的指纹:对**原始输入字段**(未经句柄化、未经术语改写的 statement / risks / incident)取哈希。
 * 生成版与模板版共用同一口径,判过期时可直接由原始数据重算。
 */
export interface DerivedFrom {
  statementHash: string;
  risksHash: string;
  incidentHash: string;
}

/** 校验器需要的输入:模型能看到的内容 + 系统算好的来源指纹(装配 OwnerBriefV1 时原样带入)。 */
export interface ValidatorInput extends ModelBrieferInput {
  derivedFrom: DerivedFrom;
  /** 仅规则策略:经校验的输入,供校验器核对模型文字是否与系统给出的执行说明矛盾。不序列化给模型。 */
  rulePolicy?: RulePolicyInput;
  /** 输入本身不合法时的结构化错误(目前只有规则策略输入)。非空时校验器直接拒绝。不序列化给模型。 */
  inputIssues?: ValidationIssue[];
}

/** 系统内部的 briefer 输入:比校验器版多一个句柄 → 内部 ID 的映射。 */
export interface BrieferInput extends ValidatorInput {
  /** 系统内部使用,不要序列化给模型。 */
  _relatedIds: Record<string, string>;
}

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface BriefPoint {
  text: string;
  ref: { label: string; targets: { kind: 'incident_sentence'; index: number }[] };
}

export interface BriefRiskSource {
  /** 生成版与模板版共用相同的来源序号。 */
  handle?: string;
  kind: RiskKind;
}

export interface BriefRisk {
  text: string;
  severity: Severity;
  kind: RiskKind;
  sources: BriefRiskSource[];
}

export interface OwnerBriefV1 {
  schemaVersion: number;
  language: 'zh-CN';
  origin: 'generated' | 'templated';
  derivedFrom: DerivedFrom;
  claim: string;
  /** 仅模板兜底版:claim 被截断过。 */
  claimClipped?: boolean;
  whatHappened: { lead: string; points: BriefPoint[] };
  /** executionNote:仅 policy_check,系统确定性生成的执行说明(模型不写、不改);界面应在 text 之外一并展示。 */
  afterAdoption: { text: string; enforcement: EnforcementKind; executionNote?: string };
  costAndRisk: BriefRisk[];
  recommendation: { action: RecommendationAction; basis: RecommendationBasis; reason: string };
  unknowns: string[];
  /** 仅模板版:输入不合法(目前只有规则策略输入)。存在时 validateTemplated 拒绝。 */
  inputIssues?: ValidationIssue[];
}

export type ValidateBriefResult =
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] }
  | { ok: true; errors: ValidationIssue[]; warnings: ValidationIssue[]; brief: OwnerBriefV1 };

export interface ReadGate {
  level: 'none' | 'acknowledge_risks' | 'read_full';
  reasons: string[];
}

export interface DisplaySegment {
  text: string;
  tech: boolean;
}

export interface ProhibitedHit {
  id: string;
  mode: GlossaryMode;
  samples: string[];
}

/** 文本类入参统一容忍 null/undefined(按空串处理),与原模块的 `String(x ?? '')` 一致。 */
type Text = string | null | undefined;

// ───────────────────────── 常量 ─────────────────────────

export const LIMITS: Readonly<OwnerBriefLimits> = Object.freeze({
  claim: 40, lead: 60, point: 40, after: 80, risk: 60, reason: 60, unknown: 50,
  points: 4, ordinaryRisks: 4, totalRisks: 6, unknowns: 3,
  firstLayerTarget: 200, firstLayerHard: 240,
  latinRatio: 0.15,
});

/** 模板兜底版的放宽上限:它是"整理过的原文",不是"重写过的简报"。 */
export const TEMPLATED_LIMITS: Readonly<OwnerBriefLimits> = Object.freeze({
  claim: 120, lead: 200, point: 160, after: 200, risk: 220, reason: 120, unknown: 120,
  points: 6, ordinaryRisks: 20, totalRisks: 20, unknowns: 3,
  firstLayerTarget: 600, firstLayerHard: 900, latinRatio: 1,
});

// 规则策略(policy_check)的执行说明:由代码确定性生成,模型不写、不改。
// 采用只是进入"试跑"(只记录,不提醒、不拦截);上线时的力度由拥有者选择。统一用"试跑"一词。
const POLICY_OPEN = '采用后,这条规则先进入试跑:只记录,不提醒、不拦截。';
const POLICY_NO_CHANNEL = '若所在平台没有提醒通道,「提醒」会降为只观察,也不会升级。';
const POLICY_TAIL = '上线后,助手若认为不适用,可在您设定的次数内写理由申辩,理由会留给您事后审阅。';

function policyEnforcementText(suggested: SuggestedEnforcement | null): string {
  if (suggested === null) return `${POLICY_OPEN}上线时的力度由您选择。${POLICY_NO_CHANNEL}${POLICY_TAIL}`;
  const tail = suggested.waiverQuota === 0 ? '按建议设置不可申辩。' : POLICY_TAIL;
  if (suggested.start === 'pushback') return POLICY_OPEN + '系统建议在回合结束时退回补充。是否上线由您另行决定。';
  if (suggested.start === 'observe') return `${POLICY_OPEN}要不要上线、上线时用什么力度,由您之后另行决定;系统建议「只观察」。${tail}`;
  if (suggested.start === 'block') return `${POLICY_OPEN}上线时的力度由您选择;系统建议「拦截」,上线后才会真的拦下相关动作。${tail}`;
  const escalation = suggested.escalateAfterReminders === null ? '不升级' : `同一会话内提醒送达 ${suggested.escalateAfterReminders} 次后，下次触发升级为拦截`;
  const quota = suggested.waiverQuota === 0 ? ';不可申辩' : `;每次会话可申辩 ${suggested.waiverQuota} 次`;
  return `${POLICY_OPEN}上线时的力度由您选择;系统建议「提醒」(${escalation}${quota})。${POLICY_NO_CHANNEL}${suggested.waiverQuota === 0 ? '' : POLICY_TAIL}`;
}

/**
 * 审批通道 → "采用后会怎样"。
 * 文案取自 2.13.1 控制台已有的中文文案,不自己发明。
 * confirmed:false 表示控制台里有两处文案对 prompt 通道的描述不一致,需要团队确认后择一(见自查报告 #6)。
 */
export const ENFORCEMENT: EnforcementTable = Object.freeze({
  prompt: {
    kind: 'prompt_check', confirmed: false,
    text: '采用后进入提示原则的激活流程,PD 会把这条原则提供给助手参考,不会强制拦截;实际能否送达,还要看助手所在的平台和容量限制。',
    source: ['pages.focus.workbench.promptConsequence', 'pages.review(采用后会怎样): "PD 会在合适的时候用这条原则提醒助手,不会强制拦截"', 'pages.review.execution.prompt1/prompt2: "每次回复前对照这条原则;偏离会先调整"'],
  },
  code_tool_hook: {
    kind: 'code_check', confirmed: false,
    text: '采用的是一份执行方案,不等于正式上线,观察和上线是另外的决定。上线后可能拦截符合规则的操作，具体范围请核对完整材料。',
    source: ['pages.focus.workbench.ruleConsequence', 'pages.review.execution.code1/code2'],
  },
  defer_archive: {
    kind: 'archive_only', confirmed: true,
    text: '这条原则不会立刻执行,只作为记录保存,随时可以再启用。',
    source: ['pages.review.execution.archive1/archive2'],
  },
  /**
   * 规则策略。文案随建议值变化,这里的 text 是"没有可读建议值"那一档;其余档位由 policyEnforcementText 生成。
   * confirmed:false:文案来自源码阅读(采用只进影子、live 才按拥有者选的力度生效、提醒按会话计数、申辩由助手发起),
   * 没有在真实宿主上验证"提醒确实送达",也还没有经团队确认。
   */
  policy_check: {
    kind: 'policy_check', confirmed: false,
    text: policyEnforcementText(null),
    source: ['rule-policy.ts PolicyEnforcement(拥有者的决定)', 'activation-dispatcher.ts buildShadowOwnerBinding(采用只进影子)', 'production-policy-gate.ts(shadow/challenger 只记账)', 'policy-evaluator.ts enforcementTier(提醒升级)', 'pd mode waive(申辩)'],
  },
});

// ───────────────────────── 基础工具 ─────────────────────────

export const cp = (s: unknown): number => Array.from(String(s ?? '')).length; // 按 Unicode 码点计
export const sha = (s: unknown): string => createHash('sha256').update(String(s ?? ''), 'utf8').digest('hex').slice(0, 16);

/**
 * 来源指纹的唯一口径:生成版与模板版都经由这里,不会各算各的。
 * risksHash 覆盖三类风险来源的**原始文字**:gaps、mismatches、risks。
 *  - gaps 与 mismatches 都为空时,与只有 risks 的口径完全一致:sha(risks 用 \n 连接)。
 *  - 只要有一个非空,按固定顺序 gaps、mismatches、risks 各自用 \n 连接,三段之间用 \u0000 分隔,空段保留位置。
 *    这样同一句话放在 gaps、mismatches 还是 risks 里,哈希互不相同。
 */
const hashSourceFields = (p: Pick<OwnerBriefPrinciple, 'statement' | 'risks' | 'incident' | 'gaps' | 'mismatches'>): DerivedFrom => {
  const gaps = p.gaps ?? [];
  const mismatches = p.mismatches ?? [];
  const risks = JSON.stringify(p.risks ?? []);
  const riskSource = gaps.length === 0 && mismatches.length === 0 ? risks : JSON.stringify({ gaps, mismatches, risks });
  return { statementHash: sha(p.statement), risksHash: sha(riskSource), incidentHash: sha(p.incident) };
};

const err = (code: string, path: string, message: string): ValidationIssue => ({ code, path, message });

type RulePolicyRead =
  | { state: 'absent' }
  | { state: 'ok'; value: RulePolicyInput }
  | { state: 'invalid'; issues: ValidationIssue[] };

const POLICY_STARTS: readonly PolicyStart[] = ['observe', 'remind', 'block', 'pushback'];
const isPlainRecord = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
const ownValue = (o: object, k: string): unknown => Object.getOwnPropertyDescriptor(o, k)?.value;
const isIntIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * 读取并严格校验原则输入里的 rulePolicy(来自产物 JSON,不可信)。不抛异常。
 * 不合法就报错(R1,path 指到字段),不会悄悄降级成"没有建议值":降级会让拥有者以为系统没有给出建议。
 * 规则与核心包的 validatePolicyEnforcement 一致:start 三选一;escalateAfterReminders 为 null 或 1–5 的整数,且只在 remind 时允许;waiverQuota 为 0–3 的整数。
 */
function readRulePolicyInput(raw: unknown): RulePolicyRead {
  if (raw === undefined) return { state: 'absent' };
  const issues: ValidationIssue[] = [];
  const bad = (path: string, message: string): void => { issues.push(err('R1', path, message)); };
  if (!isPlainRecord(raw)) return { state: 'invalid', issues: [err('R1', 'rulePolicy', 'rulePolicy 必须是对象 { suggested }')] };
  for (const k of Object.keys(raw)) if (k !== 'suggested') bad(`rulePolicy.${k}`, `不认识的字段「${k}」`);
  if (!Object.hasOwn(raw, 'suggested')) { bad('rulePolicy.suggested', '缺少 suggested(没有建议值时请显式写 null)'); return { state: 'invalid', issues }; }
  const suggested = ownValue(raw, 'suggested');
  if (suggested === null) return issues.length > 0 ? { state: 'invalid', issues } : { state: 'ok', value: { suggested: null } };
  if (!isPlainRecord(suggested)) { bad('rulePolicy.suggested', 'suggested 必须是对象或 null'); return { state: 'invalid', issues }; }
  for (const k of Object.keys(suggested)) if (k !== 'start' && k !== 'escalateAfterReminders' && k !== 'waiverQuota') bad(`rulePolicy.suggested.${k}`, `不认识的字段「${k}」`);
  for (const k of ['start', 'escalateAfterReminders', 'waiverQuota']) if (!Object.hasOwn(suggested, k)) bad(`rulePolicy.suggested.${k}`, `缺少字段「${k}」`);
  const start = ownValue(suggested, 'start');
  const escalate = ownValue(suggested, 'escalateAfterReminders');
  const quota = ownValue(suggested, 'waiverQuota');
  const startOk = POLICY_STARTS.some((x) => x === start);
  if (Object.hasOwn(suggested, 'start') && !startOk) bad('rulePolicy.suggested.start', 'start 必须是 observe / remind / block / pushback 之一');
  const escalateOk = escalate === null || isIntIn(escalate, 1, 5);
  if (Object.hasOwn(suggested, 'escalateAfterReminders') && !escalateOk) bad('rulePolicy.suggested.escalateAfterReminders', 'escalateAfterReminders 必须是 null 或 1–5 的整数');
  if (startOk && start !== 'remind' && escalate !== null && escalateOk) bad('rulePolicy.suggested.escalateAfterReminders', 'escalateAfterReminders 只在 start 为 remind 时允许');
  if (Object.hasOwn(suggested, 'waiverQuota') && !isIntIn(quota, 0, 3)) bad('rulePolicy.suggested.waiverQuota', 'waiverQuota 必须是 0–3 的整数');
  if (issues.length > 0) return { state: 'invalid', issues };
  if (!POLICY_STARTS.some((x) => x === start) || !(escalate === null || isIntIn(escalate, 1, 5)) || !isIntIn(quota, 0, 3)) return { state: 'invalid', issues: [err('R1', 'rulePolicy.suggested', 'suggested 不合法')] };
  const startValue: PolicyStart = start === 'pushback' ? 'pushback' : start === 'remind' ? 'remind' : start === 'block' ? 'block' : 'observe';
  return { state: 'ok', value: { suggested: { start: startValue, escalateAfterReminders: escalate, waiverQuota: quota } } };
}

/** 一条规则策略输入对应的 enforcement(kind + 执行说明)。 */
function policyEnforcementOf(read: RulePolicyRead): { kind: 'policy_check'; text: string } | null {
  if (read.state === 'absent') return null;
  return { kind: 'policy_check', text: policyEnforcementText(read.state === 'ok' ? read.value.suggested : null) };
}

export function compileGlossary(g: { readonly entries: readonly GlossaryEntry[] }): CompiledGlossary {
  const entries = g.entries.map((e) => ({ ...e, re: new RegExp(e.pattern, e.flags ?? 'g') }));
  const byMode = (m: GlossaryMode) => entries.filter((e) => e.mode === m);
  return { entries, rewrite: byMode('rewrite'), tech: byMode('tech'), watch: byMode('watch') };
}

const freshRe = (re: RegExp): RegExp => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');

/** 把必须改写的词按词表改写。返回新文本与命中记录。 */
export function applyGlossary(text: Text, G: CompiledGlossary): { text: string; applied: { id: string; count: number }[] } {
  let out = String(text ?? '');
  const applied: { id: string; count: number }[] = [];
  for (const e of G.rewrite) {
    let n = 0;
    out = out.replace(freshRe(e.re), () => { n += 1; return e.to ?? ''; });
    if (n > 0) applied.push({ id: e.id, count: n });
  }
  // 改写后清理空白:只去掉"汉字/中文标点 与 汉字/中文标点"之间的空格("当 拥有者 使用" → "当拥有者使用"),保留 "PD 的" 这类中英之间的空格
  out = out.replace(/\s{2,}/g, ' ').replace(/\s+([，。；：、）])/g, '$1').replace(/(?<=[\u4e00-\u9fff，。；：、（）「」“”])\s+(?=[\u4e00-\u9fff，。；：、（）「」“”])/g, '');
  return { text: out.trim(), applied };
}

/** 从来源材料里提取"允许原样保留"的域名(逐字出现在材料里的网址)。 */
export function extractAllowList(texts: readonly Text[]): string[] {
  const set = new Set<string>();
  for (const t of texts) {
    for (const m of String(t ?? '').matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?:[^\s，。；）)（(]*)/gi)) {
      set.add((m[1] ?? '').toLowerCase());
      set.add(m[0].replace(/[，。；）)（(].*$/, '').toLowerCase());
    }
  }
  return [...set];
}

function stripAllowed(text: Text, allowList: readonly string[]): string {
  let out = String(text ?? '');
  for (const a of [...allowList].sort((x, y) => y.length - x.length)) {
    out = out.split(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join('');
  }
  return out;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const sameId = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/** 已知原则 ID 的前 8 位(小写十六进制);不是 8 位十六进制的 ID 忽略。 */
const knownPrefixes = (knownIds: readonly string[]): Set<string> =>
  new Set(knownIds.map((id) => id.slice(0, 8).toLowerCase()).filter((x) => /^[0-9a-f]{8}$/.test(x)));
/** 独立的 8 位十六进制串(左侧不是十六进制字符或连字符,右侧不是十六进制字符);不区分大小写。 */
const PREFIX_CANDIDATE_RE = /(?<![0-9a-f-])[0-9a-f]{8}(?![0-9a-f])/gi;
/** 文本里恰好等于某条已知原则 ID 前 8 位的 8 位串(小写、按出现顺序、去重);完整 UUID 先剔除。 */
const knownPrefixTokens = (t: string, knownIds: readonly string[]): string[] => {
  const prefixes = knownPrefixes(knownIds);
  return [...new Set([...t.replace(UUID_RE, ' ').matchAll(PREFIX_CANDIDATE_RE)].map((m) => m[0].toLowerCase()).filter((x) => prefixes.has(x)))];
};
/** 用于替换文字中某个引用的正则。前缀识别得到的引用只替换"独立的 8 位串",不伤及更长的数字(如订单号)。 */
const refRegExp = (ref: string, bounded: boolean): RegExp =>
  bounded ? new RegExp(`(?<![0-9a-f-])${ref}(?![0-9a-f])`, 'gi') : new RegExp(ref.replace(/[-]/g, '\\-'), 'gi');

/**
 * 找出正文里不该出现的东西(技术标识、必须改写的词、句柄泄漏)。
 * 传入 knownIds(已知原则 ID 列表)时,另外检出"恰好等于某条已知原则 ID 前 8 位"的 8 位串(id: known-principle-prefix),
 * 已被其他规则命中的不重复报。不传时行为与原来完全一致。
 */
// eslint-disable-next-line @typescript-eslint/max-params -- 前三个参数保持原签名,第 4 个是可选的已知原则 ID
export function findProhibited(text: Text, G: CompiledGlossary, allowList: readonly string[] = [], knownIds?: readonly string[]): ProhibitedHit[] {
  const t = stripAllowed(text, allowList);
  const hits: ProhibitedHit[] = [];
  for (const e of [...G.tech, ...G.rewrite]) {
    const m = t.match(freshRe(e.re));
    if (m) hits.push({ id: e.id, mode: e.mode, samples: [...new Set(m)].slice(0, 3) });
  }
  const leak = t.match(/〔[^〕]*〕|\b[EPR]\d{1,2}\b/g);
  if (leak) hits.push({ id: 'handle-leak', mode: 'tech', samples: [...new Set(leak)].slice(0, 3) });
  if (knownIds !== undefined) {
    const seen = hits.flatMap((h) => h.samples.map((x) => x.toLowerCase()));
    const extra = knownPrefixTokens(t, knownIds).filter((x) => !seen.some((x2) => x2.includes(x)));
    if (extra.length > 0) hits.push({ id: 'known-principle-prefix', mode: 'tech', samples: extra.slice(0, 3) });
  }
  return hits;
}

export function findWatch(text: Text, G: CompiledGlossary): { id: string; hint: string | undefined; count: number }[] {
  const out: { id: string; hint: string | undefined; count: number }[] = [];
  for (const e of G.watch) {
    const m = String(text ?? '').match(freshRe(e.re));
    if (m) out.push({ id: e.id, hint: e.hint, count: m.length });
  }
  return out;
}

/** 界面显示用:把文本切成 [{text, tech}],技术标识用等宽样式显示,不丢弃内容。直接对应缺陷 D-01。 */
export function displaySegments(text: Text, G: CompiledGlossary): DisplaySegment[] {
  const s = String(text ?? '');
  const spans: [number, number][] = [];
  for (const e of G.tech) {
    for (const m of s.matchAll(freshRe(e.re))) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]); else merged.push([sp[0], sp[1]]);
  }
  const out: DisplaySegment[] = [];
  let pos = 0;
  for (const [a, b] of merged) {
    if (a > pos) out.push({ text: s.slice(pos, a), tech: false });
    out.push({ text: s.slice(a, b), tech: true });
    pos = b;
  }
  if (pos < s.length) out.push({ text: s.slice(pos), tech: false });
  return out;
}

export function splitSentences(text: Text): string[] {
  const t = String(text ?? '').replace(/^【[^】]*】\s*/, '').trim();
  return t.split(/(?<=[。！？!?；;])|\n+/).map((x) => x.trim()).filter(Boolean);
}

// ───────────────────────── 风险分类与重叠 ─────────────────────────

const SHORT_RE = /(?<![0-9a-f-])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8}(?![0-9a-f])/g;

/**
 * 抽取文字里对原则的引用(完整 UUID,以及同时含字母和数字的 8 位短 ID)。
 * 传入 knownIds(已知原则 ID 列表)时,一个编号只有恰好指向其中一条原则才算原则引用:
 *  - "恰好等于某条已知原则 ID 前 8 位"的 8 位串按前缀识别;
 *  - 其余 8 位串(日期、电话、订单号等)不识别;
 *  - 不指向任何已知原则的完整 UUID(会话、任务、候选等编号)也不识别。
 * 材料里除原则以外还有许多 UUID。把这种编号当成原则,会让一条风险凭空变成"重叠",模板还会把它
 * 改写成"另一条候选原则"——那是改写事实。不传 knownIds 时行为与原来完全一致。
 */
export function extractPrincipleRefs(text: Text, knownIds?: readonly string[]): string[] {
  const t = String(text ?? '');
  const full = [...t.matchAll(UUID_RE)].map((m) => m[0].toLowerCase());
  const shortOnly = [...t.replace(UUID_RE, ' ').matchAll(SHORT_RE)].map((m) => m[0].toLowerCase());
  if (knownIds === undefined) return [...new Set([...full, ...shortOnly])];
  const resolvable = (ref: string): boolean => knownIds.filter((id) => sameId(id.toLowerCase(), ref)).length === 1;
  return [...new Set([...full, ...knownPrefixTokens(t, knownIds)].filter(resolvable))];
}

export const MUST_KEEP: readonly MustKeepKind[] = Object.freeze(['owner_requirement_gap', 'mismatch_finding', 'derived_mechanism', 'overlap', 'conflict'] as const);
const KIND_PRIORITY: readonly RiskKind[] = ['owner_requirement_gap', 'mismatch_finding', 'derived_mechanism', 'overlap', 'conflict', 'ordinary'];
const SEVERITY_FLOOR: Readonly<Record<RiskKind, Severity>> = { owner_requirement_gap: 'medium', mismatch_finding: 'medium', derived_mechanism: 'medium', overlap: 'medium', conflict: 'medium', ordinary: 'low' };
const SEV_RANK: Readonly<Record<Severity, number>> = { low: 0, medium: 1, high: 2 };

const isMustKeep = (kind: RiskKind): kind is MustKeepKind => MUST_KEEP.some((k) => k === kind);

/** 按文字给一条风险定类(缺口和不匹配发现由系统从结构化字段直接标,不走这里)。 */
export function classifyRisk(text: Text, known: { kind?: RiskKind; knownIds?: readonly string[] } = {}): RiskKind {
  const t = String(text ?? '');
  if (known.kind) return known.kind;
  if (/^\s*derived_mechanism\s*:/i.test(t)) return 'derived_mechanism';
  if (/^\s*\[principle_pain_mismatch\]/i.test(t)) return 'mismatch_finding';
  const refs = extractPrincipleRefs(t, known.knownIds);
  if (refs.length > 0) {
    if (/重叠|重复|合并|冗余|强化/.test(t)) return 'overlap';
    if (/冲突|矛盾|抵触|张力|相悖/.test(t)) return 'conflict';
    return 'overlap';
  }
  return 'ordinary';
}

/**
 * 对全部原则计算关系,并报告上游数据质量问题(风险文字引用了自己)。
 *  - overlapsPending:与"待决定"的原则重叠。含对称闭包(只在两条都是待决定时补)。这是队列里要成组的。
 *  - overlapsActive :与"已采用"的原则重叠。只是"可能重复",不触发成组,也不强制"先放放"。
 *  - conflicts      :冲突/张力,不论对方状态。
 * 状态以 principle.status 为准,不信风险文字里的"候选/活跃"字样(真实数据里有写反的)。
 */
export function computeRelations(principles: readonly OwnerBriefPrinciple[]): RelationsResult {
  const acc = new Map(principles.map((p) => [p.id, { overlapsPending: new Set<string>(), overlapsActive: new Set<string>(), conflicts: new Set<string>() }] as const));
  const slot = (id: string) => {
    const v = acc.get(id);
    if (v === undefined) throw new Error(`computeRelations: no accumulator for principle ${id}`);
    return v;
  };
  const dq: RelationsResult['dataQuality'] = { selfReference: [] };
  const resolve = (ref: string): OwnerBriefPrinciple | null => principles.find((q) => sameId(q.id.toLowerCase(), ref)) ?? null;
  const pending = (q: OwnerBriefPrinciple): boolean => q.status === 'candidate';
  const knownIds = principles.map((q) => q.id);
  for (const p of principles) {
    (p.risks ?? []).forEach((r, i) => {
      const kind = classifyRisk(r, { knownIds });
      if (kind !== 'overlap' && kind !== 'conflict') return;
      for (const ref of extractPrincipleRefs(r, knownIds)) {
        const other = resolve(ref);
        if (other === null) continue;
        if (other.id === p.id) { dq.selfReference.push({ id: p.id, riskIndex: i }); continue; }
        if (kind === 'conflict') { slot(p.id).conflicts.add(other.id); continue; }
        (pending(other) ? slot(p.id).overlapsPending : slot(p.id).overlapsActive).add(other.id);
        if (pending(p) && pending(other)) slot(other.id).overlapsPending.add(p.id);
      }
    });
  }
  const out = new Map<string, PrincipleRelations>();
  for (const [id, v] of acc) out.set(id, { overlapsPending: [...v.overlapsPending], overlapsActive: [...v.overlapsActive], conflicts: [...v.conflicts] });
  return { relations: out, dataQuality: dq };
}

export function shortLabel(statement: Text, G?: CompiledGlossary): string {
  let s = String(statement ?? '').replace(/^确立[^:：]{0,12}[:：]\s*/, '').trim();
  s = s.split(/[，,；;。（(]/)[0] ?? '';
  if (G) s = applyGlossary(s, G).text;
  return Array.from(s).slice(0, 24).join('');
}

// ───────────────────────── briefer 输入 ─────────────────────────

/** 有自动评审的通道。其余通道(prompt、defer_archive)没有评审,评审结论恒为 null。 */
const EVALUATOR_CHANNELS: ReadonlySet<string> = new Set(['code_tool_hook', 'skill']);

/**
 * S17:一句 unknowns 是否把"没有自动评审"说成了"评审还没出结果"。
 *  A  评审…还没/尚未/没有 + 给出/完成/结论/结果(例:自动评审没有给出结论、评审尚未完成)
 *  B  还没/尚未/没有 + 给出/拿到/获得 … 结论/结果,且句中提到评审/评估/系统/自动(例:PD 尚未对它给出评审结论、未获得系统结论)
 *  C  评审(的)结论/结果 + 未知/待定/缺失(例:评审结果未知)
 * "这条通道没有自动评审""没有系统的评估结论""无法给出评审结论"这类如实的话不命中。
 */
const REVIEW_PENDING_A = /(评审|评估)[^,。;；]{0,8}(还没有?|尚未|未曾?|没有?)[^,。;；]{0,4}(给出|拿到|得出|获得|出具|完成|出|结论|结果)/;
const REVIEW_PENDING_B = /(还没有?|尚未|未曾?|没有?)[^,。;；]{0,4}(给出|拿到|得出|获得|出具)[^,。;；]{0,8}(结论|结果)/;
const REVIEW_PENDING_C = /(评审|评估)(的)?(结论|结果)(还)?(未知|待定|未出|没出|缺失|未给出)/;
function claimsReviewPending(text: string): boolean {
  return REVIEW_PENDING_A.test(text) || (REVIEW_PENDING_B.test(text) && /评审|评估|系统|自动/.test(text)) || REVIEW_PENDING_C.test(text);
}

/**
 * 构建喂给 briefer 的输入。关键设计:模型从不接触、也不输出任何内部 ID。
 *  - 事件概述按句拆成 E1..En,模型用句柄引用;
 *  - 风险列表固定顺序 R1..Rn(缺口 → 不匹配 → 其余),带系统判定的 mustKeep 类别;
 *  - 风险文字里的原则 ID 被替换成 〔P1〕 / 〔本条〕;
 *  - 白名单域名由系统从来源材料里提取。
 */
export function buildBrieferInput(p: OwnerBriefPrinciple, ctx: BrieferContext): BrieferInput {
  const relations = ctx.relations ?? computeRelations(ctx.principles).relations;
  const rel = relations.get(p.id) ?? { overlapsPending: [], overlapsActive: [], conflicts: [] };
  const related: { id: string; handle: string; shortLabel: string; status: '待决定' | '已采用' }[] = [];
  const handleOf = (id: string): string => {
    let h = related.find((r) => r.id === id);
    if (!h) {
      const other = ctx.principles.find((q) => q.id === id);
      h = { id, handle: `P${related.length + 1}`, shortLabel: shortLabel(other?.statement ?? '', ctx.G), status: other?.status === 'candidate' ? '待决定' : '已采用' };
      related.push(h);
    }
    return h.handle;
  };
  for (const id of [...rel.overlapsPending, ...rel.overlapsActive, ...rel.conflicts]) handleOf(id);

  const evidence: EvidenceSentence[] = splitSentences(p.incident).map((text, i) => ({ handle: `E${i + 1}`, text }));
  const risks: BrieferRisk[] = [];
  const knownIds = [...new Set([p.id, ...ctx.principles.map(q => q.id)])];
  const push = (text: string, known?: { kind?: RiskKind }): void => {
    let shown = String(text);
    let selfRef = false;
    const legacyRefs = extractPrincipleRefs(shown);
    for (const ref of extractPrincipleRefs(shown, knownIds)) {
      const other = ctx.principles.find((q) => sameId(q.id.toLowerCase(), ref));
      const re = refRegExp(ref, !legacyRefs.includes(ref));
      if (other && other.id === p.id) { selfRef = true; shown = shown.split(re).join('〔本条〕'); }
      else if (other) { shown = shown.split(re).join(`〔${handleOf(other.id)}〕`); }
    }
    shown = shown.replace(/^\s*derived_mechanism\s*:\s*/i, '');
    const kind = classifyRisk(text, { ...known, knownIds });
    risks.push({ handle: `R${risks.length + 1}`, text: shown, mustKeep: isMustKeep(kind) ? kind : null, ...(selfRef ? { note: 'self_reference' as const } : {}) });
  };
  (p.gaps ?? []).forEach((t) => push(t, { kind: 'owner_requirement_gap' }));
  (p.mismatches ?? []).forEach((t) => push(t, { kind: 'mismatch_finding' }));
  (p.risks ?? []).forEach((t) => push(t));

  const policyRead = readRulePolicyInput(p.rulePolicy);
  const policyEnf = policyEnforcementOf(policyRead);
  // 规则策略固定走 code_tool_hook 通道(与规则代码共用),不论 channels 怎么写。
  const channel = policyEnf !== null ? 'code_tool_hook' : (p.channels ?? ['prompt'])[0] ?? 'prompt';
  const enf = policyEnf ?? ENFORCEMENT[channel] ?? ENFORCEMENT.prompt;
  // Only data fields cross the model boundary. Never serialize raw identifiers in prose.
  const clean = (text: string) => {
    let result = text.replace(UUID_RE, '〔内部编号〕');
    for (const id of knownPrefixTokens(result, knownIds)) result = result.replace(refRegExp(id, true), '〔内部编号〕');
    return result;
  };
  const allowList = extractAllowList([p.incident, p.expected, p.statement].map(clean));
  return {
    promptContractVersion: BRIEFER_CONTRACT_VERSION,
    language: 'zh-CN',
    facts: {
      channel,
      evaluatorApplies: EVALUATOR_CHANNELS.has(channel),
      enforcement: { kind: enf.kind, text: enf.text },
      evaluatorDecision: ctx.evaluatorDecision ?? null,
      failedChecks: (ctx.failedChecks ?? []).map(clean),
      openMaterialGates: ctx.openMaterialGates === undefined ? 0 : ctx.openMaterialGates,
      overlapsWithPending: rel.overlapsPending.map(handleOf),
      overlapsWithActive: rel.overlapsActive.map(handleOf),
      conflictsWith: rel.conflicts.map(handleOf),
    },
    principle: { statement: clean(p.statement), expectedBehavior: clean(p.expected), nonApplicability: p.nonApplicability ? clean(p.nonApplicability) : null },
    evidence: evidence.map(e => ({ ...e, text: clean(e.text) })),
    risks: risks.map(r => ({ ...r, text: clean(r.text) })),
    related: related.map(({ handle, shortLabel: l, status }) => ({ handle, shortLabel: clean(l), status })),
    allowList,
    limits: LIMITS,
    derivedFrom: hashSourceFields(p),
    ...(policyRead.state === 'ok' ? { rulePolicy: policyRead.value } : {}),
    ...(policyRead.state === 'invalid' ? { inputIssues: policyRead.issues } : {}),
    _relatedIds: Object.fromEntries(related.map((r) => [r.handle, r.id])), // 系统内部使用,不要序列化给模型
  };
}

/** 序列化给模型的版本:去掉系统内部字段(句柄映射、来源指纹、规则策略校验结果、输入错误)。 */
export const toModelInput = (input: BrieferInput): ModelBrieferInput => {
  const { _relatedIds, derivedFrom, rulePolicy, inputIssues, ...rest } = input;
  void _relatedIds; void derivedFrom; void rulePolicy; void inputIssues;
  return rest;
};

// ───────────────────────── 校验 ─────────────────────────

const OUTPUT_KEYS = ['claim', 'lead', 'points', 'afterAdoption', 'risks', 'recommendation', 'unknowns'];
const SYSTEM_KEYS = ['kind', 'enforcement', 'origin', 'derivedFrom', 'overlapsWith', 'readGate', 'schemaVersion', 'language'];
const STOP = new Set(['的是', '可以', '进行', '一个', '没有', '需要', '因此', '之前', '之后', '以及', '或者', '如果', '这个', '我们', '他们', '已经', '会在', '不会', '必须', '应该', '并且', '其中', '对于', '通过']);

function grams(s: string, G: CompiledGlossary): Set<string> {
  const t = applyGlossary(s, G).text.replace(/[\s\p{P}\p{S}]/gu, '');
  const chars = [...t];
  const out = new Set<string>();
  for (let i = 0; i < chars.length - 1; i += 1) {
    const bg = chars.slice(i, i + 2).join('');
    if (/[\u4e00-\u9fff]{2}/.test(bg) && !STOP.has(bg)) out.add(bg);
  }
  for (const w of (applyGlossary(s, G).text.toLowerCase().match(/[a-z]{4,}/g) ?? [])) out.add(w);
  return out;
}

/** 依据核对:点文字与所引用句子要有最低限度的词面重合。这是弱检查,抓不到意思走样,那一类交给评审员。 */
export function anchorOverlap(pointText: string, evidenceTexts: readonly string[], G: CompiledGlossary): { shared: number; need: number; ok: boolean } {
  const a = grams(pointText, G);
  const b = new Set<string>(); evidenceTexts.forEach((e) => grams(e, G).forEach((g) => b.add(g)));
  let shared = 0; a.forEach((g) => { if (b.has(g)) shared += 1; });
  const need = Math.min(3, Math.max(2, Math.ceil(a.size * 0.25)));
  return { shared, need, ok: shared >= need };
}


// 规则策略(policy_check)下,模型写的"采用后会怎样"要满足的约束。固定文案由系统给出(见 policyEnforcementText),模型不复述、不改写。
const NEG_REMIND = /不会提醒|不提醒|没有提醒|不再提醒/g;
const NEG_LIVE = /尚未生效|还没生效|还没有生效|未生效|不会生效|不会立即生效|不会马上生效|不会立刻生效|尚未上线|还没上线|未上线|不会上线|尚未启用|未启用|不会启用/g;
const LIVE_CLAIM = /已生效|已经生效|正式生效|立即生效|马上生效|立刻生效|开始生效|已上线|已经上线|已启用|已经启用|正在执行|开始执行|(采用|批准|通过)后[^。;,，；]{0,8}(生效|上线|启用|执行|检查)/;
const NEG_WAIVER = /不可申辩|不能申辩|不允许申辩|不得申辩|不可以申辩|没有申辩|不会有申辩|申辩\s*0\s*次/g;
const TIER_NAME: Readonly<Record<PolicyStart, string>> = { observe: '只观察', remind: '提醒', block: '拦截', pushback: '退回补充' };

function policyAfterAdoptionIssues(text: string, suggested: SuggestedEnforcement | null): [string, string][] {
  const out: [string, string][] = [];
  if (/提醒/.test(text.replace(NEG_REMIND, ''))) out.push(['S14', '采用只是先试跑,不会提醒。提醒与否由系统给出的执行说明交代,请不要写"采用后会提醒"']);
  if (LIVE_CLAIM.test(text.replace(NEG_LIVE, ''))) out.push(['S15', '采用后只是先试跑,上线要另行决定。不得写成"已生效""立即生效"或"采用后就开始执行"']);
  for (const m of text.matchAll(/建议[^。;,，；]{0,6}?「?(只观察|提醒|拦截)/g)) {
    if (suggested === null || TIER_NAME[suggested.start] !== m[1]) out.push(['S16', suggested === null ? '系统没有给出建议的力度,不要写"系统建议……"' : `系统建议的力度是「${TIER_NAME[suggested.start]}」,与你写的「${m[1] ?? ''}」不符`]);
  }
  for (const m of text.matchAll(/申辩\s*(\d+)\s*次/g)) {
    if (suggested === null || Number(m[1]) !== suggested.waiverQuota) out.push(['S16', suggested === null ? '系统没有给出建议的申辩次数,不要写具体次数' : `系统建议的申辩次数是 ${suggested.waiverQuota} 次,与你写的 ${m[1] ?? ''} 次不符`]);
  }
  for (const m of text.matchAll(/忽略\s*(\d+)\s*次/g)) {
    if (suggested === null || suggested.escalateAfterReminders === null || Number(m[1]) !== suggested.escalateAfterReminders) out.push(['S16', '升级次数与系统给出的执行说明不符(只有"提醒"档才有升级次数;没有建议值时不要写具体次数)']);
  }
  if (suggested !== null && suggested.waiverQuota === 0 && /申辩/.test(text.replace(NEG_WAIVER, ''))) out.push(['S16', '系统建议的申辩次数是 0 次(不可申辩),不要写助手可以申辩']);
  if (suggested !== null && suggested.escalateAfterReminders !== null && /不会升级|不升级|永不升级/.test(text)) out.push(['S16', `系统建议忽略 ${suggested.escalateAfterReminders} 次后升级,不要写"不升级"`]);
  return out;
}

/**
 * 模型输出里被 S1 逐项检查过的形状:文本字段、数组元素(含 `unknowns[]`、`points[].evidence[]`、`risks[].from[]`)
 * 的类型都已在 S1 阶段验证,通过 S1 之后才按这个形状使用。
 */
function record(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function validShape(x: Record<string, unknown>): x is Record<string, unknown> & ClaimedBriefOutput {
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every((v: unknown) => typeof v === 'string');
  const r = x.recommendation;
  return typeof x.claim === 'string' && typeof x.lead === 'string' && typeof x.afterAdoption === 'string'
    && record(r) && ['reason','action','basis'].every(k => Object.hasOwn(r,k) && typeof r[k] === 'string')
    && ['adopt','decline','defer','none'].includes(String(r.action)) && ['evidence','risk','overlap','none'].includes(String(r.basis))
    && strings(x.unknowns)
    && Array.isArray(x.risks) && x.risks.every((v: unknown) => record(v) && Object.hasOwn(v,'text') && typeof v.text === 'string'
      && Object.hasOwn(v,'from') && strings(v.from) && Object.hasOwn(v,'severity') && (v.severity === 'low' || v.severity === 'medium' || v.severity === 'high'))
    && Array.isArray(x.points) && x.points.every((v: unknown) => record(v) && Object.hasOwn(v,'text') && typeof v.text === 'string' && Object.hasOwn(v,'evidence') && strings(v.evidence));
}
interface ClaimedBriefOutput {
  claim: string;
  lead: string;
  points: { text: string; evidence: string[] }[];
  afterAdoption: string;
  risks: { text: string; severity: Severity; from: string[] }[];
  recommendation: { action: RecommendationAction; basis: RecommendationBasis; reason: string };
  unknowns: string[];
}

/**
 * 校验模型输出,并在通过时装配成 OwnerBriefV1。
 * `out` 是模型产出的不可信数据:这里先逐项做运行时检查(S1),通过后才按 ClaimedBriefOutput 使用。
 */
// eslint-disable-next-line @typescript-eslint/max-params -- 与迁移前的模块保持同一签名 (out, input, G, opts)
export function validateBriefOutput(out: unknown, input: ValidatorInput, G: CompiledGlossary, opts: { limits?: OwnerBriefLimits } = {}): ValidateBriefResult {
  const L = opts.limits ?? LIMITS;
  const errors: ValidationIssue[] = []; const warnings: ValidationIssue[] = [];
  const E = (c: string, p: string, m: string): void => { errors.push(err(c, p, m)); };
  const W = (c: string, p: string, m: string): void => { warnings.push(err(c, p, m)); };

  // 输入本身不合法(规则策略输入):不继续,原样给出结构化错误,不放行。
  if (input.inputIssues !== undefined && input.inputIssues.length > 0) return { ok: false, errors: input.inputIssues.map((e) => ({ ...e })), warnings };

  // S1 结构
  if (!record(out)) return { ok: false, errors: [err('S1', '$', '输出必须是一个 JSON 对象')], warnings };
  const raw = out;
  for (const k of Object.keys(raw)) {
    if (SYSTEM_KEYS.includes(k)) E('S13', k, `「${k}」由系统填写,不得出现在输出里`);
    else if (!OUTPUT_KEYS.includes(k)) E('S1', k, `不认识的字段「${k}」`);
  }
  for (const k of OUTPUT_KEYS) if (!Object.hasOwn(raw, k)) E('S1', k, `缺少字段「${k}」`);
  if (errors.length) return { ok: false, errors, warnings };
  const isStr = (x: unknown): boolean => typeof x === 'string' && x.trim() !== '';
  if (!isStr(raw.claim)) E('S1', 'claim', 'claim 必须是非空字符串');
  if (!isStr(raw.lead)) E('S1', 'lead', 'lead 必须是非空字符串');
  if (!isStr(raw.afterAdoption)) E('S1', 'afterAdoption', 'afterAdoption 必须是非空字符串');
  if (!Array.isArray(raw.points)) E('S1', 'points', 'points 必须是数组');
  if (!Array.isArray(raw.risks)) E('S1', 'risks', 'risks 必须是数组');
  if (!Array.isArray(raw.unknowns)) E('S1', 'unknowns', 'unknowns 必须是数组');
  if (!raw.recommendation || typeof raw.recommendation !== 'object') E('S1', 'recommendation', 'recommendation 必须是对象');
  if (errors.length) return { ok: false, errors, warnings };
  if (!validShape(raw)) {
    for (const key of ['points', 'risks', 'unknowns']) {
      const list: unknown = raw[key];
      if (!Array.isArray(list)) continue;
      list.forEach((item: unknown, i) => {
        const path = key + '[' + i + ']';
        if (key === 'unknowns') {
          if (typeof item !== 'string') E('S1', path, '需要文字');
          return;
        }
        const field = key === 'points' ? 'evidence' : 'from';
        if (!record(item) || typeof item.text !== 'string' || !Array.isArray(item[field]) || (key === 'risks' && !['low','medium','high'].includes(String(item.severity)))) E('S1',path,'内容或出处无效');
        else item[field].forEach((h: unknown,j: number) => { if (typeof h !== 'string') E('S1', path + '.' + field + '[' + j + ']', '需要出处句柄'); });
      });
    }
    if (!errors.length) E('S1','recommendation','建议或字段不合法');
    return { ok: false, errors, warnings };
  }
  const o = raw;
  const rec = o.recommendation;
  if (!['adopt', 'decline', 'defer', 'none'].includes(rec.action)) E('S1', 'recommendation.action', 'action 必须是 adopt/decline/defer/none 之一');
  if (!['evidence', 'risk', 'overlap', 'none'].includes(rec.basis)) E('S1', 'recommendation.basis', 'basis 必须是 evidence/risk/overlap/none 之一');
  if (typeof rec.reason !== 'string') E('S1', 'recommendation.reason', 'reason 必须是字符串');
  o.points.forEach((p, i) => {
    if (!p || !isStr(p.text) || !Array.isArray(p.evidence) || p.evidence.length === 0) E('S1', `points[${i}]`, '每个点需要 text 和至少一个 evidence 句柄');
  });
  o.risks.forEach((r, i) => {
    if (!r || !isStr(r.text) || !Array.isArray(r.from) || r.from.length === 0 || !['low', 'medium', 'high'].includes(r.severity)) E('S1', `risks[${i}]`, '每条风险需要 text、severity(low/medium/high) 和至少一个 from 句柄');
  });
  // 数组元素的类型:这些元素之后会被当作字符串使用(trim、句柄集合查找、拼接),类型不对必须在这里以 S1 拒绝,
  // 不能等到装配阶段才抛 TypeError(B1)。
  const notStr = (x: unknown): boolean => typeof x !== 'string';
  o.points.forEach((p, i) => {
    if (p && Array.isArray(p.evidence)) p.evidence.forEach((h, j) => { if (notStr(h)) E('S1', `points[${i}].evidence[${j}]`, 'evidence 的每一项必须是字符串句柄'); });
  });
  o.risks.forEach((r, i) => {
    if (r && Array.isArray(r.from)) r.from.forEach((h, j) => { if (notStr(h)) E('S1', `risks[${i}].from[${j}]`, 'from 的每一项必须是字符串句柄'); });
  });
  o.unknowns.forEach((u, i) => { if (notStr(u)) E('S1', `unknowns[${i}]`, 'unknowns 的每一项必须是字符串'); });
  if (errors.length) return { ok: false, errors, warnings };

  // S2 长度(按码点,不截断)
  const chk = (path: string, s: unknown, max: number): void => { if (cp(s) > max) E('S2', path, `${path} 有 ${cp(s)} 字,上限 ${max} 字。请改写得更短,不要靠省略号截断`); };
  chk('claim', o.claim, L.claim); chk('lead', o.lead, L.lead); chk('afterAdoption', o.afterAdoption, L.after);
  o.points.forEach((p, i) => chk(`points[${i}].text`, p.text, L.point));
  o.risks.forEach((r, i) => chk(`risks[${i}].text`, r.text, L.risk));
  o.unknowns.forEach((u, i) => chk(`unknowns[${i}]`, u, L.unknown));
  if (rec.action !== 'none') chk('recommendation.reason', rec.reason, L.reason);
  const first = cp(o.claim) + cp(o.lead) + cp(o.afterAdoption) + o.points.reduce((n, p) => n + cp(p.text), 0);
  if (first > L.firstLayerHard) E('S2', 'firstLayer', `首层合计 ${first} 字,硬上限 ${L.firstLayerHard} 字(目标 ${L.firstLayerTarget})`);
  else if (first > L.firstLayerTarget) W('S2', 'firstLayer', `首层合计 ${first} 字,超过目标 ${L.firstLayerTarget} 字`);

  // S3 条数
  if (o.points.length > L.points) E('S3', 'points', `points 最多 ${L.points} 个,现在 ${o.points.length} 个`);
  if (o.unknowns.length > L.unknowns) E('S3', 'unknowns', `unknowns 最多 ${L.unknowns} 条,现在 ${o.unknowns.length} 条`);
  if (input.evidence.length === 0 && o.points.length > 0) E('S3', 'points', `没有任何可引用的事件记录时,points 必须为空(上限 0 个),现在 ${o.points.length} 个;并在 unknowns 里说明`);
  if (input.evidence.length === 0 && o.unknowns.length === 0) E('S3', 'unknowns', '没有事件记录时,unknowns 必须说明"没有找到当时的记录"(至少 1 条),现在 0 条');
  if (input.evidence.length > 0 && o.points.length === 0) E('S3', 'points', '有事件记录时至少写 1 个点(下限 1 个),现在 0 个');

  // S6 句柄
  const eH = new Set(input.evidence.map((e) => e.handle));
  const rH = new Set(input.risks.map((r) => r.handle));
  o.points.forEach((p, i) => p.evidence.forEach((h) => { if (!eH.has(h)) E('S6', `points[${i}].evidence`, `句柄「${h}」不存在,可用:${[...eH].join('、') || '无'}`); }));
  o.risks.forEach((r, i) => r.from.forEach((h) => { if (!rH.has(h)) E('S6', `risks[${i}].from`, `句柄「${h}」不存在,可用:${[...rH].join('、') || '无'}`); }));

  // S4/S5 正文禁止项、术语、英文占比
  const allow = input.allowList ?? [];
  const prose: [string, string][] = [['claim', o.claim], ['lead', o.lead], ['afterAdoption', o.afterAdoption], ['recommendation.reason', rec.reason],
    ...o.points.map((p, i): [string, string] => [`points[${i}].text`, p.text]), ...o.risks.map((r, i): [string, string] => [`risks[${i}].text`, r.text]), ...o.unknowns.map((u, i): [string, string] => [`unknowns[${i}]`, u])];
  for (const [path, text] of prose) {
    for (const h of findProhibited(text, G, allow)) {
      const how = h.mode === 'rewrite' ? '请按术语表改写' : '请改写成大白话,标识符只能出现在引用里';
      E(h.id === 'handle-leak' ? 'S6' : 'S4', path, `出现了不该写的内容「${h.samples.join('、')}」(${h.id})。${how}`);
    }
    for (const w of findWatch(text, G)) W('S12', path, `用了内部词(${w.id}):${w.hint ?? ''}`);
    const t = stripAllowed(text, allow).replace(/\s/g, '');
    const latin = (t.match(/[A-Za-z]/g) ?? []).length;
    if (t.length > 0 && latin / t.length > L.latinRatio) E('S5', path, `英文字符占比 ${(100 * latin / t.length).toFixed(0)}%,上限 ${(100 * L.latinRatio).toFixed(0)}%`);
  }

  // S7 必留风险:覆盖、同类合并、严重度下限
  const mk = new Map<string, MustKeepKind | null>(input.risks.map((r): [string, MustKeepKind | null] => [r.handle, r.mustKeep]));
  const covered = new Set(o.risks.flatMap((r) => r.from));
  for (const r of input.risks) if (r.mustKeep && !covered.has(r.handle)) E('S7', 'risks', `必须保留的风险 ${r.handle}(${r.mustKeep})没有被任何一条风险引用`);
  const assembledRisks: BriefRisk[] = [];
  o.risks.forEach((r, i) => {
    const kinds: RiskKind[] = [...new Set(r.from.map((h): RiskKind => mk.get(h) ?? 'ordinary'))];
    if (kinds.length > 1) E('S7', `risks[${i}]`, `一条风险不能把不同类别的来源并在一起(${kinds.join(' + ')});必留风险只能和同类合并`);
    const kind = KIND_PRIORITY.find((k) => kinds.includes(k)) ?? 'ordinary';
    let {severity} = r;
    if (SEV_RANK[severity] < SEV_RANK[SEVERITY_FLOOR[kind]]) { W('S8', `risks[${i}]`, `${kind} 的严重度下限是 ${SEVERITY_FLOOR[kind]},已上调`); severity = SEVERITY_FLOOR[kind]; }
    assembledRisks.push({ text: r.text, severity, kind, sources: r.from.map((h) => ({ handle: h, kind: mk.get(h) ?? 'ordinary' })) });
  });
  const must = assembledRisks.filter((r) => r.kind !== 'ordinary').length;
  const ordinary = assembledRisks.length - must;
  if (ordinary > L.ordinaryRisks) E('S3', 'risks', `普通风险最多 ${L.ordinaryRisks} 条(现在 ${ordinary} 条);请合并同类`);
  if (assembledRisks.length > L.totalRisks) E('S3', 'risks', `风险总数最多 ${L.totalRisks} 条(现在 ${assembledRisks.length} 条)`);
  // 自引用的风险(上游数据把这条原则自己当成了“重叠对象”):和模板版一致,写成“这条原则自身”,不得写成另一条/其他候选原则。
  // 只检查“纯自引用”的风险:输入文字里没有〔P 编号〕(不同时点名别的真实原则),且简报里引用它的风险来源全部是纯自引用。
  // 输入文字同时点名了自己和别的真实原则时,写“另一条待您决定的原则「…」”是对的,不检查。
  const pureSelfHandles = new Set(input.risks.filter((r) => r.note === 'self_reference' && !/〔P\d+〕/.test(r.text)).map((r) => r.handle));
  for (const handle of pureSelfHandles) {
    const mine = o.risks.filter((x) => x.from.includes(handle) && x.from.every((h) => pureSelfHandles.has(h)));
    if (mine.some((x) => /(另一条|另外一条|其他|其它|别的)[^,。;；]{0,8}原则/.test(x.text))) E('S7', 'risks', `风险 ${handle} 在上游数据里指向这条原则自己(数据错误)。要写成“这条原则自身”,不能写成另一条或其他候选原则`);
  }

  // S9 建议与事实
  const f = input.facts;
  const hasGapLike = input.risks.some((r) => r.mustKeep === 'owner_requirement_gap' || r.mustKeep === 'mismatch_finding');
  // 没有评审结论可依时(通道没有自动评审,或评审还没有结论),建议只能是 none:不替系统编结论
  if (!f.evaluatorApplies) {
    if (rec.action !== 'none') E('S9', 'recommendation', '这条原则所在通道没有自动评审,没有评审结论可依,建议只能是 none(action、basis 都写 none,reason 写空)');
  } else if (f.evaluatorDecision === null) {
    if (rec.action !== 'none') E('S9', 'recommendation', '评审还没有给出结论,建议只能是 none(action、basis 都写 none,reason 写空)');
  }
  if (rec.action === 'adopt') {
    if (f.evaluatorDecision !== null && f.evaluatorDecision !== 'approved') E('S9', 'recommendation', '评审结论不是 approved,不得建议采用');
    if (f.failedChecks.length > 0) E('S9', 'recommendation', '有未通过的确定性检查,不得建议采用');
    if (f.openMaterialGates === null) E('S9','recommendation','材料门禁状态未确认,不得建议采用');
    else if (f.openMaterialGates > 0) E('S9', 'recommendation', '有未满足的材料门禁,不得建议采用');
    if (hasGapLike) E('S9', 'recommendation', '存在未解决的缺口或不匹配发现,不得建议采用');
    if (f.overlapsWithPending.length > 0) E('S9', 'recommendation', '与其他待决定的原则重叠时,不得建议采用,只能建议先放放');
    if (f.conflictsWith.length > 0) E('S9', 'recommendation', '与已有原则存在冲突时,不得建议采用,只能建议先确认冲突再决定');
    if (rec.basis === 'none') E('S9', 'recommendation.basis', '建议采用必须说明依据');
  }
  if (rec.action === 'none' && rec.reason.trim()) E('S9', 'recommendation.reason', '无建议时不能填写建议理由');
  if (rec.action === 'none' && (rec.basis !== 'none')) E('S9', 'recommendation.basis', 'action 为 none 时 basis 必须是 none');
  if (rec.action !== 'none' && !isStr(rec.reason)) E('S9', 'recommendation.reason', '给出建议必须写理由');
  if (rec.basis === 'overlap' && f.overlapsWithPending.length === 0) E('S9', 'recommendation.basis', '没有与待决定原则的重叠,basis 不能是 overlap');
  if (rec.basis === 'overlap' && !['defer', 'none'].includes(rec.action)) E('S9', 'recommendation.action', 'basis 为 overlap 时 action 只能是 defer');

  // S17 通道没有自动评审时,unknowns 不得把"没有评审"说成"评审还没出结果"。如实说"这条通道没有自动评审"是允许的。
  if (!f.evaluatorApplies) {
    o.unknowns.forEach((u, i) => { if (claimsReviewPending(u)) E('S17', `unknowns[${i}]`, '这条原则所在通道没有自动评审。可以如实写"这条通道没有自动评审",但不要写成评审还没给出结论、尚未完成或结论未知'); });
  }

  // Check concrete facts against the specific cited rows, never the draft itself.
  // Horizontal typography between a number and its existing recognized unit is
  // not a fact change; compare identical numeric/unit tokens on both sides.
  const numericFacts = (text: string) => (text.match(/\d+(?:\.\d+)?(?:[ \t\u00a0\u3000]*(?:天|次|周|个月|年|小时|分钟|秒|%|条))?/g) ?? [])
    .map(token => token.replace(/[ \t\u00a0\u3000]/g, ''));
  const unsupported = (text: string, sourceTexts: readonly string[]) => {
    const source = sourceTexts.join(' ');
    // Do not construct a number/unit pair across two separate evidence rows.
    const numbers = new Set(sourceTexts.flatMap(numericFacts));
    return numericFacts(text).some(n => !numbers.has(n))
      || /应是记录有误|记录有误|已经生效|必须拦截|绝不会/.test(text) && !source.includes(text)
      || /不可申辩|不能申辩/.test(source) && /可以申辩|允许申辩/.test(text);
  };
  o.risks.forEach((risk,i) => {
    const cited = input.risks.filter(r => risk.from.includes(r.handle)).map(r => r.text);
    if (unsupported(risk.text,cited)) E('S19', 'risks[' + i + ']', '风险中的具体判断或数值没有对应出处');
  });
  const sources = [input.principle.statement, input.principle.expectedBehavior, ...input.evidence.map(e => e.text), ...input.risks.map(r => r.text)];
  o.unknowns.forEach((text,i) => {
    const noReview = !f.evaluatorApplies && /没有自动评审|没有评审|不适用自动评审/.test(text);
    if ((!input.principle.nonApplicability && /尚未记录.*不适用|未.*说明.*例外/.test(text) && !/\d/.test(text)) || (!f.evaluatorApplies && claimsReviewPending(text))) return;
    if (unsupported(text,sources) || (!noReview && !anchorOverlap(text,sources,G).shared)) E('S19', 'unknowns[' + i + ']', '未知项没有对应依据');
  });
  o.points.forEach((point,i) => {
    if (unsupported(point.text,input.evidence.filter(e => point.evidence.includes(e.handle)).map(e => e.text))) E('S19', 'points[' + i + ']', '要点与原文的具体事实不符');
  });
  // S10 采用后的说法不得与通道事实矛盾
  const afterClean = o.afterAdoption.replace(/不会强制拦截|不强制拦截|不会拦截|不拦截|不会强制/g, '');
  if (/拦截|阻断|阻止|强制|禁止/.test(afterClean)) E('S10', 'afterAdoption', `通道事实是「${f.enforcement.text}」。不得写成会拦截、阻断或强制`);
  // S14–S16 规则策略:采用只是试跑。系统的执行说明会随简报一并展示,模型文字不得说采用后会提醒、已生效,也不得与它矛盾
  if (f.enforcement.kind === 'policy_check') {
    for (const [code, message] of policyAfterAdoptionIssues(o.afterAdoption, input.rulePolicy?.suggested ?? null)) E(code, 'afterAdoption', message);
  }

  // S11 新机制:「…」里的词必须来自来源材料或相关原则的简称
  const srcBlob = [input.principle.statement, input.principle.expectedBehavior, ...input.evidence.map((e) => e.text), ...input.risks.map((r) => r.text), ...input.related.map((r) => r.shortLabel)].join('\n');
  const srcNorm = applyGlossary(srcBlob, G).text;
  const s11: [string, string][] = [['claim', o.claim], ['afterAdoption', o.afterAdoption], ...o.risks.map((r, i): [string, string] => [`risks[${i}].text`, r.text])];
  for (const [path, text] of s11) {
    for (const m of text.matchAll(/「([^」]{2,30})」/g)) {
      const term = m[1] ?? '';
      if (!srcNorm.includes(term) && !srcBlob.includes(term)) W('S11', path, `「${term}」没有在来源材料里找到,请确认不是自己加的新概念`);
    }
  }

  // S18 reason 里"出现 N 次"一类的次数断言(N≥2):输入里没有"发生了几次"这项数据,只有来源原文自己写过的说法才可信。只警告:"二次确认"这类用法会误报。
  if (rec.action !== 'none' && isStr(rec.reason)) {
    const compact = (s: string): string => s.replace(/\s+/g, '');
    const srcCompact = compact(srcBlob);
    for (const m of rec.reason.matchAll(/(?<![第0-9])(?:1[0-9]|[2-9]|[二两三四五六七八九十]+)\s*[次回遍]/g)) {
      if (!srcCompact.includes(compact(m[0]))) W('S18', 'recommendation.reason', `reason 里写了「${m[0]}」,但来源材料里没有这个次数。输入不记录发生次数,请改成来源里确有的说法`);
    }
  }

  // 依据核对(弱检查)
  o.points.forEach((p, i) => {
    const texts = p.evidence.map((h) => input.evidence.find((e) => e.handle === h)?.text).filter((t): t is string => Boolean(t));
    const a = anchorOverlap(p.text, texts, G);
    if (a.shared === 0) E('S6', `points[${i}]`, `这个点与它引用的句子(${p.evidence.join('、')})词面完全没有重合,请核对引用是否对应`);
    else if (!a.ok) W('S6', `points[${i}]`, `这个点与它引用的句子(${p.evidence.join('、')})词面重合偏弱(${a.shared}/${a.need}),交评审员核对`);
  });

  if (errors.length) return { ok: false, errors, warnings };

  const brief: OwnerBriefV1 = {
    schemaVersion: SCHEMA_VERSION, language: 'zh-CN', origin: 'generated',
    derivedFrom: { ...input.derivedFrom },
    claim: o.claim.trim(),
    whatHappened: { lead: o.lead.trim(), points: o.points.map((p) => ({ text: p.text.trim(), ref: { label: '诊断记录', targets: p.evidence.map((h) => ({ kind: 'incident_sentence' as const, index: Number(h.slice(1)) - 1 })) } })) },
    afterAdoption: { text: o.afterAdoption.trim(), enforcement: f.enforcement.kind, ...(f.enforcement.kind === 'policy_check' ? { executionNote: f.enforcement.text } : {}) },
    costAndRisk: assembledRisks,
    recommendation: { action: rec.action, basis: rec.basis, reason: rec.reason.trim() },
    unknowns: o.unknowns.map((u) => u.trim()),
  };
  return { ok: true, errors, warnings, brief };
}

// ───────────────────────── 读门槛 ─────────────────────────

/**
 * 采用前需要做什么。系统计算,不由模型生成。
 * v0.3 修正:v0.2 里"有 medium 风险就要确认"会让几乎每条真实原则都触发(18 条的风险都是 4–6 条),等于没有区分度。
 * 现在只有"拥有者必须知道的事"才触发确认;重叠走队列分组,不进门槛。
 */
export function computeReadGate(brief: OwnerBriefV1, ctx: { stale?: boolean } = {}): ReadGate {
  const reasons: string[] = [];
  if (brief.origin === 'templated') reasons.push('templated_origin');
  if (ctx.stale) reasons.push('brief_stale');
  if (brief.afterAdoption.enforcement === 'code_check') reasons.push('code_rule_not_live_yet');
  // 规则策略同样是"采用只进试跑、上线要另行决定"。原因码单独给一个新值,界面才能区分规则代码与规则策略。
  if (brief.afterAdoption.enforcement === 'policy_check') reasons.push('policy_rule_not_live_yet');
  if (brief.costAndRisk.some((r) => r.severity === 'high')) reasons.push('high_severity_risk');
  if (reasons.length > 0) return { level: 'read_full', reasons };
  const ack = brief.costAndRisk.filter((r) => ['owner_requirement_gap', 'mismatch_finding', 'derived_mechanism'].includes(r.kind));
  if (ack.length > 0) return { level: 'acknowledge_risks', reasons: [...new Set(ack.map((r) => r.kind))] };
  return { level: 'none', reasons: [] };
}

// ───────────────────────── 模板兜底 ─────────────────────────

/**
 * 模板版:按句拆开后,以连接词(且/并且/而且/同时)开头的句子会变成半句话。去掉句首的连接词和紧跟的标点。
 * 不合并相邻句:要点与事件句按序号一一对应,合并会打乱这个对应,也可能撑破首句长度上限。
 * 只剩连接词本身(没有可读内容)时原样保留。
 */
const LEADING_CONNECTIVE = /^(?:并且|而且|同时(?!代)|且(?!慢))[,，、:：]?\s*/;
function stripLeadingConnective(sentence: string): string {
  const rest = sentence.replace(LEADING_CONNECTIVE, '');
  return rest !== sentence && /[\p{L}\p{N}]/u.test(rest) ? rest : sentence;
}

/**
 * 不调用模型的兜底简报。诚实原则:它是"整理过的原文",不是"重写过的简报"。
 *  - 只做确定性的术语改写,技术标识原样保留(界面用 displaySegments 以等宽样式显示);
 *  - 不会给出建议(action:'none'),不会合并风险;
 *  - origin:'templated',读门槛一律 read_full。
 */
export function buildTemplatedBrief(p: OwnerBriefPrinciple, ctx: TemplatedContext, G: CompiledGlossary): OwnerBriefV1 {
  const rw = (s: Text, limit: number): string => {
    const { text } = applyGlossary(s, G);
    return cp(text) <= limit ? text : Array.from(text).slice(0, limit - 1).join('') + '…';
  };
  const policyRead = readRulePolicyInput(p.rulePolicy);
  const policyEnf = policyEnforcementOf(policyRead);
  const channel = (p.channels ?? ['prompt'])[0] ?? 'prompt';
  const enf = policyEnf ?? ENFORCEMENT[channel] ?? ENFORCEMENT.prompt;
  const sents = splitSentences(p.incident).map(stripLeadingConnective);
  const claimFull = applyGlossary(String(p.statement ?? '').replace(/^确立[^:：]{0,12}[:：]\s*/, ''), G).text;
  let claimSrc = (claimFull.split(/(?<=[。；;])/)[0] ?? '').replace(/[。；;]$/, '');
  let claimClipped = false;
  if (cp(claimSrc) > 100) {
    const head = Array.from(claimSrc).slice(0, 100).join('');
    const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('、'), head.lastIndexOf(','));
    claimSrc = (cut > 30 ? head.slice(0, cut) : head) + '……';
    claimClipped = true;
  }
  const costAndRisk: BriefRisk[] = [];
  const knownIds = [...new Set([p.id, ...ctx.principles.map(q => q.id)])];
  const add = (text: string, known?: { kind?: RiskKind }): void => {
    let t = String(text);
    const kind = classifyRisk(t, { ...known, knownIds });
    t = t.replace(/^\s*derived_mechanism\s*:\s*/i, 'PD 自己设计的保障措施,不是您提出的要求:');
    const legacyRefs = extractPrincipleRefs(t);
    // Only a reference that resolves to exactly one known principle is rewritten. An id that is
    // not a principle stays verbatim: the template never invents "另一条候选原则" for it.
    for (const ref of extractPrincipleRefs(t, knownIds)) {
      // 风险文字点名的是这条原则自己(上游数据把自己当成"另一条候选原则"):如实说"这条原则自身",不要写成另一条
      const label = sameId(p.id.toLowerCase(), ref)
        ? '这条原则自身'
        : `「${shortLabel(ctx.principles.find((q) => sameId(q.id.toLowerCase(), ref))?.statement, G)}」`;
      t = t.split(refRegExp(ref, !legacyRefs.includes(ref))).join(label);
    }
    costAndRisk.push({ text: rw(t, TEMPLATED_LIMITS.risk), severity: SEVERITY_FLOOR[kind] === 'medium' ? 'medium' : 'low', kind, sources: [{ kind, handle: `R${costAndRisk.length + 1}` }] });
  };
  (p.gaps ?? []).forEach((t) => add(t, { kind: 'owner_requirement_gap' }));
  (p.mismatches ?? []).forEach((t) => add(t, { kind: 'mismatch_finding' }));
  (p.risks ?? []).forEach((t) => add(t));
  const [lead] = sents;
  const brief: OwnerBriefV1 = {
    schemaVersion: SCHEMA_VERSION, language: 'zh-CN', origin: 'templated',
    derivedFrom: hashSourceFields(p),
    claim: claimSrc,
    claimClipped,
    whatHappened: lead === undefined
      ? { lead: '没有找到这条原则对应的当时记录。', points: [] }
      : { lead: rw(lead, TEMPLATED_LIMITS.lead), points: sents.slice(1, 1 + TEMPLATED_LIMITS.points).map((t, i) => ({ text: rw(t, TEMPLATED_LIMITS.point), ref: { label: '诊断记录', targets: [{ kind: 'incident_sentence' as const, index: i + 1 }] } })) },
    afterAdoption: { text: enf.text, enforcement: enf.kind },
    costAndRisk,
    recommendation: { action: 'none', basis: 'none', reason: '' },
    unknowns: sents.length === 0 ? ['没有找到当时的记录,无法核对这条原则的来由。'] : [],
    ...(policyRead.state === 'invalid' ? { inputIssues: policyRead.issues } : {}),
  };
  return brief;
}

/** 校验模板版:用放宽的上限,且不检查"正文禁止项"(模板保留原文,技术标识由界面用等宽样式显示)。 */
export function validateTemplated(brief: OwnerBriefV1): { ok: boolean; errors: ValidationIssue[] } {
  const L = TEMPLATED_LIMITS; const errors: ValidationIssue[] = (brief.inputIssues ?? []).map((e) => ({ ...e }));
  if (cp(brief.claim) > L.claim) errors.push(err('T2', 'claim', `claim ${cp(brief.claim)} 字,超过 ${L.claim}`));
  if (cp(brief.whatHappened.lead) > L.lead) errors.push(err('T2', 'lead', `lead ${cp(brief.whatHappened.lead)} 字,超过 ${L.lead}`));
  brief.whatHappened.points.forEach((p, i) => { if (cp(p.text) > L.point) errors.push(err('T2', `points[${i}]`, `${cp(p.text)} 字,超过 ${L.point}`)); });
  brief.costAndRisk.forEach((r, i) => { if (cp(r.text) > L.risk) errors.push(err('T2', `risks[${i}]`, `${cp(r.text)} 字,超过 ${L.risk}`)); });
  return { ok: errors.length === 0, errors };
}

// ───────────────────────── 提示词渲染 ─────────────────────────

export function renderPrompt(template: string, G: CompiledGlossary, limits: OwnerBriefLimits = LIMITS): string {
  const rewrite = G.rewrite.map((e) => `- 不写「${e.from ?? e.pattern}」→ ${e.to === '' ? '直接删掉' : `写「${e.to}」`}。${e.why ?? ''}`).join('\n');
  const watch = G.watch.map((e) => `- 「${e.pattern.replace(/\\b/g, '')}」:${e.hint}`).join('\n');
  return template
    .replaceAll('{{TERM_TABLE}}', rewrite)
    .replaceAll('{{WATCH_LIST}}', watch)
    .replaceAll('{{LIMITS}}', JSON.stringify(limits))
    .replaceAll('{{L_CLAIM}}', String(limits.claim)).replaceAll('{{L_LEAD}}', String(limits.lead)).replaceAll('{{L_POINT}}', String(limits.point))
    .replaceAll('{{L_AFTER}}', String(limits.after)).replaceAll('{{L_RISK}}', String(limits.risk)).replaceAll('{{L_REASON}}', String(limits.reason))
    .replaceAll('{{L_POINTS}}', String(limits.points)).replaceAll('{{L_ORD}}', String(limits.ordinaryRisks)).replaceAll('{{L_TOTAL}}', String(limits.totalRisks))
    .replaceAll('{{L_FIRST}}', String(limits.firstLayerTarget)).replaceAll('{{L_FIRST_HARD}}', String(limits.firstLayerHard));
}

/** 重试时追加到系统提示词后面的反馈块。 */
export function renderRetryFeedback(errors: readonly ValidationIssue[]): string {
  return '\n\n上一次输出被校验器拒绝了,原因如下。请逐条改正,并保持其余内容不变:\n' + errors.map((e, i) => `${i + 1}. [${e.code}] ${e.path}:${e.message}`).join('\n') + '\n这些错误描述的是你输出的形式,不是在要求你改变事实判断。';
}
