/**
 * Message_Renderer (Requirement 9.6, 10.15, 13.3; design.md section 12 and the
 * prompt texts P-1, P-3, P-3b, P-4, P-9).
 *
 * Plain-language text for the AI host and the Owner: the block text, the
 * reminder text, the scope-drift text, the working-state guidance, and the
 * explanation of a rule expression or of an evaluation trace. Every function is
 * pure and total: it reads only its arguments, the Act_Registry and the
 * Fact_Catalog, and on malformed input it returns a short fallback text that
 * keeps the state name and the reason instead of throwing.
 *
 * Act wording (name, title, do / do-not lists, fixed note, output skeleton)
 * comes from `COGNITIVE_ACTS`; fact and enum labels come from `FACT_CATALOG`.
 * Nothing here repeats them.
 *
 * Length: the block and reminder texts never exceed `MAX_MESSAGE_CHARS`
 * (JavaScript `string.length`, UTF-16 code units). When the full text is too
 * long it is shortened in this order (design section 12): the "do not" lists of
 * every act, then the act details outside the output skeleton (the "do" lists
 * and the fixed note), then the trigger explanation down to two lines; for the
 * extreme case the fields inside the skeleton are then reduced as well. Only if
 * the parts that must always stay (state name, reason, a trigger line, act
 * titles, unanswered questions, the commands) are themselves too long, the
 * longest of them other than `why` is cut and marked with an ellipsis.
 */
import { COGNITIVE_ACTS, type CognitiveActId, type PdLocale } from './cognitive-acts.js';
import { FACT_CATALOG, isFactId, type FactId } from './fact-catalog.js';
import type { PolicyEvaluation, PolicyMessageRenderer, PolicyRenderContext } from './policy-evaluator.js';
import type { CmpOp, Expr, ExprTrace, HistoryFilter, TraceLeaf, TraceOperand, TraceValue } from './rule-expression.js';
import type { RulePolicyV2 } from './rule-policy.js';
import type { GovernanceHostKind } from '../../pain-signal-bridge-types.js';

// ─── Public types and limits ──────────────────────────────────────────────────

/** Upper bound of a block or reminder text, in `string.length` units. */
export const MAX_MESSAGE_CHARS = 3000;

/** Most out-of-scope targets listed by the scope-drift text. */
export const MAX_SCOPE_TARGETS_SHOWN = 5;

export interface PolicyMessageArgs {
  readonly evaluation: PolicyEvaluation;
  readonly policy: RulePolicyV2;
  readonly ctx: PolicyRenderContext;
  readonly locale: PdLocale;
}

export interface DecisionToolGuidanceState {
  readonly capabilityStage: 'listed' | 'discoverable' | 'unavailable' | 'unknown';
  readonly enabled: boolean;
  /** Receiving host; not evidence of an available tool. */
  readonly hostKind?: GovernanceHostKind;
}

export interface SituationGuidanceArgs {
  readonly declareHint: string | null;
  /** One entry per live rule (the card's `promptLine`). */
  readonly livePromptLines: readonly string[];
  readonly locale: PdLocale;
  readonly decisionToolState?: DecisionToolGuidanceState;
}

export interface ExpressionExplanation {
  /** The whole expression in one sentence. */
  readonly oneLine: string;
  /** One line per condition (an `or` gets a heading line and "- " lines). */
  readonly lines: readonly string[];
}

const MAX_TRIGGER_LINES_SHOWN = 3;
const MAX_LIST_ITEMS_SHOWN = 3;
const MAX_PREFIXES_SHOWN = 5;
const MAX_TARGET_CHARS = 200;
const MIN_SLOT_KEEP = 24;
const MAX_SHRINK_ROUNDS = 80;
const MAX_EXPR_DEPTH = 40;
const ELLIPSIS = '…';

// ─── Small text helpers ───────────────────────────────────────────────────────

function isControlCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** One line of plain text: tabs and line breaks become spaces, other control characters are dropped. */
function plain(value: unknown): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13) out += ' ';
    else if (!isControlCode(code)) out += ch;
  }
  return out;
}

