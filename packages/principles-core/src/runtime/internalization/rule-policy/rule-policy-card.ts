/** Rule card renderer (P-8). Pure shared projection for evaluator review and approval UI. */
import { COGNITIVE_ACTS, type PdLocale } from './cognitive-acts.js';
import { explainExpression } from './policy-messages.js';
import { effectiveExemptPrefixes, type PolicyEnforcement, type RulePolicyV2 } from './rule-policy.js';
import type { RulePolicyArtifactContent } from './policy-artifact.js';

export interface RulePolicyCardHost {
  /** Effective host exemption prefixes, including built-in protocol exemptions when the host honors them. */
  readonly exemptPrefixes: readonly string[];
  readonly hasDesignGate: boolean;
  readonly hasAdvisoryChannel: boolean;
  readonly hasTurnEndPushback?: boolean;
}

export interface RulePolicyCard {
  readonly title: string;
  readonly summary: string;
  readonly details: readonly string[];
  readonly promptLine: string;
}

const ACTION_NAMES: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  write: { zh: '修改文件', en: 'file writes' },
  execute: { zh: '执行命令', en: 'command execution' },
  agent: { zh: '启动子代理', en: 'agent launches' },
  turn_end: { zh: '本轮结束', en: 'turn end' },
};
const ALL_ACTIONS = ['write', 'execute', 'agent'] as const;

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function actNames(policy: RulePolicyV2, locale: PdLocale): string {
  return policy.obligation.acts.map((act) => COGNITIVE_ACTS[act].text[locale].name).join(locale === 'en' ? ', ' : '、');
}

function actionNames(kinds: readonly string[], locale: PdLocale): string {
  return kinds.map((kind) => ACTION_NAMES[kind]?.[locale === 'en' ? 'en' : 'zh'] ?? kind).join(locale === 'en' ? ', ' : '、');
}

function enforcementText(enforcement: PolicyEnforcement | null, locale: PdLocale): string {
  const selected = enforcement;
  const zh = locale !== 'en';
  if (selected === null) return zh ? '未定（Owner 审批时选择）' : 'undecided (chosen by the Owner at approval)';
  const start = selected.start === 'observe'
    ? (zh ? '只观察' : 'observe only')
    : selected.start === 'remind'
      ? (zh ? '提醒' : 'remind')
      : selected.start === 'pushback'
        ? (zh ? '推回核对' : 'push back for verification')
        : (zh ? '拦截' : 'block');
  const escalation = selected.start === 'remind' && selected.escalateAfterReminders !== null
    ? (zh ? `，忽略 ${selected.escalateAfterReminders} 次后拦截` : `, then block after ${selected.escalateAfterReminders} ignored reminders`)
    : '';
  const waiver = selected.waiverQuota > 0 ? (zh ? `可申辩 ${selected.waiverQuota} 次` : `waivable ${selected.waiverQuota} time(s)`) : (zh ? '不可申辩' : 'not waivable');
  return `${start}${escalation}；${zh ? '' : '; '}${waiver}`;
}

function limitations(host: RulePolicyCardHost, locale: PdLocale, usesTurnEnd: boolean): string {
  const zh = locale !== 'en';
  const items: string[] = [];
  if (!host.hasAdvisoryChannel) items.push(zh ? '当前宿主没有提醒通道，提醒会降级为只观察且不会升级' : 'this host has no advisory channel; reminders degrade to observe and never escalate');
  if (!host.hasDesignGate) items.push(zh ? '当前宿主没有设计批准事实，相关触发条件会保持未知' : 'this host has no design-approval fact; dependent triggers remain unknown');
  if (usesTurnEnd && host.hasTurnEndPushback !== true) items.push(zh ? '当前宿主没有本轮结束推回能力，推回规则不能生效' : 'this host has no turn-end pushback capability; pushback rules cannot take effect');
  return items.length > 0 ? items.join(zh ? '；' : '; ') : (zh ? '无已知宿主限制' : 'no known host limitations');
}


