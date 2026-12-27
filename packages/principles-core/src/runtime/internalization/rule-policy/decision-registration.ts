import { COGNITIVE_ACTS, type CognitiveActId } from './cognitive-acts.js';
import { MODE_DECLARATION_MAX_BYTES, validateModeDeclarationV2, type ModeDeclarationContext, type ModeDeclarationOutcome } from './mode-declaration.js';

type Fields = typeof COGNITIVE_ACTS.clarify.validateOutput.fields;
type Schema = { [key: string]: Schema | string | number | boolean | readonly string[] | readonly Schema[] };
const string = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength });
const object = <T extends Record<string, Schema>>(properties: T, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const array = (items: Schema, maxItems: number, minItems = 0) => ({ type: 'array', items, minItems, maxItems });

function projectFields(fields: Fields): { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false } {
  const entries = Object.entries(fields);
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const [key, field] of entries) {
    const { spec } = field;
    if (spec.kind === 'str') properties[key] = string(spec.max, spec.min);
    else if (spec.kind === 'relpath') properties[key] = string(spec.max);
    else if (spec.kind === 'bool') properties[key] = { type: 'boolean' };
    else if (spec.kind === 'enum') properties[key] = { type: 'string', enum: spec.values };
    else if (spec.kind === 'arr') {
      const { item } = spec;
      const itemSchema: Schema =
        item.kind === 'str' ? string(item.max, item.min)
          : item.kind === 'relpath' ? string(item.max)
            : item.kind === 'bool' ? { type: 'boolean' }
              : item.kind === 'enum' ? { type: 'string', enum: item.values }
                : item.kind === 'obj' ? projectFields(item.fields)
                  : array({ type: 'string' }, item.max, item.min);
      properties[key] = array(itemSchema, spec.max, spec.min);
    } else properties[key] = projectFields(spec.fields);
    if (!field.optional) required.push(key);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

const direct: readonly CognitiveActId[] = ['investigate', 'anticipate', 'diagnose', 'scope', 'verify', 'escalate'];
const clarify = projectFields(COGNITIVE_ACTS.clarify.validateOutput.fields);
const compare = projectFields(COGNITIVE_ACTS.weigh.validateOutput.fields);
const properties = {
  situation: { type: 'string', enum: ['routine', 'substantial', 'high_stakes', 'blocked', 'closing'] },
  decision: string(500, 10),
  ...clarify.properties,
  ...Object.fromEntries(direct.map(id => [id, projectFields(COGNITIVE_ACTS[id].validateOutput.fields)])),
  compare: { ...compare, required: compare.required.filter(key => key !== 'rationale') },
  readOnly: { type: 'boolean' },
  principles: array(object({ principleId: string(120), overridden: { type: 'boolean' } }, ['principleId']), 8),
  conflictResolution: string(400),
  answers: array(object({ act: { type: 'string', enum: Object.keys(COGNITIVE_ACTS) }, id: string(256), answer: string(1000) }), 64, 1),
};

export const decisionRegistrationSchema = {
  ...object(properties, ['situation', 'decision']),
  anyOf: [{ required: ['goal', 'doneWhen'] }, ...[...direct, 'compare'].map(key => ({ required: [key] }))],
  dependencies: { goal: ['doneWhen'], doneWhen: ['goal'], constraints: ['goal'], openQuestions: ['goal'] },
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function invalid(path: string): ModeDeclarationOutcome {
  return { ok: false, errors: [{ path, message: 'Invalid decision registration field' }] };
}
function bounded(value: unknown): boolean {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') <= MODE_DECLARATION_MAX_BYTES; }
  catch { return false; }
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasDangerousKey(value: unknown, seen: Set<object> = new Set()): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value') && hasDangerousKey(descriptor.value, seen)) return true;
  }
  return false;
}

/** Normalize decoded wire data only. The host supplies the project and live checks separately. */
export function normalizeDecisionRegistration(input: unknown, ctx: ModeDeclarationContext): ModeDeclarationOutcome {
  if (!record(input) || !bounded(input) || hasDangerousKey(input)) return invalid('$');
  for (const key of Object.keys(input)) if (!Object.hasOwn(properties, key) || input[key] === undefined) return invalid('$');
  const acts: Record<string, Record<string, unknown>> = {};
  const { goal, doneWhen, constraints = [], openQuestions = [], decision } = input;
  if (typeof decision !== 'string' || decision.trim().length === 0) return invalid('decision');
  if (Object.hasOwn(input, 'principles')) {
    const { principles } = input;
    if (!Array.isArray(principles)) return invalid('principles');
    const seenPrinciples = new Set<string>();
    for (const item of principles) {
      if (!record(item) || typeof item.principleId !== 'string') continue;
      const normalizedId = item.principleId.trim();
      if (normalizedId.length === 0) continue;
      if (seenPrinciples.has(normalizedId)) return invalid('principles');
      seenPrinciples.add(normalizedId);
    }
  }
  if (['goal', 'doneWhen', 'constraints', 'openQuestions'].some(key => Object.hasOwn(input, key))) {
    acts.clarify = { goal, doneWhen, constraints, openQuestions };
  }
  for (const key of [...direct, 'compare']) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (!record(value) || Object.hasOwn(value, 'customAnswers')) return invalid(key);
    if (key === 'compare') {
      acts.weigh = { rationale: decision, ...value };
    } else acts[key] = { ...value };
  }
  if (Object.hasOwn(input, 'answers')) {
    const { answers } = input;
    if (!Array.isArray(answers) || !answers.length || answers.length > 64) return invalid('answers');
    const grouped = new Map<string, Map<string, string>>();
    for (const item of answers) {
      if (!record(item) || Object.keys(item).length !== 3) return invalid('answers');
      const { act, id, answer } = item;
      if (typeof act !== 'string' || !Object.hasOwn(acts, act) || typeof id !== 'string' || !id.trim()
        || id.length > 256 || typeof answer !== 'string' || !answer.trim() || answer.length > 1000) return invalid('answers');
      const group = grouped.get(act) ?? new Map<string, string>();
      if (group.has(id)) return invalid('answers');
      group.set(id, answer);
      grouped.set(act, group);
    }
    for (const [key, group] of grouped) {
      const target = acts[key];
      if (!target) return invalid('answers');
      target.customAnswers = Object.fromEntries(group);
    }
  }
  const mode = acts.escalate ? 'consult' : acts.weigh ? 'decide' : acts.scope ? 'plan'
    : acts.diagnose ? 'diagnose' : acts.verify ? 'accept' : Object.keys(acts)[0];
  const candidate = {
    version: 2, mode, situation: { class: input.situation, reason: decision }, acts,
    decisionBasis: {
      principles: [], rationale: decision,
      ...Object.fromEntries(['principles', 'readOnly', 'conflictResolution']
        .filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])),
    },
  };
  if (!bounded(candidate)) return invalid('$');
  return validateModeDeclarationV2(candidate, ctx);
}