/** Cut to at most `max` UTF-16 units, ending with an ellipsis; never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - ELLIPSIS.length);
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > room) break;
    out += ch;
  }
  return `${out}${ELLIPSIS}`;
}

function separator(locale: PdLocale): string {
  return locale === 'en' ? ', ' : '、';
}

function joinList(items: readonly string[], locale: PdLocale): string {
  return items.join(separator(locale));
}

function limitedList(items: readonly string[], max: number, locale: PdLocale): string {
  const shown = items.slice(0, max);
  const more = items.length > max ? ELLIPSIS : '';
  return `${joinList(shown, locale)}${more}`;
}

function bullets(lines: readonly string[]): readonly string[] {
  return lines.map((line) => `- ${line}`);
}

function ownValue(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? Reflect.get(record, key) : undefined;
}

// ─── Wording tables (design.md P-1, P-3, P-3b, P-4, P-9) ──────────────────────

interface Wording {
  readonly fallbackSession: string;
  readonly noFileYet: string;
  readonly situationReason: string;
  readonly noTrigger: string;
  readonly yes: string;
  readonly no: string;
  readonly not: string;
  readonly ops: Readonly<Record<CmpOp, string>>;
  readonly blockFirst: (label: string) => string;
  readonly why: (why: string) => string;
  readonly triggerHead: string;
  readonly missingHead: string;
  readonly questionsHead: string;
  readonly question: (name: string, question: string, id: string) => string;
  readonly howHead: string;
  readonly step1: string;
  readonly step2: (file: string) => string;
  readonly step3: (hint: string) => string;
  readonly retry: string;
  readonly waiveBlock: (remaining: number, hint: string) => readonly string[];
  readonly actHead: (name: string) => string;
  readonly doHead: string;
  readonly dontHead: string;
  readonly remindFirst: (label: string, names: readonly string[]) => string;
  readonly remindTrigger: (line: string) => string;
  readonly remindDone: (file: string, hint: string | null) => string;
  readonly remindEscalation: (remaining: number) => string;
  readonly remindWaive: (hint: string) => string;
  readonly scopeFirst: (revision: number | null, remind: boolean) => string;
  readonly scopeMore: (count: number) => string;
  readonly scopeWiden: (file: string, hint: string | null) => string;
  readonly scopeKeep: string;
  readonly fallback: (label: string, reason: string) => string;
}

const ZH_SESSION = 'PD 现在无法确定你的会话信息。请先在 PD Console 查看本会话状态。';
const EN_SESSION = 'PD cannot determine your session right now. Check this session in the PD Console first.';

const ZH: Wording = {
  fallbackSession: ZH_SESSION,
  noFileYet: '.principles/modes/ 下的一个 JSON 文件',
  situationReason: '一句话说明为什么属于这一类',
  noTrigger: '（没有可显示的触发说明）',
  yes: '是',
  no: '否',
  not: '并非：',
  ops: { '==': '等于', '!=': '不等于', '>': '大于', '>=': '不少于', '<': '小于', '<=': '不超过' },
  blockFirst: (label) => `[PD 规则] 继续这个动作之前，需要先进入「${label}」状态。`,
  why: (why) => `原因：${why}`,
  triggerHead: '为什么这次触发：',
  missingHead: '还缺这些步骤：',
  questionsHead: '这条规则还要求你回答：',
  question: (name, question, id) => `- 〔${name}〕${question}（在该动作产出的 customAnswers.${id} 中回答）`,
  howHead: '怎么做：',
  step1: '1. 真正完成上面的步骤，不要只是填表。每一步的要求见下面。',
  step2: (file) => `2. 把产出写进 ${file}（这个目录不会被拦截），格式：`,
  step3: (hint) => `3. 运行：${hint}`,
  retry: '完成后重新执行这个动作。',
  waiveBlock: (remaining, hint) => [
    // The reason travels in a file the hint names, never on the command line: free text there is read differently by every shell.
    `如果你确定这次触发不适用于当前情况，可以跳过一次（本会话还剩 ${remaining} 次）。先把理由（20 到 1000 个字符）写进下面命令里 --reason-file 指向的文件（这个目录不会被拦截），再运行：`,
    hint,
    '理由会交给 Owner 审阅。',
  ],
  actHead: (name) => `【${name}】`,
  doHead: '要做：',
  dontHead: '不要：',
  remindFirst: (label, names) => `[PD 提醒] 这个动作已放行，但按规则「${label}」，你现在应该先完成：${joinList(names, 'zh-CN')}。`,
  remindTrigger: (line) => `为什么提醒：${line}`,
  remindDone: (file, hint) => (hint === null ? `完成后把产出写进 ${file}。${ZH_SESSION}` : `完成后把产出写进 ${file} 并运行：${hint}`),
  remindEscalation: (remaining) => `如果继续不处理，再提醒 ${remaining} 次后，下一次同类动作会被拦下。`,
  remindWaive: (hint) => `如果这条提醒不适用，可以把理由（20 到 1000 个字符）写进命令里 --reason-file 指向的文件后申辩：${hint}`,
  scopeFirst: (revision, remind) => {
    const version = revision === null ? '' : `（第 ${revision} 版）`;
    return remind ? `[PD 提醒] 这次修改超出了你登记的范围${version}，已放行，但请先更新范围：` : `[PD 规则] 这次修改超出了你登记的范围${version}：`;
  },
  scopeMore: (count) => `……另有 ${count} 个`,
  scopeWiden: (file, hint) =>
    `如果确实需要扩大范围：在 ${file} 的 acts.scope.inScope 中加入这些路径，在 situation.reason 里写明原因，${hint === null ? ZH_SESSION : `然后运行：${hint}`}`,
  scopeKeep: '如果不需要：回到登记的范围内继续。',
  fallback: (label, reason) => `[PD 规则] 「${label}」状态未完成（原因：${reason}）。请在 PD Console 查看详情。`,
};

const EN: Wording = {
  fallbackSession: EN_SESSION,
  noFileYet: 'a JSON file under .principles/modes/',
  situationReason: 'one sentence on why this fits',
  noTrigger: '(no trigger explanation available)',
  yes: 'yes',
  no: 'no',
  not: 'not: ',
  ops: { '==': 'equal to', '!=': 'not equal to', '>': 'greater than', '>=': 'at least', '<': 'less than', '<=': 'at most' },
  blockFirst: (label) => `[PD rule] Before you continue with this action, enter the "${label}" state.`,
  why: (why) => `Why: ${why}`,
  triggerHead: 'What triggered this:',
  missingHead: 'Steps still missing:',
  questionsHead: 'This rule also asks you to answer:',
  question: (name, question, id) => `- [${name}] ${question} (answer in customAnswers.${id} of that step's output)`,
  howHead: 'What to do:',
  step1: '1. Actually do the steps above; do not just fill in the form. The details for each step are below.',
  step2: (file) => `2. Write the output to ${file} (this directory is never blocked), in this format:`,
  step3: (hint) => `3. Run: ${hint}`,
  retry: 'Then retry this action.',
  waiveBlock: (remaining, hint) => [
    `If you are sure this trigger does not fit the current situation, you may skip it once (${remaining} left in this session). Write your reason (20 to 1000 characters) into the file the --reason-file option below names (this directory is never blocked), then run:`,
    hint,
    'The Owner will review your reason.',
  ],
  actHead: (name) => `[${name}]`,
  doHead: 'Do:',
  dontHead: "Don't:",
  remindFirst: (label, names) => `[PD reminder] This action was allowed, but under the rule "${label}" you should first complete: ${joinList(names, 'en')}.`,
  remindTrigger: (line) => `What triggered this: ${line}`,
  remindDone: (file, hint) => (hint === null ? `When done, write the output to ${file}. ${EN_SESSION}` : `When done, write the output to ${file} and run: ${hint}`),
  remindEscalation: (remaining) => `If you keep going without doing this, after ${remaining} more reminder(s) the next such action will be blocked.`,
  remindWaive: (hint) => `If this reminder does not apply, you may waive it: write your reason (20 to 1000 characters) into the file the --reason-file option names, then run: ${hint}`,
  scopeFirst: (revision, remind) => {
    const version = revision === null ? '' : ` (revision ${revision})`;
    return remind
      ? `[PD reminder] This change goes outside the scope you declared${version}. It was allowed, but update the scope first:`
      : `[PD rule] This change goes outside the scope you declared${version}:`;
  },
  scopeMore: (count) => `...and ${count} more`,
  scopeWiden: (file, hint) =>
    `If you really need a wider scope: add these paths to acts.scope.inScope in ${file}, explain why in situation.reason, ${hint === null ? EN_SESSION : `then run: ${hint}`}`,
  scopeKeep: 'If not: continue within the declared scope.',
  fallback: (label, reason) => `[PD rule] The "${label}" state is not complete (reason: ${reason}). See the PD Console for details.`,
};

function wordingOf(locale: PdLocale): Wording {
  return locale === 'en' ? EN : ZH;
}

// ─── Fact, enum and value text (P-9) ──────────────────────────────────────────

function factLabel(id: FactId, locale: PdLocale): string {
  return isFactId(id) ? FACT_CATALOG[id].label[locale] : plain(String(id));
}

function enumText(fact: FactId | null, value: string, locale: PdLocale): string {
  if (fact === null || !isFactId(fact)) return plain(value);
  const labels = FACT_CATALOG[fact].enumLabels;
  if (labels === undefined || !Object.hasOwn(labels, value)) return plain(value);
  return labels[value]?.[locale] ?? plain(value);
}

function valueText(value: TraceValue, fact: FactId | null, locale: PdLocale): string {
  const w = wordingOf(locale);
  if (typeof value === 'boolean') return value ? w.yes : w.no;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return enumText(fact, value, locale);
  return joinList(value.map((item) => enumText(fact, item, locale)), locale);
}

function isTimeFactId(id: FactId): boolean {
  return isFactId(id) && FACT_CATALOG[id].type === 'time';
}

// ─── Operand sides: one shape for traces and for bare expressions ─────────────

type Side =
  | { readonly kind: 'fact'; readonly id: FactId; readonly value: TraceValue | null }
  | { readonly kind: 'const'; readonly value: TraceValue }
  | { readonly kind: 'count'; readonly window: number; readonly count: number | null; readonly filter: HistoryFilter }
  | { readonly kind: 'opaque' };

const OPAQUE: Side = { kind: 'opaque' };

function isTraceValue(value: unknown): value is TraceValue {
  return typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function isFilter(value: unknown): value is HistoryFilter {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sideFromTrace(operand: TraceOperand, leaf: TraceLeaf): Side {
  if (Object.hasOwn(operand, 'fact')) {
    const id = ownValue(operand, 'fact');
    if (typeof id !== 'string' || !isFactId(id)) return OPAQUE;
    const found = leaf.facts.find((fact) => fact.id === id);
    return { kind: 'fact', id, value: found === undefined ? null : found.value };
  }
  if (Object.hasOwn(operand, 'const')) {
    const value = ownValue(operand, 'const');
    return isTraceValue(value) ? { kind: 'const', value } : OPAQUE;
  }
  const window = ownValue(operand, 'window');
  const count = ownValue(operand, 'count');
  const filter = ownValue(operand, 'filter');
  if (typeof window === 'number' && typeof count === 'number' && isFilter(filter)) return { kind: 'count', window, count, filter };
  return OPAQUE;
}

function sideFromExpr(expr: Expr): Side {
  if (Object.hasOwn(expr, 'fact')) {
    const id: unknown = ownValue(expr, 'fact');
    return typeof id === 'string' && isFactId(id) ? { kind: 'fact', id, value: null } : OPAQUE;
  }
  if (Object.hasOwn(expr, 'const')) {
    const value = ownValue(expr, 'const');
    return isTraceValue(value) ? { kind: 'const', value } : OPAQUE;
  }
  if (Object.hasOwn(expr, 'countHistory')) {
    const filter = ownValue(expr, 'countHistory');
    const window = ownValue(expr, 'window');
    return isFilter(filter) ? { kind: 'count', window: typeof window === 'number' ? window : 100, count: null, filter } : OPAQUE;
  }
  return OPAQUE;
}

function sideLabel(side: Side, locale: PdLocale): string {
  if (side.kind === 'fact') return factLabel(side.id, locale);
  if (side.kind === 'const') return valueText(side.value, null, locale);
  return '…';
}

/** The value a side stands for, when it has one: the fact's traced value or the constant. */
function sideValue(side: Side, fact: FactId | null, locale: PdLocale): string | null {
  if (side.kind === 'const') return valueText(side.value, fact, locale);
  if (side.kind === 'fact' && side.value !== null) return valueText(side.value, side.id, locale);
  return null;
}