/** Host capabilities carried by the generation artifact contract. Absent means not proven, never optimistic. */
export function rulePolicyCardHostFromArtifact(content: Pick<RulePolicyArtifactContent, 'inputContract'>): RulePolicyCardHost {
  const input = isRecordValue(content.inputContract) ? content.inputContract : {};
  const caps = isRecordValue(input.hostCapabilities) ? input.hostCapabilities : {};
  const exempt = Array.isArray(caps.exemptPrefixes) ? caps.exemptPrefixes.filter((item): item is string => typeof item === 'string') : [];
  return {
    exemptPrefixes: exempt,
    hasDesignGate: caps.hasDesignGate === true,
    hasAdvisoryChannel: caps.hasAdvisoryChannel === true,
    hasTurnEndPushback: caps.hasTurnEndPushback === true,
  };
}


/** Render the P-8 rule card. `enforcement` is null before the Owner chooses it. */
// eslint-disable-next-line @typescript-eslint/max-params
export function renderRulePolicyCard(
  policy: RulePolicyV2,
  enforcement: PolicyEnforcement | null,
  host: RulePolicyCardHost,
  locale: PdLocale,
  evidenceWarnings: readonly string[] = [],
): RulePolicyCard {
  const zh = locale !== 'en';
  const explanation = explainExpression(policy.trigger, locale);
  const acts = actNames(policy, locale);
  const actions = actionNames(policy.appliesTo, locale);
  const notAffected = actionNames(ALL_ACTIONS.filter((kind) => !policy.appliesTo.includes(kind)), locale) || (zh ? '无' : 'none');
  const exempt = effectiveExemptPrefixes(policy, { builtin: [], hostDefault: host.exemptPrefixes });
  const questions = policy.obligation.customChecks.map((check) => check.question).join(zh ? '；' : '; ');
  const freshness = policy.obligation.freshAfter === 'session'
    ? (zh ? '本会话内完成一次即可' : 'once per session')
    : (zh ? `${policy.obligation.freshAfter} 之后需要重新完成` : `required again after ${policy.obligation.freshAfter}`);
  const title = policy.obligation.label;
  const summary = zh
    ? `当${explanation.oneLine}时，要求 AI 先完成${acts}，再继续${actions}。`
    : `When ${explanation.oneLine}, the agent must first complete ${acts} before it continues ${actions}.`;
  const details = [
    `${zh ? '触发条件' : 'Trigger'}: ${explanation.lines.join(zh ? '；' : '; ')}`,
    `${zh ? '要求' : 'Obligation'}: ${acts}${questions ? `${zh ? '；追问：' : '; follow-up questions: '}${questions}` : ''}`,
    `${zh ? '何时需要重新完成' : 'Freshness'}: ${freshness}`,
    `${zh ? '执行力度' : 'Enforcement'}: ${enforcementText(enforcement, locale)}`,
    `${zh ? '范围检查' : 'Scope check'}: ${policy.obligation.scope.enforce ? (zh ? '开启：登记范围后，修改范围外的文件会被要求先更新范围' : 'on: after scope declaration, writes outside the scope require updating the scope first') : (zh ? '关闭' : 'off')}`,
    `${zh ? '不受影响' : 'Not affected'}: ${notAffected}${exempt.length > 0 ? `${zh ? '；写入以下路径：' : '; writes under: '}${exempt.join(', ')}` : ''}`,
    `${zh ? '原因' : 'Why'}: ${policy.messages.why}`,
    `${zh ? '限制' : 'Limitations'}: ${limitations(host, locale, policy.appliesTo.includes('turn_end'))}`,
    ...evidenceWarnings.map((warning) => `${zh ? '证据限制' : 'Evidence limitation'}: ${warning}`),
  ];
  const promptLine = zh
    ? `${title}：当${explanation.oneLine}时，先完成${acts}。`
    : `${title}: when ${explanation.oneLine}, first complete ${acts}.`;
  return { title, summary, details, promptLine };
}
