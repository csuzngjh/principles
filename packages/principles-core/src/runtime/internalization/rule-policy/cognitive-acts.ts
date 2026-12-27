/**
 * Act_Registry: the single source of cognitive-act wording, output skeletons,
 * trust levels, state presets and structural output validation
 * (Requirement 2; design.md §2 and prompt P-2).
 *
 * Pure module, no I/O. Untrusted act outputs are handled as `unknown` and
 * validated field by field; every rejection carries the path of the offending
 * field. Wording below is verbatim from design.md P-2: other sources must
 * import it from here instead of repeating it.
 */
import { toPolicyPathKey } from './rule-policy-paths.js';

export type CognitiveActId =
  | 'clarify'
  | 'investigate'
  | 'weigh'
  | 'anticipate'
  | 'diagnose'
  | 'scope'
  | 'verify'
  | 'escalate';

export type PdLocale = 'zh-CN' | 'en';

export interface CognitiveActText {
  name: string;
  title: string;
  oneLine: string;
  doList: readonly string[];
  dontList: readonly string[];
  /** Fixed note appended after the act text (only `escalate` has one). */
  fixedNote?: string;
}

export interface ValidationError {
  /** Field path such as `hypotheses[1].cause`; `$` is the whole value. */
  path: string;
  message: string;
}

export type ValidationOutcome =
  | { ok: true }
  | { ok: false; errors: readonly ValidationError[] };

export interface ActValidationContext {
  projectRoot: string;
  platform: string;
  /** Follow-up question ids the active rules attach to this act. */
  requiredCustomCheckIds: readonly string[];
}

export interface CognitiveActDefinition {
  id: CognitiveActId;
  trust: 'self' | 'owner';
  text: Readonly<Record<PdLocale, CognitiveActText>>;
  /** Output skeleton per locale (P-2 gives a different English `scope` placeholder). */
  outputSkeleton: Readonly<Record<PdLocale, Readonly<Record<string, unknown>>>>;
  validateOutput: ReturnType<typeof makeValidator>;
}

export type StatePresetId = 'plan' | 'decide' | 'diagnose' | 'accept' | 'consult';

export interface StatePresetDefinition {
  id: StatePresetId;
  acts: readonly CognitiveActId[];
  name: Readonly<Record<PdLocale, string>>;
}

export const COGNITIVE_ACT_REGISTRY_VERSION = 1;

// ---------------------------------------------------------------------------
// Structural validation
// ---------------------------------------------------------------------------

type Spec =
  | { kind: 'str'; min: number; max: number }
  | { kind: 'bool' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'arr'; min: number; max: number; item: Spec }
  | { kind: 'obj'; fields: Readonly<Record<string, { spec: Spec; optional?: boolean }>> }
  | { kind: 'relpath'; max: number };

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CUSTOM_ANSWER_MAX = 1000;

const str = (max: number, min = 1): Spec => ({ kind: 'str', min, max });
const arr = (item: Spec, min: number, max: number): Spec => ({ kind: 'arr', min, max, item });
const obj = (fields: Record<string, { spec: Spec; optional?: boolean }>): Spec => ({ kind: 'obj', fields });
const req = (spec: Spec): { spec: Spec } => ({ spec });
const opt = (spec: Spec): { spec: Spec; optional: true } => ({ spec, optional: true });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function childPath(parent: string, key: string): string {
  return parent === '' ? key : `${parent}.${key}`;
}

/** Why a project-relative path is unacceptable, or null when it is fine. */
function relativePathProblem(raw: string, ctx: ActValidationContext): string | null {
  if (raw.includes('\0')) return 'path contains a NUL character';
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    return 'path must be relative to the project root, not absolute';
  }
  const segments = raw.split(/[\\/]/);
  if (segments.includes('..')) return 'path must not contain ".." segments';
  const kept = segments.filter((segment) => segment !== '' && segment !== '.');
  if (kept.length === 0) return 'path must not be the project root itself';
  const root = ctx.projectRoot.replace(/[\\/]+$/, '');
  const key = toPolicyPathKey(`${root}/${kept.join('/')}`, ctx.projectRoot, ctx.platform);
  if (key === null) return 'path cannot be resolved inside the project root';
  if (key === '') return 'path must not be the project root itself';
  return null;
}

interface Walk {
  path: string;
  ctx: ActValidationContext;
  errors: ValidationError[];
}