function flipOp(op: CmpOp): CmpOp {
  switch (op) {
    case '>':
      return '<';
    case '>=':
      return '<=';
    case '<':
      return '>';
    case '<=':
      return '>=';
    default:
      return op;
  }
}

// ─── History filter text ──────────────────────────────────────────────────────

const OUTCOME_TEXT: Readonly<Record<PdLocale, Readonly<Record<string, string>>>> = {
  'zh-CN': { success: '成功', failure: '失败', unknown: '结果未知' },
  en: { success: 'successful', failure: 'failed', unknown: 'of unknown result' },
};

function filterParts(filter: HistoryFilter, locale: PdLocale): readonly string[] {
  const zh = locale !== 'en';
  const parts: string[] = [];
  const or = zh ? '或' : ' or ';
  if (filter.kind !== undefined && filter.kind.length > 0) {
    const kinds = filter.kind.map((kind) => enumText('action.kind', kind, locale)).join(or);
    parts.push(zh ? `${kinds}类` : `of kind ${kinds}`);
  }
  if (filter.tool !== undefined && filter.tool.length > 0) {
    const tools = limitedList(filter.tool.map(plain), MAX_PREFIXES_SHOWN, locale);
    parts.push(zh ? `使用 ${tools}` : `using ${tools}`);
  }
  if (filter.outcome !== undefined && filter.outcome.length > 0) {
    parts.push(filter.outcome.map((outcome) => OUTCOME_TEXT[locale][outcome] ?? plain(outcome)).join(or));
  }
  if (filter.commandClass !== undefined && filter.commandClass.length > 0) {
    const classes = filter.commandClass.map((cls) => enumText('action.commandClasses', cls, locale)).join(or);
    parts.push(zh ? `${classes}命令` : `${classes} commands`);
  }
  if (filter.under !== undefined && filter.under.length > 0) {
    const prefixes = limitedList(filter.under.map(plain), MAX_PREFIXES_SHOWN, locale);
    parts.push(zh ? `涉及 ${prefixes} 下的文件` : `touching files under ${prefixes}`);
  }
  return parts;
}

function filterText(filter: HistoryFilter, locale: PdLocale): string {
  const parts = filterParts(filter, locale);
  if (parts.length > 0) return joinList(parts, locale);
  return locale === 'en' ? 'any action' : '任意操作';
}

// ─── Condition text (P-9) ─────────────────────────────────────────────────────

function countCompare(side: Extract<Side, { kind: 'count' }>, other: Side, op: CmpOp): (locale: PdLocale) => string {
  return (locale) => {
    const w = wordingOf(locale);
    const filter = filterText(side.filter, locale);
    const limit = sideValue(other, null, locale) ?? sideLabel(other, locale);
    if (locale === 'en') {
      return side.count === null
        ? `the number of the last ${side.window} actions that were ${filter} is ${w.ops[op]} ${limit}`
        : `${side.count} of the last ${side.window} actions were ${filter} (${w.ops[op]} ${limit})`;
    }
    return side.count === null
      ? `最近 ${side.window} 次操作中${filter}的次数${w.ops[op]} ${limit}`
      : `最近 ${side.window} 次操作中有 ${side.count} 次${filter}（${w.ops[op]} ${limit}）`;
  };
}

interface CmpSpec {
  readonly op: CmpOp;
  readonly left: Side;
  readonly right: Side;
}

function timeCompare(spec: { readonly op: CmpOp; readonly left: FactId; readonly right: FactId }, locale: PdLocale): string {
  const { op } = spec;
  const a = factLabel(spec.left, locale);
  const b = factLabel(spec.right, locale);
  const zh = locale !== 'en';
  switch (op) {
    case '>':
    case '>=':
      return zh ? `${a}晚于${b}` : `${a} is later than ${b}`;
    case '<':
    case '<=':
      return zh ? `${a}早于${b}` : `${a} is earlier than ${b}`;
    case '==':
      return zh ? `${a}与${b}是同一时间` : `${a} is the same time as ${b}`;
    default:
      return zh ? `${a}与${b}不是同一时间` : `${a} is not the same time as ${b}`;
  }
}

function factVsConst(fact: Extract<Side, { kind: 'fact' }>, constant: TraceValue, op: CmpOp): (locale: PdLocale) => string {
  return (locale) => {
    const w = wordingOf(locale);
    const label = factLabel(fact.id, locale);
    const zh = locale !== 'en';
    if (typeof constant === 'string' && (op === '==' || op === '!=')) {
      const text = enumText(fact.id, constant, locale);
      if (zh) return op === '==' ? `${label}是「${text}」` : `${label}不是「${text}」`;
      return op === '==' ? `${label} is "${text}"` : `${label} is not "${text}"`;
    }
    const limit = valueText(constant, fact.id, locale);
    const value = fact.value === null ? null : valueText(fact.value, fact.id, locale);
    if (zh) return value === null ? `${label}${w.ops[op]} ${limit}` : `${label}为 ${value}（${w.ops[op]} ${limit}）`;
    return value === null ? `${label} is ${w.ops[op]} ${limit}` : `${label} is ${value} (${w.ops[op]} ${limit})`;
  };
}

function genericCompare(spec: CmpSpec, locale: PdLocale): string {
  const { op, left: a, right: b } = spec;
  return `${sideValue(a, null, locale) ?? sideLabel(a, locale)} ${wordingOf(locale).ops[op]} ${sideValue(b, null, locale) ?? sideLabel(b, locale)}`;
}

function describeCmp(spec: CmpSpec, locale: PdLocale): string {
  const { op, left: a, right: b } = spec;
  if (a.kind === 'count') return countCompare(a, b, op)(locale);
  if (b.kind === 'count') return countCompare(b, a, flipOp(op))(locale);
  if (a.kind === 'fact' && b.kind === 'fact') {
    return isTimeFactId(a.id) && isTimeFactId(b.id) ? timeCompare({ op, left: a.id, right: b.id }, locale) : genericCompare(spec, locale);
  }
  if (a.kind === 'fact' && b.kind === 'const') return factVsConst(a, b.value, op)(locale);
  if (a.kind === 'const' && b.kind === 'fact') return factVsConst(b, a.value, flipOp(op))(locale);
  return genericCompare(spec, locale);
}

