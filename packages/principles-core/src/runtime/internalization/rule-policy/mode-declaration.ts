/**
 * Mode declaration (ModeDeclarationV2) and Waiver (WaiverV1) structural
 * validation (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4 §3).
 *
 * Pure module, no I/O. Inputs are untrusted `unknown`; every rejection carries
 * the path of the offending field and a reason. Per-act output validation is
 * delegated to the act registry, so the field rules live in one place.
 */
import {
  COGNITIVE_ACTS,
  type CognitiveActId,
  type ValidationError,
} from './cognitive-acts.js';
import { isWithinPrefix, toPolicyPathKey } from './rule-policy-paths.js';
import { LEDGER_PRINCIPLE_ID_RE, normalizePrincipleId } from '../../principle-id-normalize.js';

export { LEDGER_PRINCIPLE_ID_RE, normalizePrincipleId };

export type SituationClass = 'routine' | 'substantial' | 'high_stakes' | 'blocked' | 'closing';

export interface PrincipleReference {
  /** Referenced principle id (directly from prompt `<directive id="...">` or workspace principle id). */
  principleId: string;
  /** `true` when this principle was consciously yielded due to tension/conflict; omitted or `false` otherwise. */
  overridden?: boolean;
}

export interface DecisionBasisV1 {
  /** PD principles grounding this decision; explicitly `[]` when none apply. */
  principles: PrincipleReference[];
  /** Brief decision rationale (trimmed length 10..500 characters). */
  rationale: string;
  /** Required when any entry in `principles` has `overridden: true` (trimmed length 1..400 characters). */
  conflictResolution?: string;
  /** Allowed to be `true` only when `acts` contains neither `scope` nor `escalate`. */
  readOnly?: boolean;
}

export interface ModeDeclarationV2 {
  version: 2;
  situation: { class: SituationClass; reason: string };
  mode: string;
  acts: Partial<Record<CognitiveActId, unknown>>;
  decisionBasis: DecisionBasisV1;
}

export interface WaiverV1 {
  ruleId: string;
  reason: string;
}

export interface ModeDeclarationContext {
  projectRoot: string;
  platform: string;
  /** Follow-up question ids the active rules attach to each act. */
  requiredCustomCheckIds: Readonly<Record<CognitiveActId, readonly string[]>> | undefined;
}

export type ModeDeclarationOutcome =
  | { ok: true; declaration: ModeDeclarationV2 }
  | { ok: false; errors: readonly ValidationError[] };

export type WaiverOutcome =
  | { ok: true; waiver: WaiverV1 }
  | { ok: false; errors: readonly ValidationError[] };

export const MODE_DECLARATION_MAX_BYTES = 32 * 1024;
export const WAIVER_REASON_MIN = 20;
export const WAIVER_REASON_MAX = 1000;

const SITUATION_CLASSES: readonly SituationClass[] = ['routine', 'substantial', 'high_stakes', 'blocked', 'closing'];
const SITUATION_REASON_MAX = 500;
const MODE_MAX = 40;
const RULE_ID_MAX = 200;
const RULE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const DECISION_BASIS_PRINCIPLES_MAX = 8;
const PRINCIPLE_ID_MIN = 1;
const PRINCIPLE_ID_MAX = 120;
const RATIONALE_MIN = 10;
const RATIONALE_MAX = 500;
const CONFLICT_RESOLUTION_MIN = 1;
const CONFLICT_RESOLUTION_MAX = 400;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['version', 'situation', 'mode', 'acts', 'decisionBasis']);
const DECISION_BASIS_KEYS: ReadonlySet<string> = new Set(['principles', 'rationale', 'conflictResolution', 'readOnly']);
const PRINCIPLE_REF_KEYS: ReadonlySet<string> = new Set(['principleId', 'overridden']);
function isActId(key: string): key is CognitiveActId {
  return Object.hasOwn(COGNITIVE_ACTS, key);
}

const ACT_IDS = Object.keys(COGNITIVE_ACTS).filter(isActId);

function isSituationClass(value: unknown): value is SituationClass {
  return typeof value === 'string' && SITUATION_CLASSES.some((known) => known === value);
}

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

/** Reports forbidden and unexpected keys of a record; `allowed` null means any non-forbidden key. */
function checkKeys(record: Record<string, unknown>, where: { allowed: ReadonlySet<string> | null; prefix: string }, errors: ValidationError[]): void {
  const { allowed, prefix } = where;
  for (const key of Object.keys(record)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (FORBIDDEN_KEYS.has(key)) errors.push({ path, message: 'forbidden key' });
    else if (allowed !== null && !allowed.has(key)) errors.push({ path, message: 'unknown field' });
  }
}