function check(value: unknown, spec: Spec, walk: Walk): void {
  const { path, ctx, errors } = walk;
  const where = path === '' ? '$' : path;
  switch (spec.kind) {
    case 'str':
    case 'relpath': {
      if (typeof value !== 'string') {
        errors.push({ path: where, message: `expected a string, got ${describeType(value)}` });
        return;
      }
      const trimmed = value.trim();
      const min = spec.kind === 'str' ? spec.min : 1;
      if (trimmed.length < min) {
        errors.push({ path: where, message: min > 0 ? 'must not be empty' : 'invalid string' });
        return;
      }
      if (trimmed.length > spec.max) {
        errors.push({ path: where, message: `must be at most ${spec.max} characters, got ${trimmed.length}` });
        return;
      }
      if (spec.kind === 'relpath') {
        const problem = relativePathProblem(trimmed, ctx);
        if (problem !== null) errors.push({ path: where, message: problem });
      }
      return;
    }
    case 'bool':
      if (typeof value !== 'boolean') {
        errors.push({ path: where, message: `expected a boolean, got ${describeType(value)}` });
      }
      return;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        errors.push({ path: where, message: `must be one of: ${spec.values.join(', ')}` });
      }
      return;
    case 'arr': {
      if (!Array.isArray(value)) {
        errors.push({ path: where, message: `expected an array, got ${describeType(value)}` });
        return;
      }
      if (value.length < spec.min || value.length > spec.max) {
        errors.push({ path: where, message: `must have ${spec.min} to ${spec.max} items, got ${value.length}` });
        return;
      }
      value.forEach((element: unknown, index) => check(element, spec.item, { ...walk, path: `${path}[${index}]` }));
      return;
    }
    case 'obj': {
      if (!isPlainRecord(value)) {
        errors.push({ path: where, message: `expected an object, got ${describeType(value)}` });
        return;
      }
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) {
          errors.push({ path: childPath(path, key), message: 'forbidden key' });
        } else if (!Object.hasOwn(spec.fields, key)) {
          errors.push({ path: childPath(path, key), message: 'unknown field' });
        }
      }
      for (const [key, field] of Object.entries(spec.fields)) {
        if (!Object.hasOwn(value, key)) {
          if (field.optional !== true) errors.push({ path: childPath(path, key), message: 'required field is missing' });
          continue;
        }
        check(value[key], field.spec, { ...walk, path: childPath(path, key) });
      }
      return;
    }
  }
}

function checkCustomAnswers(value: Record<string, unknown>, ctx: ActValidationContext, errors: ValidationError[]): void {
  const required = new Set(ctx.requiredCustomCheckIds);
  const present = Object.hasOwn(value, 'customAnswers');
  if (!present) {
    for (const id of required) {
      errors.push({ path: `customAnswers.${id}`, message: 'a follow-up answer is required' });
    }
    return;
  }
  const { customAnswers: answers } = value;
  if (!isPlainRecord(answers)) {
    errors.push({ path: 'customAnswers', message: `expected an object, got ${describeType(answers)}` });
    return;
  }
  for (const key of Object.keys(answers)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push({ path: `customAnswers.${key}`, message: 'forbidden key' });
    } else if (!required.has(key)) {
      errors.push({ path: `customAnswers.${key}`, message: 'answer for a follow-up id that is not required' });
    }
  }
  for (const id of required) {
    if (!Object.hasOwn(answers, id)) {
      errors.push({ path: `customAnswers.${id}`, message: 'a follow-up answer is required' });
      continue;
    }
    check(answers[id], str(CUSTOM_ANSWER_MAX), { path: `customAnswers.${id}`, ctx, errors });
  }
}

/** Per-act extra rules that the field table cannot express. */
type Extra = (value: Record<string, unknown>, errors: ValidationError[]) => void;

function weighExtra(value: Record<string, unknown>, errors: ValidationError[]): void {
  const { options } = value;
  if (!Array.isArray(options)) return;
  const names: string[] = [];
  options.forEach((option: unknown, index) => {
    if (!isPlainRecord(option) || typeof option.name !== 'string') return;
    const name = option.name.trim();
    if (name.length === 0) return;
    if (names.includes(name)) {
      errors.push({ path: `options[${index}].name`, message: `duplicate option name "${name}"` });
    }
    names.push(name);
  });
  const choiceAlreadyRejected = errors.some((error) => error.path === 'choice');
  if (
    !choiceAlreadyRejected &&
    typeof value.choice === 'string' &&
    value.choice.trim().length > 0 &&
    !names.includes(value.choice.trim())
  ) {
    errors.push({ path: 'choice', message: 'must equal the name of one of the options' });
  }
}