/** "{label} is one of {values}" when the fact is on the left, "{label} includes {value}" when it is on the right. */
function describeIn(left: Side, right: Side, locale: PdLocale): string {
  const zh = locale !== 'en';
  if (left.kind === 'fact') {
    const values = sideValue(right, left.id, locale);
    const label = factLabel(left.id, locale);
    if (values === null) return zh ? `${label}是${sideLabel(right, locale)}中的一个` : `${label} is one of ${sideLabel(right, locale)}`;
    return zh ? `${label}是 ${values}` : `${label} is one of ${values}`;
  }
  if (right.kind === 'fact' && left.kind === 'const') {
    const label = factLabel(right.id, locale);
    const value = valueText(left.value, right.id, locale);
    return zh ? `${label}包含 ${value}` : `${label} includes ${value}`;
  }
  return genericCompare({ op: '==', left, right }, locale);
}

function describeAnyIn(spec: { readonly left: Side; readonly right: Side; readonly common: readonly string[] | null }, locale: PdLocale): string {
  const { left, right, common } = spec;
  const zh = locale !== 'en';
  const subject = left.kind === 'fact' ? left : right.kind === 'fact' ? right : null;
  if (subject === null) return genericCompare({ op: '==', left, right }, locale);
  const other = subject === left ? right : left;
  const label = factLabel(subject.id, locale);
  const shared = common !== null && common.length > 0 ? joinList(common.map((item) => enumText(subject.id, item, locale)), locale) : null;
  const values = shared ?? sideValue(other, subject.id, locale);
  if (values === null) return zh ? `${label}包含${sideLabel(other, locale)}中的值` : `${label} includes values of ${sideLabel(other, locale)}`;
  return zh ? `${label}包含 ${values}` : `${label} includes ${values}`;
}

function describeAnyUnder(spec: { readonly prefixes: readonly string[]; readonly hits: readonly string[]; readonly hitPrefix: string | null }, locale: PdLocale): string {
  const prefix = spec.hitPrefix === null ? limitedList(spec.prefixes.map(plain), MAX_PREFIXES_SHOWN, locale) : plain(spec.hitPrefix);
  const hits = spec.hits.slice(0, MAX_LIST_ITEMS_SHOWN).map(plain);
  if (locale === 'en') return `some changed files are under ${prefix}${hits.length > 0 ? `: ${joinList(hits, locale)}` : ''}`;
  return `修改的文件中有位于 ${prefix} 下的${hits.length > 0 ? `：${joinList(hits, locale)}` : ''}`;
}

function describeAllUnder(prefixes: readonly string[], locale: PdLocale): string {
  const list = limitedList(prefixes.map(plain), MAX_PREFIXES_SHOWN, locale);
  return locale === 'en' ? `all changed files are under ${list}` : `修改的文件全部位于 ${list} 下`;
}

function describeKnown(id: FactId, known: boolean, locale: PdLocale): string {
  const label = factLabel(id, locale);
  if (locale === 'en') return known ? `${label} is known` : `${label} is unknown`;
  return known ? `已知${label}` : `${label}未知`;
}

function describeFactLeaf(id: FactId, locale: PdLocale): string {
  return factLabel(id, locale);
}

function describeConstLeaf(locale: PdLocale): string {
  return locale === 'en' ? 'a fixed condition holds' : '固定条件成立';
}

function leafText(leaf: TraceLeaf, locale: PdLocale): string {
  const { detail } = leaf;
  switch (detail.kind) {
    case 'const':
      return describeConstLeaf(locale);
    case 'fact':
      return describeFactLeaf(detail.fact, locale);
    case 'known':
      return describeKnown(detail.fact, detail.known, locale);
    case 'cmp':
      return describeCmp({ op: detail.op, left: sideFromTrace(detail.left, leaf), right: sideFromTrace(detail.right, leaf) }, locale);
    case 'in':
      return describeIn(sideFromTrace(detail.left, leaf), sideFromTrace(detail.right, leaf), locale);
    case 'anyIn':
      return describeAnyIn({ left: sideFromTrace(detail.left, leaf), right: sideFromTrace(detail.right, leaf), common: detail.common }, locale);
    case 'anyUnder':
      return describeAnyUnder(detail, locale);
    case 'allUnder':
      return describeAllUnder(detail.prefixes, locale);
  }
}

/** A `known` leaf already says "known" or "unknown" in its own text; every other negated leaf gets the "not" prefix. */
function negationPrefix(leaf: TraceLeaf, locale: PdLocale): string {
  if (leaf.negated !== true || leaf.detail.kind === 'known') return '';
  return wordingOf(locale).not;
}

/**
 * One plain-language line per condition of an evaluation trace (P-9). A leaf that
 * is evidence under a `not` (`negated`) gets the "not:" prefix. Never throws;
 * a leaf it cannot read becomes a short placeholder line.
 */
export function explainTrace(trace: ExprTrace, locale: PdLocale): readonly string[] {
  const conditions: unknown = Reflect.get(trace, 'conditions');
  if (!Array.isArray(conditions)) return [];
  return conditions.map((leaf: TraceLeaf) => {
    try {
      return `${negationPrefix(leaf, locale)}${leafText(leaf, locale)}`;
    } catch {
      return wordingOf(locale).noTrigger;
    }
  });
}

// ─── Whole-expression explanation (P-9, used by the rule card) ────────────────

type AndExpr = Extract<Expr, { readonly and: readonly Expr[] }>;
type OrExpr = Extract<Expr, { readonly or: readonly Expr[] }>;
type NotExpr = Extract<Expr, { readonly not: Expr }>;
type CmpExpr = Extract<Expr, { readonly cmp: CmpOp }>;
type InExpr = Extract<Expr, { readonly in: Expr }>;
type AnyInExpr = Extract<Expr, { readonly anyIn: Expr }>;
type AnyUnderExpr = Extract<Expr, { readonly anyUnder: Expr }>;
type AllUnderExpr = Extract<Expr, { readonly allUnder: Expr }>;

const isAnd = (e: Expr): e is AndExpr => Object.hasOwn(e, 'and');
const isOr = (e: Expr): e is OrExpr => Object.hasOwn(e, 'or');
const isNot = (e: Expr): e is NotExpr => Object.hasOwn(e, 'not');
const isCmp = (e: Expr): e is CmpExpr => Object.hasOwn(e, 'cmp');
const isIn = (e: Expr): e is InExpr => Object.hasOwn(e, 'in');
const isAnyIn = (e: Expr): e is AnyInExpr => Object.hasOwn(e, 'anyIn');
const isAnyUnder = (e: Expr): e is AnyUnderExpr => Object.hasOwn(e, 'anyUnder');
const isAllUnder = (e: Expr): e is AllUnderExpr => Object.hasOwn(e, 'allUnder');

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function leafOfExpr(expr: Expr, locale: PdLocale): string {
  if (isCmp(expr)) return describeCmp({ op: expr.cmp, left: sideFromExpr(expr.left), right: sideFromExpr(expr.right) }, locale);
  if (isIn(expr)) return describeIn(sideFromExpr(expr.in), sideFromExpr(expr.list), locale);
  if (isAnyIn(expr)) return describeAnyIn({ left: sideFromExpr(expr.anyIn), right: sideFromExpr(expr.list), common: null }, locale);
  if (isAnyUnder(expr)) return describeAnyUnder({ prefixes: stringList(ownValue(expr, 'prefixes')), hits: [], hitPrefix: null }, locale);
  if (isAllUnder(expr)) return describeAllUnder(stringList(ownValue(expr, 'prefixes')), locale);
  if (Object.hasOwn(expr, 'known')) {
    const id: unknown = ownValue(expr, 'known');
    return typeof id === 'string' && isFactId(id) ? describeKnown(id, true, locale) : '…';
  }
  if (Object.hasOwn(expr, 'fact')) {
    const side = sideFromExpr(expr);
    return side.kind === 'fact' ? describeFactLeaf(side.id, locale) : '…';
  }
  return describeConstLeaf(locale);
}