/** Trimmed-length string check; returns the original string when valid. */
function checkString(value: unknown, rule: { path: string; min: number; max: number }, errors: ValidationError[]): string | null {
  const { path, min, max } = rule;
  if (typeof value !== 'string') {
    errors.push({ path, message: `expected a string, got ${describeType(value)}` });
    return null;
  }
  const { length } = value.trim();
  if (length < min) {
    errors.push({ path, message: min <= 1 ? 'must not be empty' : `must be at least ${min} characters, got ${length}` });
    return null;
  }
  if (length > max) {
    errors.push({ path, message: `must be at most ${max} characters, got ${length}` });
    return null;
  }
  return value;
}

/** Serialized size in bytes, or a reason string when the value cannot be serialized. */
function measureSerialized(value: unknown): { ok: true; bytes: number } | { ok: false; reason: string } {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, reason: `cannot be serialized to JSON: ${detail}` };
  }
  if (json === undefined) return { ok: false, reason: 'cannot be serialized to JSON' };
  return { ok: true, bytes: Buffer.byteLength(json, 'utf8') };
}

function validateDecisionBasis(
  raw: unknown,
  rawActs: unknown,
  errors: ValidationError[],
): DecisionBasisV1 | null {
  if (!isPlainRecord(raw)) {
    errors.push({ path: 'decisionBasis', message: `expected an object, got ${describeType(raw)}` });
    return null;
  }
  checkKeys(raw, { allowed: DECISION_BASIS_KEYS, prefix: 'decisionBasis' }, errors);

  let principles: PrincipleReference[] | null = null;
  let hasOverridden = false;
  if (!Object.hasOwn(raw, 'principles')) {
    errors.push({ path: 'decisionBasis.principles', message: 'required field is missing' });
  } else if (!Array.isArray(raw.principles)) {
    errors.push({ path: 'decisionBasis.principles', message: `expected an array, got ${describeType(raw.principles)}` });
  } else {
    const entries: unknown[] = raw.principles;
    if (entries.length > DECISION_BASIS_PRINCIPLES_MAX) {
      errors.push({
        path: 'decisionBasis.principles',
        message: `must contain at most ${DECISION_BASIS_PRINCIPLES_MAX} entries, got ${entries.length}`,
      });
    }
    const seenIds = new Set<string>();
    const validEntries: PrincipleReference[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const entryPath = `decisionBasis.principles[${index}]`;
      if (!isPlainRecord(entry)) {
        errors.push({ path: entryPath, message: `expected an object, got ${describeType(entry)}` });
        continue;
      }
      checkKeys(entry, { allowed: PRINCIPLE_REF_KEYS, prefix: entryPath }, errors);
      let principleId: string | null = null;
      if (!Object.hasOwn(entry, 'principleId')) {
        errors.push({ path: `${entryPath}.principleId`, message: 'required field is missing' });
      } else {
        const checkedId = checkString(
          entry.principleId,
          { path: `${entryPath}.principleId`, min: PRINCIPLE_ID_MIN, max: PRINCIPLE_ID_MAX },
          errors,
        );
        if (checkedId !== null) {
          const normalized = normalizePrincipleId(checkedId);
          if (seenIds.has(normalized)) {
            errors.push({ path: `${entryPath}.principleId`, message: `duplicate principleId "${normalized}"` });
          } else {
            seenIds.add(normalized);
            principleId = normalized;
          }
        }
      }
      let overridden: boolean | undefined;
      if (Object.hasOwn(entry, 'overridden')) {
        if (typeof entry.overridden !== 'boolean') {
          errors.push({
            path: `${entryPath}.overridden`,
            message: `expected a boolean, got ${describeType(entry.overridden)}`,
          });
        } else {
          ({ overridden } = entry);
          if (overridden) hasOverridden = true;
        }
      }
      if (principleId !== null) {
        validEntries.push(overridden === undefined ? { principleId } : { principleId, overridden });
      }
    }
    principles = validEntries;
  }

  let rationale: string | null = null;
  if (!Object.hasOwn(raw, 'rationale')) {
    errors.push({ path: 'decisionBasis.rationale', message: 'required field is missing' });
  } else {
    rationale = checkString(
      raw.rationale,
      { path: 'decisionBasis.rationale', min: RATIONALE_MIN, max: RATIONALE_MAX },
      errors,
    );
  }

  let conflictResolution: string | undefined;
  if (Object.hasOwn(raw, 'conflictResolution')) {
    const checked = checkString(
      raw.conflictResolution,
      { path: 'decisionBasis.conflictResolution', min: CONFLICT_RESOLUTION_MIN, max: CONFLICT_RESOLUTION_MAX },
      errors,
    );
    if (checked !== null) conflictResolution = checked;
  } else if (hasOverridden) {
    errors.push({
      path: 'decisionBasis.conflictResolution',
      message: 'required when any principle has overridden: true',
    });
  }

  let readOnly: boolean | undefined;
  if (Object.hasOwn(raw, 'readOnly')) {
    if (typeof raw.readOnly !== 'boolean') {
      errors.push({
        path: 'decisionBasis.readOnly',
        message: `expected a boolean, got ${describeType(raw.readOnly)}`,
      });
    } else {
      ({ readOnly } = raw);
      if (
        readOnly
        && isPlainRecord(rawActs)
        && (Object.hasOwn(rawActs, 'scope') || Object.hasOwn(rawActs, 'escalate'))
      ) {
        errors.push({
          path: 'decisionBasis.readOnly',
          message: 'cannot be true when acts contains scope or escalate',
        });
      }
    }
  }

  if (principles === null || rationale === null) return null;
  const basis: DecisionBasisV1 = { principles, rationale };
  if (conflictResolution !== undefined) basis.conflictResolution = conflictResolution;
  if (readOnly !== undefined) basis.readOnly = readOnly;
  return basis;
}