function makeValidator(
  fields: Record<string, { spec: Spec; optional?: boolean }>,
  extra?: Extra,
) {
  const spec = obj(fields);
  const validate = (value: unknown, ctx: ActValidationContext): ValidationOutcome => {
    const errors: ValidationError[] = [];
    if (!isPlainRecord(value)) {
      errors.push({ path: '$', message: `expected an object, got ${describeType(value)}` });
      return { ok: false, errors };
    }
    // `customAnswers` has dynamic keys and is checked separately. fromEntries keeps
    // own `__proto__` keys as data properties, so the table walk still rejects them.
    const rest = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'customAnswers'));
    check(rest, spec, { path: '', ctx, errors });
    checkCustomAnswers(value, ctx, errors);
    if (extra !== undefined) extra(value, errors);
    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  };
  return Object.assign(validate, { fields });
}

// ---------------------------------------------------------------------------
// Act definitions (wording verbatim from design.md P-2)
// ---------------------------------------------------------------------------

const clarify: CognitiveActDefinition = {
  id: 'clarify',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '澄清',
      title: '澄清：确认你在解决正确的问题',
      oneLine: '用自己的话说清目标、完成标准、约束和不确定的地方。',
      doList: [
        '用自己的话复述目标，不要照抄用户原话。',
        '写出"怎样算完成"：完成时应该能观察到什么。',
        '列出约束：不能改动的部分、必须保持的行为、时间或兼容要求。',
        '列出不确定的地方。每一条写出你暂时采用的假设，以及假设错了会造成什么后果。后果严重的，先问用户，不要自己定。',
      ],
      dontList: ['把猜测写成已知事实。', '为了显得清楚而省略不确定的地方。'],
    },
    en: {
      name: 'Clarify',
      title: 'Clarify: make sure you are solving the right problem',
      oneLine: 'State the goal, the done criteria, the constraints, and what you are unsure about, in your own words.',
      doList: [
        'Restate the goal in your own words instead of copying the request.',
        'Write what "done" looks like: what should be observable when you finish.',
        'List the constraints: what must not change, behavior that must be kept, time or compatibility limits.',
        'List what you are unsure about. For each, write the assumption you are making and what goes wrong if it is false. If the consequence is serious, ask the user instead of deciding yourself.',
      ],
      dontList: ['Present guesses as facts.', 'Leave out uncertainty to look decisive.'],
    },
  },
  outputSkeleton: {
    'zh-CN': {
      goal: '...',
      doneWhen: '...',
      constraints: ['...'],
      openQuestions: [{ question: '...', assumption: '...', ifWrong: '...' }],
    },
    en: {
      goal: '...',
      doneWhen: '...',
      constraints: ['...'],
      openQuestions: [{ question: '...', assumption: '...', ifWrong: '...' }],
    },
  },
  validateOutput: makeValidator({
    goal: req(str(1000)),
    doneWhen: req(str(1000)),
    constraints: req(arr(str(500), 0, 20)),
    openQuestions: req(
      arr(obj({ question: req(str(500)), assumption: req(str(500)), ifWrong: req(str(500)) }), 0, 20),
    ),
  }),
};