function childrenOf(expr: Expr): readonly Expr[] | null {
  if (isAnd(expr)) return expr.and;
  if (isOr(expr)) return expr.or;
  return null;
}

function oneLineOf(expr: Expr, locale: PdLocale, depth: number): string {
  if (depth > MAX_EXPR_DEPTH) return '…';
  const zh = locale !== 'en';
  const glue = zh ? '；' : '; ';
  const nested = (child: Expr): string => {
    const text = oneLineOf(child, locale, depth + 1);
    return childrenOf(child) !== null ? (zh ? `（${text}）` : `(${text})`) : text;
  };
  if (isAnd(expr)) return `${zh ? '同时满足：' : 'all of: '}${expr.and.map(nested).join(glue)}`;
  if (isOr(expr)) return `${zh ? '以下任一：' : 'any of: '}${expr.or.map(nested).join(glue)}`;
  if (isNot(expr)) return `${wordingOf(locale).not}${nested(expr.not)}`;
  return leafOfExpr(expr, locale);
}

function linesOf(expr: Expr, locale: PdLocale): readonly string[] {
  const zh = locale !== 'en';
  if (isAnd(expr)) return expr.and.map((child) => oneLineOf(child, locale, 1));
  if (isOr(expr)) return [zh ? '以下任一：' : 'any of:', ...bullets(expr.or.map((child) => oneLineOf(child, locale, 1)))];
  return [oneLineOf(expr, locale, 0)];
}

/**
 * Explain a whole rule expression in plain language (P-9): `and` reads
 * "all of", `or` reads "any of", `not` reads "not:". Used by the rule card.
 * Never throws; an expression it cannot read is explained by a short placeholder.
 */
export function explainExpression(expr: Expr, locale: PdLocale): ExpressionExplanation {
  try {
    return { oneLine: oneLineOf(expr, locale, 0), lines: linesOf(expr, locale) };
  } catch {
    const text = wordingOf(locale).noTrigger;
    return { oneLine: text, lines: [text] };
  }
}

// ─── Block and reminder text (P-3, P-3b) ──────────────────────────────────────

interface QuestionLine {
  readonly name: string;
  readonly id: string;
  readonly question: string;
}

interface ActBlock {
  readonly name: string;
  readonly doList: readonly string[];
  readonly dontList: readonly string[];
  readonly fixedNote: string | null;
}

interface SkeletonAct {
  readonly id: CognitiveActId;
  readonly skeleton: Readonly<Record<string, unknown>>;
  readonly checks: readonly string[];
}

/** Everything the block and reminder texts show; the string slots are what the last-resort cut may shorten. */
interface Model {
  readonly label: string;
  readonly why: string;
  readonly triggers: readonly string[];
  readonly missingTitles: readonly string[];
  readonly missingNames: readonly string[];
  readonly questions: readonly QuestionLine[];
  readonly file: string;
  readonly declareHint: string | null;
  readonly decisionToolAvailable: boolean;
  /** Non-null only when waivers are allowed and remain. */
  readonly waiveHint: string | null;
  readonly waiversRemaining: number;
  /** Further reminders before the block tier; null when the rule does not escalate. */
  readonly escalationLeft: number | null;
  readonly actBlocks: readonly ActBlock[];
  readonly skeletonActs: readonly SkeletonAct[];
}

type SkeletonDetail = 'full' | 'fields' | 'keys';

interface Level {
  readonly dontLists: boolean;
  readonly fixedNotes: boolean;
  readonly doLists: boolean;
  readonly skeleton: SkeletonDetail;
  readonly triggers: number;
}

const FULL_LEVEL: Level = { dontLists: true, fixedNotes: true, doLists: true, skeleton: 'full', triggers: MAX_TRIGGER_LINES_SHOWN };
const NO_ACT_DETAILS: Level = { dontLists: false, fixedNotes: false, doLists: false, skeleton: 'full', triggers: MAX_TRIGGER_LINES_SHOWN };
/** The last resort before any inserted string is cut: only the act keys in the skeleton, on one line. */
const LAST_LEVEL: Level = { ...NO_ACT_DETAILS, skeleton: 'keys', triggers: 1 };

/**
 * Shortening steps, in order (design section 12): 1 drop every act's "do not"
 * list; 2 drop the act details outside the output skeleton (the "do" lists and
 * the fixed note; the act then only appears in the missing-steps list and the
 * skeleton); 3 keep two trigger lines; 4 and 5 are additions for the extreme
 * case: shrink the fields inside the skeleton, then keep only the act keys in
 * a one-line skeleton and a single trigger line.
 */
const LEVELS: readonly Level[] = [
  FULL_LEVEL,
  { ...FULL_LEVEL, dontLists: false },
  NO_ACT_DETAILS,
  { ...NO_ACT_DETAILS, triggers: 2 },
  { ...NO_ACT_DETAILS, skeleton: 'fields', triggers: 2 },
  LAST_LEVEL,
];

function isActId(id: unknown): id is CognitiveActId {
  return typeof id === 'string' && Object.hasOwn(COGNITIVE_ACTS, id);
}

function unansweredChecks(args: PolicyMessageArgs): readonly { readonly id: string; readonly act: CognitiveActId; readonly question: string }[] {
  const wanted = new Set(args.evaluation.missing.customChecks);
  const checks = args.policy.obligation.customChecks.filter((check) => wanted.has(check.id) && isActId(check.act));
  return checks.filter((check, index) => checks.findIndex((other) => other.id === check.id) === index);
}

function actIdsOf(args: PolicyMessageArgs): readonly CognitiveActId[] {
  return args.evaluation.missing.acts.filter(isActId);
}

function missingLines(args: PolicyMessageArgs): { readonly titles: readonly string[]; readonly names: readonly string[] } {
  const { locale } = args;
  const ids = actIdsOf(args);
  return {
    titles: ids.map((id) => plain(COGNITIVE_ACTS[id].text[locale].title)),
    names: ids.map((id) => plain(COGNITIVE_ACTS[id].text[locale].name)),
  };
}

function questionLines(args: PolicyMessageArgs): readonly QuestionLine[] {
  return unansweredChecks(args).map((check) => ({
    name: plain(COGNITIVE_ACTS[check.act].text[args.locale].name),
    id: plain(check.id),
    question: plain(check.question),
  }));
}

function actBlocksOf(args: PolicyMessageArgs): readonly ActBlock[] {
  return actIdsOf(args).map((id) => {
    const text = COGNITIVE_ACTS[id].text[args.locale];
    return {
      name: plain(text.name),
      doList: text.doList.map(plain),
      dontList: text.dontList.map(plain),
      fixedNote: text.fixedNote === undefined ? null : plain(text.fixedNote),
    };
  });
}

/** Acts that need an entry in the declaration: the missing acts and the acts whose follow-up questions are unanswered. */
function skeletonActsOf(args: PolicyMessageArgs): readonly SkeletonAct[] {
  const checks = unansweredChecks(args);
  const wanted = new Set<CognitiveActId>([...actIdsOf(args), ...checks.map((check) => check.act)]);
  const ordered = [...args.policy.obligation.acts.filter((id) => wanted.has(id)), ...[...wanted].filter((id) => !args.policy.obligation.acts.includes(id))];
  return ordered.filter(isActId).map((id) => ({
    id,
    skeleton: COGNITIVE_ACTS[id].outputSkeleton[args.locale],
    checks: checks.filter((check) => check.act === id).map((check) => plain(check.id)),
  }));
}