export function validateModeDeclarationV2(value: unknown, ctx: ModeDeclarationContext): ModeDeclarationOutcome {
  if (!isPlainRecord(value)) {
    return { ok: false, errors: [{ path: '$', message: `expected an object, got ${describeType(value)}` }] };
  }
  const size = measureSerialized(value);
  if (!size.ok) return { ok: false, errors: [{ path: '$', message: size.reason }] };
  if (size.bytes > MODE_DECLARATION_MAX_BYTES) {
    return {
      ok: false,
      errors: [{ path: '$', message: `serialized size must be at most ${MODE_DECLARATION_MAX_BYTES} bytes, got ${size.bytes}` }],
    };
  }

  const errors: ValidationError[] = [];
  checkKeys(value, { allowed: TOP_LEVEL_KEYS, prefix: '' }, errors);
  for (const key of TOP_LEVEL_KEYS) {
    if (!Object.hasOwn(value, key)) errors.push({ path: key, message: 'required field is missing' });
  }

  if (Object.hasOwn(value, 'version') && value.version !== 2) {
    errors.push({ path: 'version', message: 'must be 2' });
  }

  let situation: ModeDeclarationV2['situation'] | null = null;
  if (Object.hasOwn(value, 'situation')) {
    const { situation: raw } = value;
    if (!isPlainRecord(raw)) {
      errors.push({ path: 'situation', message: `expected an object, got ${describeType(raw)}` });
    } else {
      checkKeys(raw, { allowed: new Set(['class', 'reason']), prefix: 'situation' }, errors);
      let cls: SituationClass | null = null;
      if (!Object.hasOwn(raw, 'class')) {
        errors.push({ path: 'situation.class', message: 'required field is missing' });
      } else if (isSituationClass(raw.class)) {
        cls = raw.class;
      } else {
        errors.push({ path: 'situation.class', message: `must be one of: ${SITUATION_CLASSES.join(', ')}` });
      }
      let reason: string | null = null;
      if (!Object.hasOwn(raw, 'reason')) {
        errors.push({ path: 'situation.reason', message: 'required field is missing' });
      } else {
        reason = checkString(raw.reason, { path: 'situation.reason', min: 1, max: SITUATION_REASON_MAX }, errors);
      }
      if (cls !== null && reason !== null) situation = { class: cls, reason };
    }
  }

  let mode: string | null = null;
  if (Object.hasOwn(value, 'mode')) mode = checkString(value.mode, { path: 'mode', min: 1, max: MODE_MAX }, errors);

  const acts: Partial<Record<CognitiveActId, unknown>> = {};
  const rawActs: unknown = Object.hasOwn(value, 'acts') ? value.acts : undefined;
  if (Object.hasOwn(value, 'acts')) {
    if (!isPlainRecord(rawActs)) {
      errors.push({ path: 'acts', message: `expected an object, got ${describeType(rawActs)}` });
    } else {
      const keys = Object.keys(rawActs);
      if (keys.length === 0) errors.push({ path: 'acts', message: 'must contain at least one act' });
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) {
          errors.push({ path: `acts.${key}`, message: 'forbidden key' });
        } else if (!isActId(key)) {
          errors.push({ path: `acts.${key}`, message: `unknown act id; expected one of: ${ACT_IDS.join(', ')}` });
        } else {
          const outcome = COGNITIVE_ACTS[key].validateOutput(rawActs[key], {
            projectRoot: ctx.projectRoot,
            platform: ctx.platform,
            requiredCustomCheckIds: ctx.requiredCustomCheckIds?.[key] ?? [],
          });
          if (outcome.ok) {
            acts[key] = rawActs[key];
          } else {
            for (const error of outcome.errors) {
              const path = error.path === '$' ? `acts.${key}` : `acts.${key}.${error.path}`;
              errors.push({ path, message: error.message });
            }
          }
        }
      }
    }
  }

  let decisionBasis: DecisionBasisV1 | null = null;
  if (Object.hasOwn(value, 'decisionBasis')) {
    decisionBasis = validateDecisionBasis(value.decisionBasis, rawActs, errors);
  }

  if (errors.length > 0 || situation === null || mode === null || decisionBasis === null) {
    return { ok: false, errors };
  }
  return { ok: true, declaration: { version: 2, situation, mode, acts, decisionBasis } };
}