const investigate: CognitiveActDefinition = {
  id: 'investigate',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '调查',
      title: '调查：先看清现状，再动手',
      oneLine: '查清与任务相关的真实实现、已有能力和影响面，每条发现注明证据。',
      doList: [
        '查看与任务相关的真实实现：代码、配置、数据、测试、调用方。以当前文件内容为准，不以记忆、文档或命名推断。',
        '找出已有的能力：要做的事是否已经部分存在？是缺失，还是没有接上？',
        '找出影响面：改动会波及哪些模块、调用方和测试。',
        '每条发现注明证据位置（文件和行号、命令及输出、记录），并标明是已核实还是推断。',
      ],
      dontList: ['只看一个文件就下结论。', '在调查阶段顺手修改代码。'],
    },
    en: {
      name: 'Investigate',
      title: 'Investigate: see how things actually are before you change them',
      oneLine: 'Find the real implementation, existing capabilities, and blast radius, with evidence for each finding.',
      doList: [
        'Read the real implementation relevant to the task: code, configuration, data, tests, callers. Trust the current files, not memory, documentation, or names.',
        'Look for what already exists: is the capability partly there? Is it missing, or just not connected?',
        'Find the blast radius: which modules, callers, and tests the change will affect.',
        'Give evidence for every finding (file and line, command and output, record), and mark whether it is verified or inferred.',
      ],
      dontList: ['Conclude from a single file.', 'Change code while investigating.'],
    },
  },
  outputSkeleton: {
    'zh-CN': { findings: [{ fact: '...', evidence: '...', verified: true }], existing: ['...'], affected: ['...'] },
    en: { findings: [{ fact: '...', evidence: '...', verified: true }], existing: ['...'], affected: ['...'] },
  },
  validateOutput: makeValidator({
    findings: req(
      arr(obj({ fact: req(str(1000)), evidence: req(str(500)), verified: req({ kind: 'bool' }) }), 1, 50),
    ),
    existing: req(arr(str(500), 0, 20)),
    affected: req(arr(str(300), 0, 50)),
  }),
};

const weigh: CognitiveActDefinition = {
  id: 'weigh',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '权衡',
      title: '权衡：比较做法，再做选择',
      oneLine: '至少比较两个可行做法，说明选择和放弃了什么。',
      doList: [
        '至少列出两个可行做法，其中一个是"最小改动"或"不做"。',
        '选出对这个任务真正重要的维度来比较，例如正确性、改动范围、可逆性、风险、长期维护成本。',
        '给出选择和理由，并写明为此放弃了什么。',
      ],
      dontList: ['列出明显不可行的方案凑数。', '先定答案再找理由。'],
    },
    en: {
      name: 'Weigh',
      title: 'Weigh: compare approaches before choosing one',
      oneLine: 'Compare at least two workable approaches and say what you chose and what you gave up.',
      doList: [
        'List at least two workable approaches, one of which is the smallest change or doing nothing.',
        'Compare them on the dimensions that matter for this task, such as correctness, size of change, reversibility, risk, and maintenance cost.',
        'State your choice, the reason, and what you give up by choosing it.',
      ],
      dontList: ['Pad the list with approaches that obviously would not work.', 'Pick the answer first and then look for reasons.'],
    },
  },
  outputSkeleton: {
    'zh-CN': {
      options: [{ name: '...', summary: '...', pros: ['...'], cons: ['...'] }],
      choice: '...',
      rationale: '...',
      givenUp: '...',
    },
    en: {
      options: [{ name: '...', summary: '...', pros: ['...'], cons: ['...'] }],
      choice: '...',
      rationale: '...',
      givenUp: '...',
    },
  },
  validateOutput: makeValidator(
    {
      options: req(
        arr(
          obj({
            name: req(str(80)),
            summary: req(str(1000)),
            pros: req(arr(str(300), 0, 10)),
            cons: req(arr(str(300), 0, 10)),
          }),
          2,
          6,
        ),
      ),
      choice: req(str(80)),
      rationale: req(str(2000)),
      givenUp: req(str(1000)),
    },
    weighExtra,
  ),
};

const anticipate: CognitiveActDefinition = {
  id: 'anticipate',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '预判',
      title: '预判：想清楚会坏什么、怎么退回来',
      oneLine: '写出可能的破坏、不可逆的部分，以及出问题时怎么发现、怎么回退。',
      doList: [
        '列出这一步可能造成的破坏：功能、数据、别人的工作、外部系统。',
        '指出哪些操作不可逆，或撤销代价很高。',
        '写出出问题时怎么发现、怎么回退。没有回退办法的，先考虑更安全的做法，或者先问用户。',
      ],
      dontList: ['只写"风险很低"而不给理由。'],
    },
    en: {
      name: 'Anticipate',
      title: 'Anticipate: know what could break and how you would undo it',
      oneLine: 'Write down what could break, what cannot be undone, and how you would notice and roll back.',
      doList: [
        "List what this step could break: functionality, data, other people's work, external systems.",
        'Point out which operations cannot be undone or are expensive to undo.',
        'Write how you would notice a problem and how you would roll back. If there is no way back, look for a safer approach first or ask the user.',
      ],
      dontList: ['Write "low risk" without saying why.'],
    },
  },
  outputSkeleton: {
    'zh-CN': { risks: [{ risk: '...', howDetected: '...' }], irreversible: ['...'], rollback: '...' },
    en: { risks: [{ risk: '...', howDetected: '...' }], irreversible: ['...'], rollback: '...' },
  },
  validateOutput: makeValidator({
    risks: req(arr(obj({ risk: req(str(500)), howDetected: req(str(500)) }), 1, 20)),
    irreversible: req(arr(str(300), 0, 20)),
    rollback: req(str(2000)),
  }),
};