function hintOf(value: string | null | undefined): string | null {
  const text = plain(value);
  return text.length > 0 ? text : null;
}

/**
 * The token in a waive hint that the rule being blocked replaces. It travels inside the
 * command as an option value, so it is plain text in every shell; host-runtime writes the
 * same token when it renders the hint.
 */
const WAIVE_HINT_RULE_ID = '__RULE_ID__';

function waiveHintOf(args: PolicyMessageArgs): string | null {
  const { ctx } = args;
  if (ctx.enforcement.waiverQuota <= 0 || !(ctx.waiversRemaining > 0)) return null;
  const hint = hintOf(ctx.waiveHint);
  if (hint === null) return null;
  const ruleId = plain(ctx.ruleId);
  return ruleId.length > 0 ? hint.split(WAIVE_HINT_RULE_ID).join(ruleId) : hint;
}

function escalationLeftOf(ctx: PolicyRenderContext): number | null {
  const { start, escalateAfterReminders } = ctx.enforcement;
  if (start !== 'remind' || escalateAfterReminders === null) return null;
  const used = ctx.remindersUsed ?? 0;
  return Math.max(0, escalateAfterReminders - used - 1);
}

function triggerLines(args: PolicyMessageArgs): readonly string[] {
  const lines = explainTrace(args.evaluation.trace, args.locale).map(plain).filter((line) => line.length > 0);
  return lines.length > 0 ? lines.slice(0, MAX_TRIGGER_LINES_SHOWN) : [wordingOf(args.locale).noTrigger];
}

function modelOf(args: PolicyMessageArgs): Model {
  const { ctx, locale } = args;
  const missing = missingLines(args);
  return {
    label: plain(args.policy.obligation.label),
    why: plain(args.policy.messages.why),
    triggers: triggerLines(args),
    missingTitles: missing.titles,
    missingNames: missing.names,
    questions: questionLines(args),
    file: hintOf(ctx.suggestedFile) ?? wordingOf(locale).noFileYet,
    declareHint: hintOf(ctx.declareHint),
    decisionToolAvailable: ctx.decisionToolAvailable === true,
    waiveHint: waiveHintOf(args),
    waiversRemaining: ctx.waiversRemaining,
    escalationLeft: escalationLeftOf(ctx),
    actBlocks: actBlocksOf(args),
    skeletonActs: skeletonActsOf(args),
  };
}

function skeletonEntry(act: SkeletonAct, detail: SkeletonDetail): Record<string, unknown> {
  const fields: Record<string, unknown> =
    detail === 'full' ? { ...act.skeleton } : detail === 'fields' ? Object.fromEntries(Object.keys(act.skeleton).map((key) => [key, '...'])) : {};
  if (act.checks.length > 0) fields.customAnswers = Object.fromEntries(act.checks.map((id) => [id, '...']));
  return fields;
}

function skeletonDecisionBasis(detail: SkeletonDetail): Record<string, unknown> {
  // Only the two required keys. The optional ones (overridden, conflictResolution, readOnly) are
  // explained by the situation guidance; repeating them here pushed a normal-size English block
  // text over the limit, and the first shortening step drops every act's do-not list to pay for it.
  if (detail === 'full') return { principles: [{ principleId: '<id>' }], rationale: '<10-500 chars>' };
  if (detail === 'fields') return { principles: [], rationale: '...' };
  return {};
}

function skeletonJson(m: Model, level: Level, locale: PdLocale): string {
  const acts = Object.fromEntries(m.skeletonActs.map((act) => [act.id, skeletonEntry(act, level.skeleton)]));
  const body = {
    version: 2,
    situation: { class: 'substantial', reason: wordingOf(locale).situationReason },
    mode: m.label,
    acts,
    decisionBasis: skeletonDecisionBasis(level.skeleton),
  };
  return level.skeleton === 'keys' ? JSON.stringify(body) : JSON.stringify(body, null, 2);
}

function actBlockLines(block: ActBlock, level: Level, w: Wording): readonly string[] {
  const lines: string[] = [w.actHead(block.name)];
  if (level.doLists) lines.push(w.doHead, ...bullets(block.doList));
  if (level.dontLists) lines.push(w.dontHead, ...bullets(block.dontList));
  if (level.fixedNotes && block.fixedNote !== null) lines.push(block.fixedNote);
  return lines;
}

function waiverLines(m: Model, w: Wording): readonly string[] {
  return m.waiveHint === null ? [] : w.waiveBlock(m.waiversRemaining, m.waiveHint);
}

function questionSection(m: Model, w: Wording): readonly string[] {
  if (m.questions.length === 0) return [];
  return [w.questionsHead, ...m.questions.map((q) => w.question(q.name, q.question, q.id))];
}

function toolRecoveryLines(m: Model, level: Level, locale: PdLocale): readonly string[] {
  const actIds = m.skeletonActs.map((act) => act.id);
  const checkIds = m.questions.map((q) => q.id);
  const en = locale === 'en';
  if (level.skeleton === 'keys') {
    const actsText = actIds.length > 0 ? actIds.join(', ') : (en ? 'required steps' : '所需步骤');
    const checksText = checkIds.length > 0 ? (en ? `; answers: ${checkIds.join(', ')}` : `；回答：${checkIds.join('、')}`) : '';
    return [en
      ? `2. If available this turn, call pd_register_decision with situation, decision, ${actsText}${checksText}.`
      : `2. 若本轮工具可用，调用 pd_register_decision，填写 situation、decision 及 ${actsText}${checksText}。`];
  }
  if (level.skeleton === 'fields') {
    const actsText = actIds.length > 0 ? actIds.join(', ') : (en ? 'required steps' : '所需步骤');
    const checksText = checkIds.length > 0
      ? (en ? `; answers for: ${checkIds.join(', ')}` : `；并在 answers 中回答：${checkIds.join('、')}`)
      : '';
    return [en
      ? `2. If available this turn, call pd_register_decision with situation, decision, and required fields for: ${actsText}${checksText}.`
      : `2. 若本轮工具可用，调用 pd_register_decision，填写 situation、decision 以及以下动作的必填字段：${actsText}${checksText}。`];
  }
  const fields = Object.fromEntries(
    m.skeletonActs.map((act) => [act.id, { ...act.skeleton }]),
  );
  const payload = {
    situation: 'substantial',
    decision: wordingOf(locale).situationReason,
    ...fields,
    ...(checkIds.length > 0
      ? { answers: m.skeletonActs.flatMap((act) => act.checks.map((id) => ({ act: act.id, id, answer: '...' }))) }
      : {}),
  };
  return [
    en
      ? '2. If available this turn, call pd_register_decision with this shape (include live answers if listed above):'
      : '2. 若本轮工具可用，调用 pd_register_decision，按以下结构提交（如有附加问题请在 answers 中作答）：',
    JSON.stringify(payload, null, 2),
  ];
}

function buildBlock(m: Model, level: Level, locale: PdLocale): string {
  const w = wordingOf(locale);
  const lines: string[] = [w.blockFirst(m.label), w.why(m.why), w.triggerHead, ...bullets(m.triggers.slice(0, level.triggers))];
  if (m.missingTitles.length > 0) lines.push(w.missingHead, ...bullets(m.missingTitles));
  lines.push(...questionSection(m, w));
  if (m.decisionToolAvailable && m.declareHint === null) {
    lines.push('', w.howHead, w.step1, ...toolRecoveryLines(m, level, locale), w.retry);
  } else {
    lines.push('', w.howHead, w.step1, w.step2(m.file), skeletonJson(m, level, locale));
    lines.push(m.declareHint === null ? `3. ${w.fallbackSession}` : w.step3(m.declareHint), w.retry);
  }
  lines.push(...waiverLines(m, w));
  if (level.doLists || level.dontLists || level.fixedNotes) {
    for (const block of m.actBlocks) lines.push('', ...actBlockLines(block, level, w));
  }
  return lines.join('\n');
}