export const MODE_DECLARATION_DIR_KEY = '.principles/modes';
export const MODE_DECLARATION_EXEMPT_PREFIX = `${MODE_DECLARATION_DIR_KEY}/`;
export const MODE_DECLARATION_EXEMPT_PREFIXES = [MODE_DECLARATION_EXEMPT_PREFIX] as const;

function isModeFileWithExtension(extension: string): (absFilePath: string, projectRoot: string, platform: string) => boolean {
  return (absFilePath, projectRoot, platform) => {
    const key = toPolicyPathKey(absFilePath, projectRoot, platform);
    if (key === null || key === MODE_DECLARATION_DIR_KEY || !isWithinPrefix(key, MODE_DECLARATION_DIR_KEY)) return false;
    return key.endsWith(extension);
  };
}

/**
 * String-level check that `absFilePath` names a declaration file: a `.json`
 * file strictly below `<projectRoot>/.principles/modes/`. Symlink and realpath
 * resolution is the caller's job and must happen before this call.
 */
export function isDeclarationFilePath(absFilePath: string, projectRoot: string, platform: string): boolean {
  return isModeFileWithExtension('.json')(absFilePath, projectRoot, platform);
}

/**
 * String-level check that `absFilePath` names a waiver reason file: a `.txt`
 * file strictly below `<projectRoot>/.principles/modes/`, the same directory
 * (and the same realpath containment) that keeps declaration files agent-writable
 * without being a rule target. A reason travels in a file because free text in a
 * command line is read differently by every shell (RulePolicy audit R1).
 * Symlink and realpath resolution is the caller's job and must happen before this call.
 */
export function isWaiverReasonFilePath(absFilePath: string, projectRoot: string, platform: string): boolean {
  return isModeFileWithExtension('.txt')(absFilePath, projectRoot, platform);
}

export function validateWaiverV1(value: unknown): WaiverOutcome {
  if (!isPlainRecord(value)) {
    return { ok: false, errors: [{ path: '$', message: `expected an object, got ${describeType(value)}` }] };
  }
  const errors: ValidationError[] = [];
  checkKeys(value, { allowed: new Set(['ruleId', 'reason']), prefix: '' }, errors);

  const { ruleId: rawRuleId } = value;
  let ruleId: string | null = null;
  if (!Object.hasOwn(value, 'ruleId')) {
    errors.push({ path: 'ruleId', message: 'required field is missing' });
  } else if (typeof rawRuleId !== 'string') {
    errors.push({ path: 'ruleId', message: `expected a string, got ${describeType(rawRuleId)}` });
  } else if (rawRuleId.length < 1 || rawRuleId.length > RULE_ID_MAX) {
    errors.push({ path: 'ruleId', message: `must be 1 to ${RULE_ID_MAX} characters, got ${rawRuleId.length}` });
  } else if (!RULE_ID_PATTERN.test(rawRuleId)) {
    errors.push({ path: 'ruleId', message: 'may contain only letters, digits and _ . : -' });
  } else {
    ruleId = rawRuleId;
  }

  let reason: string | null = null;
  if (!Object.hasOwn(value, 'reason')) {
    errors.push({ path: 'reason', message: 'required field is missing' });
  } else {
    reason = checkString(value.reason, { path: 'reason', min: WAIVER_REASON_MIN, max: WAIVER_REASON_MAX }, errors);
  }

  if (errors.length > 0 || ruleId === null || reason === null) return { ok: false, errors };
  return { ok: true, waiver: { ruleId, reason: reason.trim() } };
}

/** `acts.scope.inScope` as stored by the registration, or null when absent or malformed. */
export function extractScopeInScope(declaration: ModeDeclarationV2): readonly string[] | null {
  const { scope } = declaration.acts;
  if (!isPlainRecord(scope) || !Object.hasOwn(scope, 'inScope')) return null;
  const { inScope } = scope;
  if (!Array.isArray(inScope)) return null;
  // Array.isArray narrows to any[]; re-type as unknown[] so each element is checked.
  const entries: unknown[] = inScope;
  const paths: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') return null;
    paths.push(entry);
  }
  return paths;
}

/** Act ids present in the declaration, in registry order. */
export function summarizeActIds(declaration: ModeDeclarationV2): readonly CognitiveActId[] {
  return ACT_IDS.filter((id) => Object.hasOwn(declaration.acts, id));
}