const diagnose: CognitiveActDefinition = {
  id: 'diagnose',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '诊断',
      title: '诊断：停止重试，先找原因',
      oneLine: '描述失败现象，提出可能的原因，为每个原因设计一个能证伪它的检查。',
      doList: [
        '停止换个写法重复同样的尝试。',
        '准确描述失败现象：命令、错误信息、与预期的差别。',
        '说明能否稳定复现，以及怎么复现。',
        '提出一到三个可能的原因。每个原因写出一个能证明它不成立的检查，先做成本最低的检查。',
        '根据检查结果决定下一步。',
      ],
      dontList: ['没找到原因就改代码"试试看"。', '把症状当成原因。'],
    },
    en: {
      name: 'Diagnose',
      title: 'Diagnose: stop retrying and find the cause',
      oneLine: 'Describe the failure, propose likely causes, and design a check that could rule out each one.',
      doList: [
        'Stop repeating the same attempt with small variations.',
        'Describe the failure precisely: the command, the error, and how it differs from what you expected.',
        'Say whether you can reproduce it reliably, and how.',
        'Propose one to three likely causes. For each, write a check that would show it is wrong, and run the cheapest check first.',
        'Decide the next step from the results.',
      ],
      dontList: ['Change code "to see if it helps" before you know the cause.', 'Treat a symptom as the cause.'],
    },
  },
  outputSkeleton: {
    'zh-CN': {
      symptom: '...',
      reproduction: '...',
      hypotheses: [{ cause: '...', check: '...', result: '...' }],
      nextStep: '...',
    },
    en: {
      symptom: '...',
      reproduction: '...',
      hypotheses: [{ cause: '...', check: '...', result: '...' }],
      nextStep: '...',
    },
  },
  validateOutput: makeValidator({
    symptom: req(str(2000)),
    reproduction: req(str(1000)),
    hypotheses: req(
      arr(obj({ cause: req(str(500)), check: req(str(500)), result: opt(str(1000, 0)) }), 1, 5),
    ),
    nextStep: req(str(1000)),
  }),
};

const scope: CognitiveActDefinition = {
  id: 'scope',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '收敛',
      title: '收敛：划定这次做什么、不做什么',
      oneLine: '列出这次会改动的文件或目录，以及明确不做的事。',
      doList: [
        '列出这次会改动的文件或目录（相对项目根的路径）。',
        '列出明确不做的事。范围外发现的改进记为后续事项，这次不做。',
        '之后需要扩大范围时，先更新范围并重新登记，再动手。',
      ],
      dontList: ['把整个项目登记为范围。'],
    },
    en: {
      name: 'Scope',
      title: 'Scope: decide what this change will and will not touch',
      oneLine: 'List the files or directories you will change, and what you will deliberately not do.',
      doList: [
        'List the files or directories you will change, as paths relative to the project root.',
        'List what you will deliberately not do. Record improvements you notice outside the scope as follow-ups instead of doing them now.',
        'If you later need a wider scope, update the scope and declare again before you make the change.',
      ],
      dontList: ['Declare the whole project as the scope.'],
    },
  },
  outputSkeleton: {
    'zh-CN': { inScope: ['相对路径或目录'], outOfScope: ['...'] },
    en: { inScope: ['relative path or directory'], outOfScope: ['...'] },
  },
  validateOutput: makeValidator({
    inScope: req(arr({ kind: 'relpath', max: 500 }, 1, 50)),
    outOfScope: req(arr(str(300), 0, 20)),
  }),
};