function remindedNames(args: PolicyMessageArgs, m: Model): readonly string[] {
  if (m.missingNames.length > 0) return m.missingNames;
  const fromChecks = unansweredChecks(args).map((check) => plain(COGNITIVE_ACTS[check.act].text[args.locale].name));
  const names = fromChecks.length > 0 ? fromChecks : args.policy.obligation.acts.filter(isActId).map((id) => plain(COGNITIVE_ACTS[id].text[args.locale].name));
  return names.filter((name, index) => names.indexOf(name) === index);
}

function buildReminder(m: Model, names: readonly string[], locale: PdLocale): string {
  const w = wordingOf(locale);
  const first = m.triggers[0] ?? w.noTrigger;
  const lines: string[] = [w.remindFirst(m.label, names), w.why(m.why), w.remindTrigger(first)];
  lines.push(...questionSection(m, w));
  lines.push(w.remindDone(m.file, m.declareHint));
  if (m.escalationLeft !== null) lines.push(w.remindEscalation(m.escalationLeft));
  if (m.waiveHint !== null) lines.push(w.remindWaive(m.waiveHint));
  return lines.join('\n');
}

// ─── Fitting a text into the length limit ─────────────────────────────────────

interface Slot {
  readonly text: string;
  readonly replace: (next: string) => Model;
}

/** The inserted strings the last-resort cut may shorten. `why` is never one of them. */
function slotsOf(m: Model): readonly Slot[] {
  const slots: Slot[] = [];
  m.triggers.forEach((text, index) => {
    slots.push({ text, replace: (next) => ({ ...m, triggers: m.triggers.map((line, i) => (i === index ? next : line)) }) });
  });
  m.questions.forEach((q, index) => {
    slots.push({ text: q.question, replace: (next) => ({ ...m, questions: m.questions.map((item, i) => (i === index ? { ...item, question: next } : item)) }) });
  });
  slots.push({ text: m.file, replace: (next) => ({ ...m, file: next }) });
  if (m.declareHint !== null) slots.push({ text: m.declareHint, replace: (next) => ({ ...m, declareHint: next }) });
  if (m.waiveHint !== null) slots.push({ text: m.waiveHint, replace: (next) => ({ ...m, waiveHint: next }) });
  return slots;
}

function longestSlot(m: Model): Slot | null {
  let best: Slot | null = null;
  for (const slot of slotsOf(m)) {
    if (slot.text.length > MIN_SLOT_KEEP && (best === null || slot.text.length > best.text.length)) best = slot;
  }
  return best;
}

/**
 * Build the text at each shortening level until it fits. When even the last
 * level is too long, cut the longest inserted string other than `why`, round by
 * round; if that is not enough, cut the whole text.
 */
function fit(model: Model, build: (m: Model, level: Level) => string): string {
  for (const level of LEVELS) {
    const text = build(model, level);
    if (text.length <= MAX_MESSAGE_CHARS) return text;
  }
  let current = model;
  let text = build(current, LAST_LEVEL);
  for (let round = 0; round < MAX_SHRINK_ROUNDS && text.length > MAX_MESSAGE_CHARS; round += 1) {
    const slot = longestSlot(current);
    if (slot === null) break;
    current = slot.replace(truncate(slot.text, Math.max(MIN_SLOT_KEEP, slot.text.length - (text.length - MAX_MESSAGE_CHARS))));
    text = build(current, LAST_LEVEL);
  }
  return truncate(text, MAX_MESSAGE_CHARS);
}

// ─── Public renderers ─────────────────────────────────────────────────────────

function safeText(value: unknown): string {
  return plain(value);
}

function fallbackMessage(args: PolicyMessageArgs): string {
  const label = safeText(Reflect.get(Reflect.get(Reflect.get(args, 'policy') ?? {}, 'obligation') ?? {}, 'label'));
  const reason = safeText(Reflect.get(Reflect.get(args, 'evaluation') ?? {}, 'reason'));
  const locale: PdLocale = Reflect.get(args, 'locale') === 'en' ? 'en' : 'zh-CN';
  return truncate(wordingOf(locale).fallback(label, reason), MAX_MESSAGE_CHARS);
}

/**
 * The text that blocks an action (P-3). At most `MAX_MESSAGE_CHARS`; always
 * contains the state name, `messages.why`, a trigger line, every missing act's
 * title, every unanswered question and the declare command.
 */
export function renderBlockMessage(args: PolicyMessageArgs): string {
  try {
    return fit(modelOf(args), (m, level) => buildBlock(m, level, args.locale));
  } catch {
    return fallbackMessage(args);
  }
}

/**
 * The reminder that accompanies an allowed action (P-3b). At most
 * `MAX_MESSAGE_CHARS`. Unanswered follow-up questions are listed too, so the
 * host can answer them at the first attempt.
 */
export function renderReminderMessage(args: PolicyMessageArgs): string {
  try {
    const model = modelOf(args);
    const names = remindedNames(args, model);
    return fit(model, (m) => buildReminder(m, names, args.locale));
  } catch {
    return fallbackMessage(args);
  }
}

function scopeTargets(args: PolicyMessageArgs): readonly string[] {
  const targets = Array.isArray(args.evaluation.outOfScope) ? args.evaluation.outOfScope : [];
  return targets.filter((item): item is string => typeof item === 'string').map((item) => truncate(plain(item), MAX_TARGET_CHARS));
}

function buildScopeDrift(args: PolicyMessageArgs): string {
  const { ctx, locale } = args;
  const w = wordingOf(locale);
  const targets = scopeTargets(args);
  const shown = targets.slice(0, MAX_SCOPE_TARGETS_SHOWN);
  const remind = args.evaluation.conclusion === 'remind';
  const revision = typeof ctx.scopeRevision === 'number' ? ctx.scopeRevision : null;
  const file = hintOf(ctx.suggestedFile) ?? w.noFileYet;
  const lines: string[] = [w.scopeFirst(revision, remind), ...bullets(shown)];
  if (targets.length > shown.length) lines.push(w.scopeMore(targets.length - shown.length));
  const declareHint = hintOf(ctx.declareHint);
  const widenLine = ctx.decisionToolAvailable === true && declareHint === null
    ? (locale === 'en'
      ? 'Only for an already authorized wider scope, if available this turn, call pd_register_decision with updated scope.inScope including these paths and explain why in decision.'
      : '仅在扩大范围已获授权且本轮工具可用时，调用 pd_register_decision，在 scope.inScope 中加入这些路径，并在 decision 中写明原因。')
    : w.scopeWiden(file, declareHint);
  lines.push(widenLine, w.scopeKeep);
  return truncate(lines.join('\n'), MAX_MESSAGE_CHARS);
}

/**
 * The text for a change outside the registered scope (P-4). Lists at most
 * `MAX_SCOPE_TARGETS_SHOWN` targets and the number left out. The reminder tier
 * has its own first line ("allowed, but update the scope first").
 */
export function renderScopeDriftMessage(args: PolicyMessageArgs): string {
  try {
    return buildScopeDrift(args);
  } catch {
    return fallbackMessage(args);
  }
}

