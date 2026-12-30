/**
 * Fact_Catalog: the closed list of facts a rule expression may read, with their
 * types, allowed values and plain-language labels (Requirement 7; design.md §7,
 * P-9). Pure data and pure helpers, no I/O.
 *
 * Every consumer (expression validator, evaluator, assembler, message renderer)
 * must take ids, types and wording from here. Enum values and their labels are
 * derived from `Record<Union, ...>` tables so that a new member of the underlying
 * union fails compilation until it is labeled.
 */
import type { BashRiskLevel } from '../bash-risk.js';
import type { CommandClass } from '../command-class.js';
import type { DesignGateResolution } from '../design-gate-facts.js';
import type { CanonicalKind } from '../rule-context-v2.js';
import type { PdLocale } from './cognitive-acts.js';
import type { SituationClass } from './mode-declaration.js';

export type FactType = 'bool' | 'number' | 'text' | 'textlist' | 'pathlist' | 'time' | 'window';

export type ActionKind = CanonicalKind;

export type FactId =
  | 'action.kind'
  | 'action.tool'
  | 'action.targets'
  | 'action.commandClasses'
  | 'action.bashRisk'
  | 'action.isSensitivePath'
  | 'session.writeTargets'
  | 'session.hasWrites'
  | 'turn.hasWrites'
  | 'session.lastWriteAt'
  | 'session.toolFailureStreak'
  | 'session.toolFailureStreakStartAt'
  | 'session.failRate15'
  | 'session.spiralRiskScore'
  | 'session.previousHighImpactAt'
  | 'mode.latestSituationClass'
  | 'designGate.resolution'
  | 'history';

export type FactLabel = Readonly<Record<PdLocale, string>>;

export interface FactDefinition {
  readonly id: FactId;
  readonly type: FactType;
  /** Plain-language label for cards and explanations. */
  readonly label: FactLabel;
  /** Allowed values of a `text` / `textlist` fact. */
  readonly enumValues?: readonly string[];
  /** Plain-language label of each enum value (same keys as `enumValues`). */
  readonly enumLabels?: Readonly<Record<string, FactLabel>>;
  /** The fact only carries meaning on these action kinds. */
  readonly appliesTo?: readonly (ActionKind | 'turn_end')[];
  /** Numeric facts whose stored value is a lower bound rather than an exact count. */
  readonly numericBound?: 'lower';
}

export const FACT_CATALOG_VERSION = 4;

export type FactValue = boolean | number | string | readonly string[] | { readonly unknown: true; readonly reason: string };

export type FactAssignment = Readonly<Record<FactId, FactValue>>;

function label(zh: string, en: string): FactLabel {
  return Object.freeze({ 'zh-CN': zh, en });
}

function enumOf<K extends string>(labels: Readonly<Record<K, FactLabel>>): {
  readonly enumValues: readonly K[];
  readonly enumLabels: Readonly<Record<K, FactLabel>>;
} {
  // Keys of a literal `Record<K, ...>` table are exactly K.
  const enumValues = Object.keys(labels).filter((key): key is K => Object.hasOwn(labels, key));
  return { enumValues, enumLabels: labels };
}

const ACTION_KIND_ENUM = enumOf<ActionKind>({
  read: label('读取', 'read'),
  search: label('搜索', 'search'),
  write: label('修改文件', 'write'),
  execute: label('执行命令', 'execute'),
  agent: label('调用子代理', 'agent'),
  communicate: label('用户可见沟通', 'communicate'),
  other: label('其他', 'other'),
});

const COMMAND_CLASS_ENUM = enumOf<CommandClass>({
  vcs_commit: label('提交', 'commit'),
  vcs_publish: label('推送或发布', 'push or publish'),
  vcs_rewrite: label('改写版本历史', 'rewrite history'),
});

const BASH_RISK_ENUM = enumOf<BashRiskLevel>({
  safe: label('安全（只读）', 'safe (read-only)'),
  normal: label('普通（会修改内容）', 'normal (changes things)'),
  dangerous: label('高破坏性', 'dangerous'),
  unknown: label('无法判断', 'cannot tell'),
});