const verify: CognitiveActDefinition = {
  id: 'verify',
  trust: 'self',
  text: {
    'zh-CN': {
      name: '验证',
      title: '验证：对照目标检查结果',
      oneLine: '对照完成标准逐项检查，写出实际做了哪些检查和结果，没查到的如实写出。',
      doList: [
        '对照"怎样算完成"逐项检查。',
        '写出你实际运行的检查：命令、测试、观察，以及结果。',
        '没有检查到的部分如实写出，并说明原因。',
      ],
      dontList: ['把"应该没问题"写成"已验证"。', '只跑与这次改动无关的检查。'],
    },
    en: {
      name: 'Verify',
      title: 'Verify: check the result against the goal',
      oneLine: 'Check each done criterion, record the checks you actually ran and their results, and state what you did not check.',
      doList: [
        'Check the result against each "done" criterion.',
        'Record the checks you actually ran (commands, tests, observations) and their results.',
        'State honestly what you did not check, and why.',
      ],
      dontList: ['Write "verified" when you mean "should be fine".', 'Run only checks unrelated to this change.'],
    },
  },
  outputSkeleton: {
    'zh-CN': { checks: [{ what: '...', how: '...', result: 'pass|fail|not_run' }], gaps: ['...'] },
    en: { checks: [{ what: '...', how: '...', result: 'pass|fail|not_run' }], gaps: ['...'] },
  },
  validateOutput: makeValidator({
    checks: req(
      arr(
        obj({
          what: req(str(300)),
          how: req(str(500)),
          result: req({ kind: 'enum', values: ['pass', 'fail', 'not_run'] }),
        }),
        1,
        30,
      ),
    ),
    gaps: req(arr(str(300), 0, 20)),
  }),
};

const escalate: CognitiveActDefinition = {
  id: 'escalate',
  trust: 'owner',
  text: {
    'zh-CN': {
      name: '请示',
      title: '请示：这一步需要 Owner 决定',
      oneLine: '停下来，把需要 Owner 决定的问题写清楚，等待 Owner 在 PD 中给出决定。',
      doList: [
        '停下来，不要继续执行这一步。',
        '把问题写清楚：背景、可选做法、你的建议、不做决定的后果。',
        '把问题告诉 Owner，等待 Owner 在 PD 中给出决定。',
      ],
      dontList: ['自行认定已经获批。', '把用户的"继续"当作对这一步的批准。'],
      fixedNote: '这一步只认 Owner 在 PD 中作出的决定，你的登记只记录问题本身。',
    },
    en: {
      name: 'Escalate',
      title: "Escalate: this step needs the Owner's decision",
      oneLine: "Stop, write down the question the Owner must decide, and wait for the Owner's decision in PD.",
      doList: [
        'Stop. Do not carry out this step yet.',
        'Write the question clearly: background, options, your recommendation, and what happens if nobody decides.',
        "Bring the question to the Owner and wait for the Owner's decision in PD.",
      ],
      dontList: ['Assume you have approval.', 'Treat a user\'s "go ahead" as approval for this step.'],
      fixedNote: "Only the Owner's decision recorded in PD counts for this step. Your declaration only records the question.",
    },
  },
  outputSkeleton: {
    'zh-CN': { question: '...', options: ['...'], recommendation: '...', ifUndecided: '...' },
    en: { question: '...', options: ['...'], recommendation: '...', ifUndecided: '...' },
  },
  validateOutput: makeValidator({
    question: req(str(2000)),
    options: req(arr(str(300), 1, 6)),
    recommendation: req(str(1000)),
    ifUndecided: req(str(1000)),
  }),
};

export const COGNITIVE_ACTS: Readonly<Record<CognitiveActId, CognitiveActDefinition>> = {
  clarify,
  investigate,
  weigh,
  anticipate,
  diagnose,
  scope,
  verify,
  escalate,
};

export const STATE_PRESETS: Readonly<Record<StatePresetId, StatePresetDefinition>> = {
  plan: { id: 'plan', acts: ['investigate', 'scope'], name: { 'zh-CN': '规划', en: 'Plan' } },
  decide: {
    id: 'decide',
    acts: ['clarify', 'investigate', 'weigh', 'anticipate'],
    name: { 'zh-CN': '重大决策', en: 'Major decision' },
  },
  diagnose: { id: 'diagnose', acts: ['diagnose'], name: { 'zh-CN': '诊断', en: 'Diagnose' } },
  accept: { id: 'accept', acts: ['verify'], name: { 'zh-CN': '验收', en: 'Acceptance' } },
  consult: { id: 'consult', acts: ['escalate'], name: { 'zh-CN': '请示', en: 'Consult the Owner' } },
};