const SITUATION_ZH_HEAD: readonly string[] = [
  '[PD 工作状态]',
  '动手之前，先判断当前情况属于哪一类，再决定投入多少思考：',
  '- 例行：小而清楚，容易回退。直接做。',
  '- 实质：涉及多个文件或模块，需要先了解现状。先调查，再划定范围。',
  '- 重大：难以回退、影响面大、方向不明，或者有多种做法。先澄清目标、调查现状、权衡做法，并预判风险。',
  '- 受阻：同样的尝试已经失败。停下来诊断原因，不要换个写法继续试。',
  '- 收尾：准备提交或交付。先对照目标验证结果。',
  '拿不准时，按更高一级处理。',
  '',
  '进入例行以外的状态时，把每一步的产出写进 .principles/modes/ 下的一个 JSON 文件，然后运行：',
];

const SITUATION_ZH_FORMAT: readonly string[] = [
  '文件格式：{"version":2,"situation":{"class":"routine|substantial|high_stakes|blocked|closing","reason":"..."},"mode":"状态名称","acts":{...每一步的产出...},"decisionBasis":{"principles":[{"principleId":"<id>"}],"rationale":"<10-500 chars>"}}',
  '每次只需登记本次完成的步骤；若无适用原则，principles 填 []。可选字段：principles[].overridden、conflictResolution（有 overridden:true 时必填）、readOnly（仅无 scope/escalate 时可用）。',
];

const SITUATION_EN_HEAD: readonly string[] = [
  '[PD working state]',
  'Before you act, decide which kind of situation this is, then spend thinking accordingly:',
  '- Routine: small, clear, easy to undo. Just do it.',
  '- Substantial: touches several files or modules, or you need to learn how things work now. Investigate first, then set the scope.',
  '- High-stakes: hard to undo, wide impact, unclear direction, or more than one reasonable approach. Clarify the goal, investigate, weigh the options, and anticipate the risks first.',
  '- Blocked: the same attempt has already failed. Stop and diagnose the cause instead of retrying with small variations.',
  '- Closing: you are about to commit or deliver. Verify the result against the goal first.',
  'When unsure, treat it as the next level up.',
  '',
  'When you enter any state other than routine, write the output of each step to a JSON file under .principles/modes/ and run:',
];

const SITUATION_EN_FORMAT: readonly string[] = [
  'File format: {"version":2,"situation":{"class":"routine|substantial|high_stakes|blocked|closing","reason":"..."},"mode":"state name","acts":{...output of each step...},"decisionBasis":{"principles":[{"principleId":"<id>"}],"rationale":"<10-500 chars>"}}',
  'Declare only the steps you completed this time; use principles: [] when none apply. Optional fields: principles[].overridden, conflictResolution (required when overridden:true), readOnly (only without scope/escalate).',
];

/**
 * The working-state guidance injected into the prompt (P-1): the five kinds of
 * situation, how to declare, and one line per live rule. The rule section is
 * left out when no rule is live.
 */
export function renderSituationGuidance(args: SituationGuidanceArgs): string {
  const en = args.locale === 'en';
  const hint = hintOf(args.declareHint);
  const rules = args.livePromptLines.map(plain).filter((line) => line.length > 0);
  const head = en ? SITUATION_EN_HEAD : SITUATION_ZH_HEAD;
  const toolState = args.decisionToolState;
  // OpenClaw's before_prompt_build does not reveal the current tool list.
  // Keep that stage unknown; an eligible live rule only justifies conditional
  // guidance to use the tool if it is actually in this turn's tool list.
  const conditionalOpenClaw = toolState?.hostKind === 'openclaw'
    && toolState.capabilityStage === 'unknown' && rules.length > 0;
  const guidance = toolState?.enabled === true && toolState.capabilityStage === 'listed'
    ? (en
      ? 'Check the requested deliverable and current authority. For a consequential choice or required evidence, call pd_register_decision before acting to record the choice and basis, and inspect any gaps in the receipt. Routine tasks need no registration. Registration grants no permission.'
      : '先核对本次交付和授权。遇到影响下一步的取舍或确有登记要求时，行动前调用 pd_register_decision 提交选择和依据，并按回执核对缺口；例行任务无需登记。登记不授予权限。')
    : toolState?.enabled === true && (toolState.capabilityStage === 'discoverable' || conditionalOpenClaw)
      ? (en
        ? 'Check the requested deliverable and current authority. For a consequential choice or required evidence, if the PD decision registration tool is available in your current tool list, record the choice and basis before acting and inspect any gaps in the receipt.'
          + (conditionalOpenClaw ? ' Routine tasks need no registration. If the tool is not listed, continue permitted work and report any real blocker.' : '')
          + ' Registration grants no permission.'
        : '先核对本次交付和授权。遇到影响下一步的取舍或确有登记要求时，若当前工具列表有决策登记工具，行动前提交选择和依据并按回执核对缺口。'
          + (conditionalOpenClaw ? '例行任务无需登记。若当前工具未列出，继续已获准的工作并如实说明实际阻塞。' : '')
          + '登记不授予权限。')
      : (en
        ? 'Check the requested deliverable and current authority. Clarify the trade-off and basis before consequential actions, continue permitted work, and report any real blocker. Registration grants no permission.'
        : '先核对本次交付和授权。遇到影响下一步的取舍时先理清依据，继续已获准的工作，并如实说明实际阻塞。登记不授予权限。');
  const lines = hint === null ? [...head.slice(0, -1), guidance]
    : [...head, hint, ...(en ? SITUATION_EN_FORMAT : SITUATION_ZH_FORMAT)];
  if (rules.length > 0) lines.push('', en ? 'Rules active in this workspace:' : '本工作区当前生效的规则：', ...bullets(rules));
  return lines.join('\n');
}

/**
 * P-13 turn-end pushback text. Only the Owner-authored custom-check questions
 * are inserted; PD does not infer completion claims or add rule-specific prose.
 */
export function renderTurnEndPushbackMessage(args: { readonly policy: RulePolicyV2; readonly locale: PdLocale }): string {
  const questions = args.policy.obligation.customChecks.map((check) => plain(check.question)).filter((question) => question.length > 0);
  const lines = args.locale === 'en'
    ? [
      "[PD audit · from Principles Disciple, not the Owner] You wrote deliverable files this turn, but you have not checked them item by item against the Owner's acceptance criteria. Check each item now before giving a conclusion:",
      ...bullets(questions),
      "If this session does not contain explicit acceptance criteria, say so and use the Owner's original request as the baseline. This message does not represent any approval or new requirement from the Owner.",
    ]
    : [
      '【PD 审计 · 来自 Principles Disciple，不是 Owner 本人】你本轮写入了交付性文件，但还没有对照 Owner 的验收口径逐项核对。请现在逐项核对后再给出结论：',
      ...bullets(questions),
      '如果本会话里没有明确的验收口径，请写明这一点，并以 Owner 的原始要求为准。这条消息不代表 Owner 的任何批准或新要求。',
    ];
  return lines.join('\n');
}

/**
 * The real renderer for `toRuleHostResult` and the RuleHost gate. The gate must
 * pass this explicitly; `MINIMAL_POLICY_MESSAGE_RENDERER` stays the default of
 * `toRuleHostResult` for tests only.
 */
export function createPolicyMessageRenderer(): PolicyMessageRenderer {
  return {
    block: (evaluation, policy, ctx) => renderBlockMessage({ evaluation, policy, ctx, locale: ctx.locale }),
    remind: (evaluation, policy, ctx) => renderReminderMessage({ evaluation, policy, ctx, locale: ctx.locale }),
    scopeDrift: (evaluation, policy, ctx) => renderScopeDriftMessage({ evaluation, policy, ctx, locale: ctx.locale }),
  };
}