const SITUATION_ENUM = enumOf<SituationClass>({
  routine: label('日常', 'routine'),
  substantial: label('较大的任务', 'substantial'),
  high_stakes: label('高风险', 'high stakes'),
  blocked: label('受阻', 'blocked'),
  closing: label('收尾', 'closing'),
});

const DESIGN_GATE_ENUM = enumOf<DesignGateResolution>({
  approved: label('已批准', 'approved'),
  not_approved: label('未批准', 'not approved'),
  not_required: label('无需批准', 'not required'),
  unknown: label('未知', 'unknown'),
});

const CATALOG: Record<FactId, FactDefinition> = {
  'action.kind': { id: 'action.kind', type: 'text', label: label('动作类别', 'action kind'), ...ACTION_KIND_ENUM },
  'action.tool': { id: 'action.tool', type: 'text', label: label('使用的工具', 'tool used') },
  'action.targets': { id: 'action.targets', type: 'pathlist', label: label('本次动作涉及的文件', 'files this action touches') },
  'action.commandClasses': {
    id: 'action.commandClasses',
    type: 'textlist',
    label: label('命令的版本控制类别', 'version-control class of the command'),
    ...COMMAND_CLASS_ENUM,
    appliesTo: ['execute'],
  },
  'action.bashRisk': {
    id: 'action.bashRisk',
    type: 'text',
    label: label('命令的风险等级', 'risk level of the command'),
    ...BASH_RISK_ENUM,
    appliesTo: ['execute'],
  },
  'action.isSensitivePath': { id: 'action.isSensitivePath', type: 'bool', label: label('涉及敏感路径', 'touches a sensitive path') },
  'session.writeTargets': {
    id: 'session.writeTargets',
    type: 'number',
    label: label('本会话已修改文件数的下限', 'the lower bound on files modified in this session'),
    numericBound: 'lower',
  },
  'session.hasWrites': { id: 'session.hasWrites', type: 'bool', label: label('本会话已修改过文件', 'files were modified in this session') },
  'turn.hasWrites': {
    id: 'turn.hasWrites',
    type: 'bool',
    label: label('本轮已有成功的交付性写入', 'the current run has successful deliverable writes'),
    appliesTo: ['turn_end'],
  },
  'session.lastWriteAt': { id: 'session.lastWriteAt', type: 'time', label: label('最近一次修改文件的时间', 'time of the latest file change') },
  'session.toolFailureStreak': { id: 'session.toolFailureStreak', type: 'number', label: label('该工具连续失败的次数', 'consecutive failures of this tool') },
  'session.toolFailureStreakStartAt': {
    id: 'session.toolFailureStreakStartAt',
    type: 'time',
    label: label('该工具开始连续失败的时间', 'time this tool started failing'),
  },
  'session.failRate15': {
    id: 'session.failRate15',
    type: 'number',
    label: label('最近 15 次工具调用的失败率', 'failure rate over the last 15 tool calls'),
  },
  'session.spiralRiskScore': {
    id: 'session.spiralRiskScore',
    type: 'number',
    label: label('当前会话的连环失败风险分', 'session tool-failure spiral risk score'),
    numericBound: 'lower',
  },
  'session.previousHighImpactAt': {
    id: 'session.previousHighImpactAt',
    type: 'time',
    label: label('上一次高影响操作的时间', 'time of the previous high-impact action'),
  },
  'mode.latestSituationClass': { id: 'mode.latestSituationClass', type: 'text', label: label('已登记的情境类型', 'declared situation type'), ...SITUATION_ENUM },
  'designGate.resolution': { id: 'designGate.resolution', type: 'text', label: label('设计审批结论', 'design approval status'), ...DESIGN_GATE_ENUM },
  'history': { id: 'history', type: 'window', label: label('最近的操作记录', 'recent action history') },
};

export const FACT_CATALOG: Readonly<Record<FactId, FactDefinition>> = Object.freeze(CATALOG);

/** Untrusted-input guard: own keys only, so `__proto__` / `toString` never pass (rc-5). */
export function isFactId(value: unknown): value is FactId {
  return typeof value === 'string' && Object.hasOwn(FACT_CATALOG, value);
}

export function getFactDefinition(id: FactId): FactDefinition {
  return FACT_CATALOG[id];
}

export function isTimeFact(id: FactId): boolean {
  return FACT_CATALOG[id].type === 'time';
}
