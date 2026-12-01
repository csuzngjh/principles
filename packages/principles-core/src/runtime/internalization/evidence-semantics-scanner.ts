/**
 * Evidence Semantics Compatibility Scanner (PRI-1326, 2026-12-01).
 *
 * The retired-contract scanner (legacy-rule-contract-scanner.ts) detects
 * RuleCode that references contract symbols this runtime removed. PRI-1326
 * showed a second incompatibility class that no machine gate covered: RuleCode
 * whose target/call-identity logic contradicts the PRI-1324 evidence
 * semantics frozen in rule-context-v2 — raw `normalizedPath` comparisons
 * without `structured_path` provenance, `paramsSummary` path/command fallback
 * treated as proven target evidence, historical call outcome evidence used
 * without a `callIdentityRelation` check, and hidden `input.context` reads in
 * rules that never declared the Context V2 contract.
 *
 * Consumers:
 *   - `RuleHostWriter.canActivate` — activation admission gate;
 *   - `ActivationCompatibilityReadModel` — Owner/operator audit classification.
 *
 * PRI-1326-R2: this scanner parses RuleCode with acorn and analyzes the AST.
 * It deliberately implements a bounded rule-code analysis rather than a full
 * JavaScript static-analysis platform: simple aliases, destructuring, optional
 * chaining, equality/path-matching comparators, conjunction guards, and the
 * canonical early-exit control-flow forms are understood. Constructs outside
 * that envelope lose alias/evidence precision and therefore fail closed when
 * they participate in one of the four defect classes. String literals,
 * template literal text and comments never count as executable evidence.
 */

/* eslint-disable @typescript-eslint/no-use-before-define -- small recursive AST helpers are grouped by purpose rather than hoisted ahead of the analyzer */

import {
  parse,
  type AnyNode,
  type Expression,
  type Pattern,
  type Program,
} from 'acorn';

export type EvidenceSemanticsDefectClass =
  | 'raw_normalized_path_comparison'
  | 'params_summary_path_fallback'
  | 'call_identity_unverified'
  | 'hidden_context_read';

/** A rule implementation to scan, with its lineage for owner-facing output. */
export interface EvidenceSemanticsRuleSource {
  activationId?: string;
  artifactId: string;
  ruleId?: string;
  principleId?: string;
  /** Raw RuleCode source as persisted in the artifact. */
  implementationCode: string;
  /**
   * The artifact's parsed `requiresContextVersion` value (untrusted — passed
   * through as `unknown`). Only the literal number `2` declares the Context V2
   * contract (same convention as RuleHostWriter); anything else — including
   * absence — is treated as a legacy/non-v2 rule for the hidden-context check.
   */
  requiresContextVersion?: unknown;
}

/** One evidence-semantics defect class found in one rule. */
export interface EvidenceSemanticsFinding {
  activationId?: string;
  artifactId: string;
  ruleId?: string;
  principleId?: string;
  defectClass: EvidenceSemanticsDefectClass;
  channel: 'code_tool_hook';
}

/**
 * One rule whose non-empty implementationCode neither script- nor
 * module-parses. The scanner claims NO evidence verdict for it — the rule is
 * unverified, never clean (rc-9 degraded visibility). The activation path
 * stays fail-closed independently: the same code cannot compile in the
 * sandbox either.
 */
export interface EvidenceSemanticsParseFailure {
  activationId?: string;
  artifactId: string;
  ruleId?: string;
  principleId?: string;
}

/** Scan verdict: evidence-semantics findings plus the unverifiable population. */
export interface EvidenceSemanticsScanResult {
  findings: EvidenceSemanticsFinding[];
  /**
   * Rules acorn could not parse at all. Empty/absent implementationCode is
   * NOT reported here (nothing executable exists to mistranslate — callers
   * already classify that shape as missing code); only non-empty source that
   * defeats both parse attempts lands in this list.
   */
  parseFailures: EvidenceSemanticsParseFailure[];
}

// ── symbolic expressions ────────────────────────────────────────────────────
//
// The analyzer does not evaluate JavaScript values. It carries a small
// symbolic representation that answers the only questions this gate owns:
//   * which object a normalizedPath/targetEvidence/callIdentityRelation field
//     belongs to after simple aliasing;
//   * whether a boolean expression is a positive evidence proof;
//   * which pending historical-outcome uses are embedded in a boolean value.

type RootKind = 'input' | 'parameter' | 'unknown' | 'other';

interface SymBase {
  key: string;
  events: number[];
  accesses: AccessSym[];
  rootKind: RootKind;
}

interface AccessSym extends SymBase {
  kind: 'access';
  /** Undefined only for synthetic object roots such as `input` or an unbound parameter. */
  object?: SymExpr;
  objectKey: string;
  property: string;
  path: string[];
  root: string;
}

interface LiteralSym extends SymBase {
  kind: 'literal';
  value: unknown;
}

interface BinarySym extends SymBase {
  kind: 'binary';
  operator: string;
  left: SymExpr;
  right: SymExpr;
}

interface LogicalSym extends SymBase {
  kind: 'logical';
  operator: '&&' | '||' | '??';
  left: SymExpr;
  right: SymExpr;
}

interface UnarySym extends SymBase {
  kind: 'unary';
  operator: string;
  argument: SymExpr;
}

interface StringifySym extends SymBase {
  kind: 'stringify';
  argument: SymExpr;
}

interface UnknownSym extends SymBase {
  kind: 'unknown';
}

interface ObjectPropertySym {
  name: string;
  value: SymExpr;
}

interface ObjectSym extends SymBase {
  kind: 'object';
  properties: ObjectPropertySym[];
}

type SymExpr = AccessSym | LiteralSym | BinarySym | LogicalSym | UnarySym | StringifySym | UnknownSym | ObjectSym;

function uniqueNumbers(values: readonly number[]): number[] {
  return [...new Set(values)];
}

function mergedMeta(children: readonly SymExpr[]): { events: number[]; accesses: AccessSym[] } {
  const events: number[] = [];
  const accesses = new Map<string, AccessSym>();
  for (const child of children) {
    events.push(...child.events);
    for (const access of child.accesses) {
      accesses.set(`${access.key}#${access.property}`, access);
    }
  }
  return { events: uniqueNumbers(events), accesses: [...accesses.values()] };
}

function literalKey(value: unknown): string {
  if (typeof value === 'string') return `literal:string:${JSON.stringify(value)}`;
  if (value === null) return 'literal:null';
  if (value === undefined) return 'literal:undefined';
  return `literal:${typeof value}:${String(value)}`;
}

function makeLiteral(value: unknown): LiteralSym {
  return {
    kind: 'literal',
    value,
    key: literalKey(value),
    events: [],
    accesses: [],
    rootKind: 'other',
  };
}

function serializeAccessKey(root: string, path: readonly string[]): string {
  let key = root;
  for (const segment of path) {
    key += segment.startsWith('[') ? segment : `.${segment}`;
  }
  return key;
}

function makeObjectReference(key: string, rootKind: RootKind): AccessSym {
  const reference: AccessSym = {
    kind: 'access',
    objectKey: key,
    property: '',
    path: [],
    root: key,
    key,
    events: [],
    accesses: [],
    rootKind,
  };
  reference.accesses = [reference];
  return reference;
}

function makeAccess(object: SymExpr, property: string): AccessSym {
  const objectPath = object.kind === 'access' ? object.path : [];
  const root = object.kind === 'access' ? object.root : object.key;
  const path = [...objectPath, property];
  const access: AccessSym = {
    kind: 'access',
    object,
    objectKey: object.key,
    property: property.startsWith('[') ? property.slice(1, -1) : property,
    path,
    root,
    key: serializeAccessKey(root, path),
    events: [],
    accesses: [],
    rootKind: object.rootKind,
  };
  const meta = mergedMeta([object]);
  access.events = meta.events;
  access.accesses = [...meta.accesses.filter((entry) => entry.key !== access.key), access];
  return access;
}

function makeUnknown(key: string, children: readonly SymExpr[] = [], rootKind: RootKind = 'other'): UnknownSym {
  const meta = mergedMeta(children);
  return { kind: 'unknown', key, events: meta.events, accesses: meta.accesses, rootKind };
}

function makeObject(key: string, properties: readonly ObjectPropertySym[], children: readonly SymExpr[]): ObjectSym {
  const meta = mergedMeta([...children, ...properties.map((property) => property.value)]);
  return {
    kind: 'object',
    properties: properties.map((property) => ({ ...property })),
    key,
    events: meta.events,
    accesses: meta.accesses,
    rootKind: 'other',
  };
}

function withAdditionalEvents(sym: SymExpr, events: readonly number[]): SymExpr {
  if (events.length === 0) return sym;
  return { ...sym, events: uniqueNumbers([...sym.events, ...events]) };
}

function makeBinary(operator: string, left: SymExpr, right: SymExpr): BinarySym {
  const meta = mergedMeta([left, right]);
  return {
    kind: 'binary',
    operator,
    left,
    right,
    key: `(${left.key}${operator}${right.key})`,
    events: meta.events,
    accesses: meta.accesses,
    rootKind: 'other',
  };
}

function makeLogical(operator: '&&' | '||' | '??', left: SymExpr, right: SymExpr): LogicalSym {
  const meta = mergedMeta([left, right]);
  return {
    kind: 'logical',
    operator,
    left,
    right,
    key: `(${left.key}${operator}${right.key})`,
    events: meta.events,
    accesses: meta.accesses,
    rootKind: 'other',
  };
}

function makeUnary(operator: string, argument: SymExpr): UnarySym {
  const meta = mergedMeta([argument]);
  return {
    kind: 'unary',
    operator,
    argument,
    key: `${operator}${argument.key}`,
    events: meta.events,
    accesses: meta.accesses,
    rootKind: 'other',
  };
}

function makeStringify(argument: SymExpr): StringifySym {
  const meta = mergedMeta([argument]);
  return {
    kind: 'stringify',
    argument,
    key: `String(${argument.key})`,
    events: meta.events,
    accesses: meta.accesses,
    rootKind: 'other',
  };
}

// ── small lexical environment ───────────────────────────────────────────────

class ScopeEnv {
  private readonly frames: Map<string, SymExpr>[];

  private constructor(frames?: Map<string, SymExpr>[]) {
    this.frames = frames ?? [new Map<string, SymExpr>()];
  }

  static create(): ScopeEnv {
    return new ScopeEnv();
  }

  clone(): ScopeEnv {
    return new ScopeEnv(this.frames.map((frame) => new Map(frame)));
  }

  push(): void {
    this.frames.push(new Map<string, SymExpr>());
  }

  pop(): void {
    if (this.frames.length > 1) this.frames.pop();
  }

  lookup(name: string): SymExpr | undefined {
    for (let index = this.frames.length - 1; index >= 0; index -= 1) {
      const hit = this.frames[index]?.get(name);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  declare(name: string, value: SymExpr, kind: 'var' | 'let' | 'const' | 'param'): void {
    const frameIndex = kind === 'var' || kind === 'param' ? 0 : this.frames.length - 1;
    this.frames[frameIndex]?.set(name, value);
  }

  assign(name: string, value: SymExpr): void {
    for (let index = this.frames.length - 1; index >= 0; index -= 1) {
      const frame = this.frames[index];
      if (frame?.has(name)) {
        frame.set(name, value);
        return;
      }
    }
    this.frames[0]?.set(name, value);
  }

  merge(other: ScopeEnv): ScopeEnv {
    const length = Math.min(this.frames.length, other.frames.length);
    const merged: Map<string, SymExpr>[] = [];
    for (let index = 0; index < length; index += 1) {
      const left = this.frames[index] ?? new Map<string, SymExpr>();
      const right = other.frames[index] ?? new Map<string, SymExpr>();
      const frame = new Map<string, SymExpr>();
      const names = new Set([...left.keys(), ...right.keys()]);
      for (const name of names) {
        const value = left.get(name);
        const otherValue = right.get(name);
        if (value !== undefined && otherValue !== undefined && otherValue.key === value.key) {
          frame.set(name, value);
        } else {
          // A branch-local or divergent assignment is not a reliable alias,
          // but any outcome-evidence taint it may carry must survive the
          // join. Otherwise `if (badEvidence) writeSeen = true` would be
          // laundered into a clean unknown boolean.
          const children = [value, otherValue].filter((entry): entry is SymExpr => entry !== undefined);
          frame.set(name, makeUnknown(`merge:${name}`, children, 'unknown'));
        }
      }
      merged.push(frame);
    }
    return new ScopeEnv(merged.length > 0 ? merged : [new Map<string, SymExpr>()]);
  }
}

interface FlowState {
  env: ScopeEnv;
  facts: ReadonlySet<string>;
  /** Unverified outcome-evidence comparisons whose value controls this execution path. */
  controlEvents: readonly number[];
}

function cloneFlow(state: FlowState): FlowState {
  return { env: state.env.clone(), facts: new Set(state.facts), controlEvents: [...state.controlEvents] };
}

function withFacts(state: FlowState, facts: ReadonlySet<string>): FlowState {
  return { env: state.env, facts: new Set([...state.facts, ...facts]), controlEvents: state.controlEvents };
}

function replaceFlow(target: FlowState, source: FlowState): void {
  target.env = source.env;
  target.facts = source.facts;
  target.controlEvents = [...source.controlEvents];
}

function mergeFlows(left: FlowState, right: FlowState): FlowState {
  const facts = new Set<string>();
  for (const fact of left.facts) {
    if (right.facts.has(fact)) facts.add(fact);
  }
  return {
    env: left.env.merge(right.env),
    facts,
    controlEvents: left.controlEvents.filter((id) => right.controlEvents.includes(id)),
  };
}

// ── evidence facts ──────────────────────────────────────────────────────────

function targetEvidenceFact(subjectKey: string): string {
  return `target-evidence:${subjectKey}`;
}

function callIdentityFact(subjectKey: string): string {
  return `call-identity:${subjectKey}`;
}

function isEqualityOperator(operator: string): boolean {
  return operator === '===' || operator === '==' || operator === '!==' || operator === '!=';
}

function stringLiteralValue(sym: SymExpr): string | undefined {
  return sym.kind === 'literal' && typeof sym.value === 'string' ? sym.value : undefined;
}

/**
 * Return the evidence access only when the wrapper is provenance-preserving.
 * `(x || 'unproven')`, `(x ?? 'unproven')`, and `String(x ?? '')` preserve the
 * evidentiary meaning for enum values when the default itself is not the
 * positive proof. Arbitrary function calls or string concatenation do not.
 */
function provenancePreservingEvidenceAccess(sym: SymExpr, property: 'targetEvidence' | 'callIdentityRelation'): AccessSym | null {
  if (sym.kind === 'access') {
    return sym.property === property ? sym : null;
  }
  if (sym.kind === 'stringify') {
    return provenancePreservingEvidenceAccess(sym.argument, property);
  }
  if (sym.kind === 'logical' && (sym.operator === '||' || sym.operator === '??')) {
    const positive = property === 'targetEvidence' ? 'structured_path' : 'distinct_from_current';
    const fallback = stringLiteralValue(sym.right);
    if (fallback !== undefined && fallback !== positive) {
      return provenancePreservingEvidenceAccess(sym.left, property);
    }
  }
  return null;
}

function positiveEqualityFacts(sym: SymExpr, operators: ReadonlySet<string>): Set<string> {
  const facts = new Set<string>();
  if (sym.kind !== 'binary' || !operators.has(sym.operator)) return facts;
  const orientations: [SymExpr, SymExpr][] = [
    [sym.left, sym.right],
    [sym.right, sym.left],
  ];
  for (const [evidenceSide, literalSide] of orientations) {
    const literal = stringLiteralValue(literalSide);
    if (literal === 'structured_path') {
      const access = provenancePreservingEvidenceAccess(evidenceSide, 'targetEvidence');
      if (access) facts.add(targetEvidenceFact(access.objectKey));
    }
    if (literal === 'distinct_from_current') {
      const access = provenancePreservingEvidenceAccess(evidenceSide, 'callIdentityRelation');
      if (access) facts.add(callIdentityFact(access.objectKey));
    }
  }
  return facts;
}

function evidenceFacts(sym: SymExpr, whenTrue: boolean): Set<string> {
  if (whenTrue && sym.kind === 'logical' && sym.operator === '&&') {
    return new Set([...evidenceFacts(sym.left, true), ...evidenceFacts(sym.right, true)]);
  }
  if (!whenTrue && sym.kind === 'logical' && sym.operator === '||') {
    return new Set([...evidenceFacts(sym.left, false), ...evidenceFacts(sym.right, false)]);
  }
  if (sym.kind === 'unary' && sym.operator === '!') {
    return evidenceFacts(sym.argument, !whenTrue);
  }
  return positiveEqualityFacts(sym, new Set(whenTrue ? ['===', '=='] : ['!==', '!=']));
}

function factsWhenTrue(sym: SymExpr): Set<string> {
  return evidenceFacts(sym, true);
}

function factsWhenFalse(sym: SymExpr): Set<string> {
  return evidenceFacts(sym, false);
}

function staticBoolean(sym: SymExpr): boolean | undefined {
  if (sym.kind === 'literal') {
    if (typeof sym.value === 'boolean') return sym.value;
    if (sym.value === null || sym.value === undefined) return false;
    if (typeof sym.value === 'number') return sym.value !== 0;
    if (typeof sym.value === 'string') return sym.value.length > 0;
    return undefined;
  }
  if (sym.kind === 'unary' && sym.operator === '!') {
    const inner = staticBoolean(sym.argument);
    return inner === undefined ? undefined : !inner;
  }
  return undefined;
}

// ── access classification ───────────────────────────────────────────────────

const PATHISH_PARAMS = new Set([
  'path',
  'file',
  'filepath',
  'target',
  'targetpath',
  'filename',
  'sourcepath',
  'destinationpath',
  'oldpath',
  'newpath',
]);

function normalizeParamName(name: string): string {
  return name.toLowerCase().replaceAll('_', '');
}

function paramsSummaryLeaf(access: AccessSym): string | null {
  const paramsIndex = access.path.lastIndexOf('paramsSummary');
  if (paramsIndex === -1 || paramsIndex !== access.path.length - 2) return null;
  return access.property;
}

function isPathishParamsAccess(access: AccessSym): boolean {
  const leaf = paramsSummaryLeaf(access);
  return leaf !== null && PATHISH_PARAMS.has(normalizeParamName(leaf));
}

function isCommandishParamsAccess(access: AccessSym): boolean {
  const leaf = paramsSummaryLeaf(access);
  if (leaf === null) return false;
  const normalized = normalizeParamName(leaf);
  return normalized === 'command' || normalized === 'args' || normalized === 'cmd';
}

function ownerKeyForParamsAccess(access: AccessSym): string {
  const paramsIndex = access.path.lastIndexOf('paramsSummary');
  const ownerPath = access.path.slice(0, Math.max(0, paramsIndex));
  return serializeAccessKey(access.root, ownerPath);
}

function dedupeAccesses(accesses: readonly AccessSym[]): AccessSym[] {
  const byKey = new Map<string, AccessSym>();
  for (const access of accesses) byKey.set(`${access.key}#${access.property}`, access);
  return [...byKey.values()];
}

/**
 * Accesses that are themselves operands of a target matcher. This deliberately
 * does NOT descend through another member access: `path.length` is a length
 * comparison, not a target-identity comparison. String/nullish/empty-string
 * wrappers and string concatenation remain target-bearing because the path
 * value still determines the compared string.
 */
function targetOperandAccesses(sym: SymExpr): AccessSym[] {
  if (sym.kind === 'access') return [sym];
  if (sym.kind === 'stringify') return targetOperandAccesses(sym.argument);
  if (sym.kind === 'logical') return [...targetOperandAccesses(sym.left), ...targetOperandAccesses(sym.right)];
  if (sym.kind === 'binary' && sym.operator === '+') return [...targetOperandAccesses(sym.left), ...targetOperandAccesses(sym.right)];
  return [];
}

function targetOperandAccessesIn(symbols: readonly SymExpr[]): AccessSym[] {
  return dedupeAccesses(symbols.flatMap((sym) => targetOperandAccesses(sym)));
}

function isTypeOrNullishComparison(left: SymExpr, right: SymExpr): boolean {
  const typeofTest = (left.kind === 'unary' && left.operator === 'typeof') || (right.kind === 'unary' && right.operator === 'typeof');
  const nullish = (sym: SymExpr) => sym.kind === 'literal' && (sym.value === null || sym.value === undefined);
  return typeofTest || nullish(left) || nullish(right);
}

// ── AST analyzer ────────────────────────────────────────────────────────────

interface OutcomeUseEvent {
  id: number;
  subjectKey: string;
  legalUses: number;
  illegalUse: boolean;
}

interface AnalyzerResult {
  rawPath: boolean;
  paramsFallback: boolean;
  callIdentity: boolean;
  hiddenContext: boolean;
}

type FunctionLikeNode =
  | Extract<AnyNode, { type: 'FunctionDeclaration' }>
  | Extract<AnyNode, { type: 'FunctionExpression' }>
  | Extract<AnyNode, { type: 'ArrowFunctionExpression' }>;

type VariableBindingKind = 'var' | 'let' | 'const' | 'param';

interface BindingSpec {
  pattern: Pattern;
  value: SymExpr;
  state: FlowState;
  kind: VariableBindingKind;
  observe: boolean;
}

function variableBindingKind(kind: string): VariableBindingKind {
  if (kind === 'const') return 'const';
  if (kind === 'let') return 'let';
  return 'var';
}

const TARGET_MATCH_METHODS = new Set([
  'startsWith',
  'endsWith',
  'includes',
  'indexOf',
  'test',
  'match',
  'search',
  'localeCompare',
]);

class EvidenceAstAnalyzer {
  private rawPath = false;
  private paramsFallback = false;
  private callIdentity = false;
  private hiddenContext = false;
  private readonly outcomeEvents: OutcomeUseEvent[] = [];
  private nextOutcomeEventId = 1;

  constructor(private readonly hiddenContextApplies: boolean) {}

  analyze(program: Program): AnalyzerResult {
    const topEnv = ScopeEnv.create();
    topEnv.declare('input', makeObjectReference('input', 'input'), 'param');
    const topState: FlowState = { env: topEnv, facts: new Set(), controlEvents: [] };
    for (const statement of program.body) {
      if (this.analyzeStatement(statement, topState)) break;
    }
    for (const fn of collectFunctionNodes(program)) {
      this.analyzeFunction(fn);
    }
    this.finishOutcomeEvents();
    return {
      rawPath: this.rawPath,
      paramsFallback: this.paramsFallback,
      callIdentity: this.callIdentity,
      hiddenContext: this.hiddenContext,
    };
  }

  private analyzeFunction(fn: FunctionLikeNode): void {
    const env = ScopeEnv.create();
    fn.params.forEach((param, index) => {
      const isEvaluateInput = index === 0 && (fn.id?.name === 'evaluate' || (param.type === 'Identifier' && param.name === 'input'));
      if (param.type === 'Identifier') {
        env.declare(
          param.name,
          makeObjectReference(isEvaluateInput ? 'input' : `$param:${param.name}`, isEvaluateInput ? 'input' : 'parameter'),
          'param',
        );
      } else {
        // A destructured evaluate-input parameter must root at `input`, not at
        // an anonymous `$param:N`: only then do destructured `action` accesses
        // key as `input.action.*`, so the current-action exemption in
        // createOutcomeEvents applies through the destructuring alias chain
        // instead of demanding historical call identity for the current call.
        this.bindPattern({
          pattern: param,
          value: makeObjectReference(isEvaluateInput ? 'input' : `$param:${index}`, isEvaluateInput ? 'input' : 'parameter'),
          state: { env, facts: new Set(), controlEvents: [] },
          kind: 'param',
          observe: false,
        });
      }
    });
    const state: FlowState = { env, facts: new Set(), controlEvents: [] };
    if (fn.body.type === 'BlockStatement') {
      this.analyzeStatement(fn.body, state);
    } else {
      const result = this.scanExpression(fn.body, state, true);
      // Expression-bodied arrows return directly. Treat outcome evidence in
      // that value conservatively; whether the host uses it as a decision or a
      // diagnostic projection is outside the bounded interprocedural envelope.
      this.noteOutcomeUseInReturn(result, state);
    }
  }

  private analyzeStatement(node: AnyNode, state: FlowState): boolean {
    switch (node.type) {
      case 'EmptyStatement':
      case 'DebuggerStatement':
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
      case 'ImportDeclaration':
        return false;
      case 'ExportNamedDeclaration':
        return node.declaration ? this.analyzeStatement(node.declaration, state) : false;
      case 'ExportDefaultDeclaration':
        if (node.declaration.type === 'FunctionDeclaration' || node.declaration.type === 'ClassDeclaration') return false;
        this.scanExpression(node.declaration, state, true);
        return false;
      case 'BlockStatement': {
        state.env.push();
        let exits = false;
        for (const statement of node.body) {
          if (this.analyzeStatement(statement, state)) {
            exits = true;
            break;
          }
        }
        state.env.pop();
        return exits;
      }
      case 'VariableDeclaration':
        for (const declarator of node.declarations) {
          const scanned = declarator.init
            ? this.scanExpression(declarator.init, state, true)
            : makeLiteral(undefined);
          const value = withAdditionalEvents(scanned, state.controlEvents);
          this.bindPattern({ pattern: declarator.id, value, state, kind: variableBindingKind(node.kind), observe: true });
        }
        return false;
      case 'ExpressionStatement':
        this.scanExpression(node.expression, state, true);
        return false;
      case 'ReturnStatement':
        if (node.argument) {
          const result = this.scanExpression(node.argument, state, true);
          this.noteOutcomeUseInReturn(result, state);
        }
        return true;
      case 'ThrowStatement':
        this.scanExpression(node.argument, state, true);
        return true;
      case 'BreakStatement':
      case 'ContinueStatement':
        return true;
      case 'LabeledStatement':
        return this.analyzeStatement(node.body, state);
      case 'IfStatement':
        return this.analyzeIf(node, state);
      case 'ForStatement':
        this.analyzeForStatement(node, state);
        return false;
      case 'ForOfStatement':
        this.analyzeForOfStatement(node, state);
        return false;
      case 'ForInStatement':
        this.analyzeForInStatement(node, state);
        return false;
      case 'WhileStatement':
      case 'DoWhileStatement':
        this.analyzeWhileStatement(node, state);
        return false;
      case 'SwitchStatement':
        this.analyzeSwitchStatement(node, state);
        return false;
      case 'TryStatement':
        this.analyzeTryStatement(node, state);
        return false;
      case 'WithStatement':
        this.scanExpression(node.object, state, true);
        this.analyzeStatement(node.body, state);
        return false;
      default:
        return false;
    }
  }

  private analyzeIf(node: Extract<AnyNode, { type: 'IfStatement' }>, state: FlowState): boolean {
    const test = this.scanExpression(node.test, state, true);
    const unverifiedOutcomeEvents = this.noteOutcomeUseInTest(test, node, state);
    const addControlEvents = (flow: FlowState): FlowState => {
      flow.controlEvents = uniqueNumbers([...flow.controlEvents, ...unverifiedOutcomeEvents]);
      return flow;
    };

    const constant = staticBoolean(test);
    const consequentState = addControlEvents(withFacts(cloneFlow(state), factsWhenTrue(test)));
    const alternateState = addControlEvents(withFacts(cloneFlow(state), factsWhenFalse(test)));

    if (constant === true) {
      const exits = this.analyzeStatement(node.consequent, consequentState);
      replaceFlow(state, consequentState);
      return exits;
    }
    if (constant === false) {
      if (node.alternate) {
        const exits = this.analyzeStatement(node.alternate, alternateState);
        replaceFlow(state, alternateState);
        return exits;
      }
      return false;
    }

    const consequentExits = this.analyzeStatement(node.consequent, consequentState);
    const alternateExits = node.alternate ? this.analyzeStatement(node.alternate, alternateState) : false;

    if (node.alternate) {
      if (consequentExits && alternateExits) return true;
      if (consequentExits) {
        replaceFlow(state, alternateState);
        return false;
      }
      if (alternateExits) {
        replaceFlow(state, consequentState);
        return false;
      }
      const merged = mergeFlows(consequentState, alternateState);
      // Once both non-exiting branches rejoin, execution itself is no longer
      // controlled by the test. Value taint has already been propagated into
      // any assignments made inside the branches.
      merged.controlEvents = [...state.controlEvents];
      replaceFlow(state, merged);
      return false;
    }

    if (consequentExits) {
      // The canonical evidence early-exit: the only way to continue is the
      // branch where the negative test was false, so its positive evidence
      // fact dominates the remainder of this statement sequence. Control-event
      // taint is retained for the same reason: a later enforcement return is
      // reached only when the outcome-dependent test did not exit.
      replaceFlow(state, alternateState);
      return false;
    }

    const skippedBranch = cloneFlow(state);
    const merged = mergeFlows(consequentState, skippedBranch);
    merged.controlEvents = [...state.controlEvents];
    replaceFlow(state, merged);
    return false;
  }

  private analyzeForStatement(node: Extract<AnyNode, { type: 'ForStatement' }>, state: FlowState): void {
    state.env.push();
    if (node.init) {
      if (node.init.type === 'VariableDeclaration') this.analyzeStatement(node.init, state);
      else this.scanExpression(node.init, state, true);
    }
    const entry = cloneFlow(state);
    const bodyState = cloneFlow(state);
    if (node.test) {
      const test = this.scanExpression(node.test, bodyState, true);
      EvidenceAstAnalyzer.addControlEvents(bodyState, this.unverifiedOutcomeEventsInTest(test, bodyState, node.body));
      bodyState.facts = new Set([...bodyState.facts, ...factsWhenTrue(test)]);
    }
    this.analyzeStatement(node.body, bodyState);
    if (node.update) this.scanExpression(node.update, bodyState, true);
    replaceFlow(state, mergeFlows(entry, bodyState));
    state.env.pop();
  }

  private analyzeForOfStatement(node: Extract<AnyNode, { type: 'ForOfStatement' }>, state: FlowState): void {
    const right = this.scanExpression(node.right, state, true);
    state.env.push();
    const entry = cloneFlow(state);
    const bodyState = cloneFlow(state);
    const element = EvidenceAstAnalyzer.elementOf(right, node.start);
    if (node.left.type === 'VariableDeclaration') {
      const [declarator] = node.left.declarations;
      if (declarator) this.bindPattern({ pattern: declarator.id, value: element, state: bodyState, kind: variableBindingKind(node.left.kind), observe: true });
    } else {
      this.bindPattern({ pattern: node.left, value: element, state: bodyState, kind: 'let', observe: true });
    }
    this.analyzeStatement(node.body, bodyState);
    replaceFlow(state, mergeFlows(entry, bodyState));
    state.env.pop();
  }

  private analyzeForInStatement(node: Extract<AnyNode, { type: 'ForInStatement' }>, state: FlowState): void {
    this.scanExpression(node.right, state, true);
    state.env.push();
    const entry = cloneFlow(state);
    const bodyState = cloneFlow(state);
    const key = makeUnknown(`for-in-key:${node.start}`, [], 'unknown');
    if (node.left.type === 'VariableDeclaration') {
      const [declarator] = node.left.declarations;
      if (declarator) this.bindPattern({ pattern: declarator.id, value: key, state: bodyState, kind: variableBindingKind(node.left.kind), observe: true });
    } else {
      this.bindPattern({ pattern: node.left, value: key, state: bodyState, kind: 'let', observe: true });
    }
    this.analyzeStatement(node.body, bodyState);
    replaceFlow(state, mergeFlows(entry, bodyState));
    state.env.pop();
  }

  private analyzeWhileStatement(node: Extract<AnyNode, { type: 'WhileStatement' | 'DoWhileStatement' }>, state: FlowState): void {
    const entry = cloneFlow(state);
    const bodyState = cloneFlow(state);
    if (node.type === 'WhileStatement') {
      const test = this.scanExpression(node.test, bodyState, true);
      EvidenceAstAnalyzer.addControlEvents(bodyState, this.unverifiedOutcomeEventsInTest(test, bodyState, node.body));
      bodyState.facts = new Set([...bodyState.facts, ...factsWhenTrue(test)]);
      this.analyzeStatement(node.body, bodyState);
    } else {
      this.analyzeStatement(node.body, bodyState);
      const test = this.scanExpression(node.test, bodyState, true);
      // A do/while test is evaluated only after the first iteration, so the
      // normal test-before-body control model cannot prove how outcome evidence
      // shaped repeated enforcement opportunities. Fail closed for unverified
      // evidence instead of laundering it through the unsupported fixed point.
      this.markOutcomeEventsIllegal(this.unverifiedOutcomeEventsInTest(test, bodyState, node.body));
    }
    replaceFlow(state, mergeFlows(entry, bodyState));
  }

  private analyzeSwitchStatement(node: Extract<AnyNode, { type: 'SwitchStatement' }>, state: FlowState): void {
    const discriminant = this.scanExpression(node.discriminant, state, true);
    const noCaseState = cloneFlow(state);
    const eventsByCaseIndex = new Map<number, number[]>();
    const allImplicitEvents: number[] = [];

    // `switch (x) case y:` is an implicit strict equality comparison. Scan all
    // case labels first so default-case control dependence can include every
    // explicit outcome comparison, independent of source order.
    node.cases.forEach((switchCase, index) => {
      if (!switchCase.test) return;
      const caseTest = this.scanExpression(switchCase.test, state, true);
      this.checkTargetMatching([discriminant, caseTest], state);
      this.checkCommandEquality(discriminant, caseTest);
      const events = this.createOutcomeEvents(discriminant, caseTest, state);
      eventsByCaseIndex.set(index, events);
      allImplicitEvents.push(...events);
    });

    let merged: FlowState | undefined;
    node.cases.forEach((switchCase, index) => {
      const implicitEvents = switchCase.test
        ? eventsByCaseIndex.get(index) ?? []
        : uniqueNumbers(allImplicitEvents);
      const implicitTest = makeUnknown(`switch-case:${switchCase.start}`, [], 'other');
      implicitTest.events = implicitEvents;
      const controlEvents = this.unverifiedOutcomeEventsInTest(implicitTest, state, switchCase.consequent);
      const caseState = cloneFlow(state);
      EvidenceAstAnalyzer.addControlEvents(caseState, controlEvents);
      for (const statement of switchCase.consequent) {
        if (this.analyzeStatement(statement, caseState)) break;
      }
      merged = merged ? mergeFlows(merged, caseState) : caseState;
    });

    if (merged) replaceFlow(state, mergeFlows(noCaseState, merged));
  }

  private analyzeTryStatement(node: Extract<AnyNode, { type: 'TryStatement' }>, state: FlowState): void {
    const entry = cloneFlow(state);
    const tryState = cloneFlow(state);
    this.analyzeStatement(node.block, tryState);
    let merged = mergeFlows(entry, tryState);
    if (node.handler) {
      const catchState = cloneFlow(state);
      catchState.env.push();
      if (node.handler.param) {
        this.bindPattern({
          pattern: node.handler.param,
          value: makeUnknown(`catch:${node.handler.start}`, [], 'unknown'),
          state: catchState,
          kind: 'param',
          observe: true,
        });
      }
      this.analyzeStatement(node.handler.body, catchState);
      catchState.env.pop();
      merged = mergeFlows(merged, catchState);
    }
    replaceFlow(state, merged);
    if (node.finalizer) this.analyzeStatement(node.finalizer, state);
  }

  private scanExpression(node: AnyNode, state: FlowState, observe: boolean): SymExpr {
    switch (node.type) {
      case 'Literal':
        return makeLiteral(node.value);
      case 'Identifier': {
        if (node.name === 'undefined') return makeLiteral(undefined);
        const bound = state.env.lookup(node.name);
        if (bound) return bound;
        if (node.name === 'input') return makeObjectReference('input', 'input');
        return makeObjectReference(`$id:${node.name}`, 'unknown');
      }
      case 'ThisExpression':
      case 'Super':
      case 'MetaProperty':
        return makeUnknown(`${node.type}:${node.start}`, [], 'other');
      case 'ChainExpression':
        return this.scanExpression(node.expression, state, observe);
      case 'ParenthesizedExpression':
        return this.scanExpression(node.expression, state, observe);
      case 'MemberExpression':
        return this.scanMemberExpression(node, state, observe);
      case 'BinaryExpression': {
        const left = this.scanExpression(node.left, state, observe);
        const right = this.scanExpression(node.right, state, observe);
        let outcomeEvents: number[] = [];
        if (isEqualityOperator(node.operator) && !isTypeOrNullishComparison(left, right)) {
          if (observe) this.checkTargetMatching([left, right], state);
          if (observe) this.checkCommandEquality(left, right);
          if (observe) outcomeEvents = this.createOutcomeEvents(left, right, state);
        }
        const binary = makeBinary(node.operator, left, right);
        binary.events = uniqueNumbers([...binary.events, ...outcomeEvents]);
        return binary;
      }
      case 'LogicalExpression':
        return this.scanLogicalExpression(node, state, observe);
      case 'UnaryExpression': {
        const argument = this.scanExpression(node.argument, state, observe);
        return makeUnary(node.operator, argument);
      }
      case 'AssignmentExpression':
        return this.scanAssignmentExpression(node, state, observe);
      case 'UpdateExpression': {
        const argument = this.scanExpression(node.argument, state, observe);
        if (observe && node.argument.type === 'Identifier') {
          state.env.assign(node.argument.name, makeUnknown(`update:${node.start}`, [argument], 'other'));
        }
        return makeUnknown(`update:${node.start}`, [argument], 'other');
      }
      case 'ConditionalExpression':
        return this.scanConditionalExpression(node, state, observe);
      case 'SequenceExpression': {
        let result: SymExpr = makeLiteral(undefined);
        for (const expression of node.expressions) result = this.scanExpression(expression, state, observe);
        return result;
      }
      case 'CallExpression':
        return this.scanCallExpression(node, state, observe);
      case 'NewExpression': {
        const children: SymExpr[] = [this.scanExpression(node.callee, state, observe)];
        for (const argument of node.arguments) {
          children.push(this.scanExpression(argument.type === 'SpreadElement' ? argument.argument : argument, state, observe));
        }
        return makeUnknown(`new:${node.start}`, children, 'other');
      }
      case 'TemplateLiteral': {
        const expressions = node.expressions.map((expression) => this.scanExpression(expression, state, observe));
        if (expressions.length === 0) {
          return makeLiteral(node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(''));
        }
        return makeUnknown(`template:${node.start}`, expressions, 'other');
      }
      case 'TaggedTemplateExpression': {
        const tag = this.scanExpression(node.tag, state, observe);
        const quasi = this.scanExpression(node.quasi, state, observe);
        return makeUnknown(`tagged-template:${node.start}`, [tag, quasi], 'other');
      }
      case 'ArrayExpression': {
        const children: SymExpr[] = [];
        for (const element of node.elements) {
          if (!element) continue;
          children.push(this.scanExpression(element.type === 'SpreadElement' ? element.argument : element, state, observe));
        }
        return makeUnknown(`array:${node.start}`, children, 'other');
      }
      case 'ObjectExpression': {
        const children: SymExpr[] = [];
        const properties: ObjectPropertySym[] = [];
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') {
            children.push(this.scanExpression(property.argument, state, observe));
          } else {
            if (property.computed) children.push(this.scanExpression(property.key, state, observe));
            const value = this.scanExpression(property.value, state, observe);
            children.push(value);
            const name = patternPropertyName(property);
            if (name !== null) properties.push({ name, value });
          }
        }
        return makeObject(`object:${node.start}`, properties, children);
      }
      case 'AwaitExpression':
      case 'YieldExpression': {
        const argument = node.argument ? this.scanExpression(node.argument, state, observe) : makeLiteral(undefined);
        return makeUnknown(`${node.type}:${node.start}`, [argument], 'other');
      }
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'ClassExpression':
        return makeUnknown(`${node.type}:${node.start}`, [], 'other');
      case 'ImportExpression': {
        const source = this.scanExpression(node.source, state, observe);
        return makeUnknown(`import:${node.start}`, [source], 'other');
      }
      default:
        return makeUnknown(`unsupported:${node.type}:${node.start}`, [], 'other');
    }
  }

  private scanMemberExpression(node: Extract<AnyNode, { type: 'MemberExpression' }>, state: FlowState, observe: boolean): SymExpr {
    const object = node.object.type === 'Super'
      ? makeUnknown(`super:${node.start}`, [], 'other')
      : this.scanExpression(node.object, state, observe);

    let property: string;
    if (!node.computed) {
      property = node.property.type === 'Identifier' || node.property.type === 'PrivateIdentifier' ? node.property.name : `property:${node.property.start}`;
    } else {
      const propertyExpression = node.property as Expression;
      const propertySym = this.scanExpression(propertyExpression, state, observe);
      if (propertyExpression.type === 'Literal' && (typeof propertyExpression.value === 'string' || typeof propertyExpression.value === 'number')) {
        property = String(propertyExpression.value);
      } else if (propertyExpression.type === 'Identifier') {
        property = `[${propertyExpression.name}]`;
      } else {
        property = `[${propertySym.key}]`;
      }
    }

    const access = makeAccess(object, property);
    this.noteHiddenContextAccess(access, observe);
    return access;
  }

  private scanLogicalExpression(node: Extract<AnyNode, { type: 'LogicalExpression' }>, state: FlowState, observe: boolean): SymExpr {
    if (node.operator === '&&') {
      const parts = flattenLogical(node, '&&');
      // Evidence anywhere in one pure conjunction constrains the conjunction's
      // value. Pre-extracting the direct conjuncts also covers the equivalent
      // `pathComparison && evidenceGuard` ordering; it does not lift evidence
      // out of nested `||` or unsupported call/callback constructs.
      const pureParts = parts.map((part) => this.scanExpression(part, state, false));
      const conjunctionFacts = new Set(state.facts);
      for (const part of pureParts) {
        for (const fact of factsWhenTrue(part)) conjunctionFacts.add(fact);
      }
      const conjunctState: FlowState = { env: state.env, facts: conjunctionFacts, controlEvents: state.controlEvents };
      const scanned = parts.map((part) => this.scanExpression(part, conjunctState, observe));
      return scanned.slice(1).reduce((left, right) => makeLogical('&&', left, right), scanned[0] ?? makeLiteral(true));
    }

    const left = this.scanExpression(node.left, state, observe);
    if (node.operator === '||') {
      const rightState = withFacts(state, factsWhenFalse(left));
      const right = this.scanExpression(node.right, rightState, observe);
      return makeLogical('||', left, right);
    }
    const right = this.scanExpression(node.right, state, observe);
    return makeLogical('??', left, right);
  }

  private scanAssignmentExpression(node: Extract<AnyNode, { type: 'AssignmentExpression' }>, state: FlowState, observe: boolean): SymExpr {
    const right = this.scanExpression(node.right, state, observe);
    if (node.operator === '=') {
      const value = withAdditionalEvents(right, state.controlEvents);
      if (observe) {
        if (node.left.type === 'Identifier') {
          state.env.assign(node.left.name, value);
        } else {
          if (node.left.type === 'MemberExpression') {
            this.scanExpression(node.left, state, true);
            if (node.left.object.type === 'Identifier') {
              const base = state.env.lookup(node.left.object.name);
              const property = memberPropertyName(node.left);
              if (base?.kind === 'object' && property !== null) {
                const properties = [
                  ...base.properties.filter((entry) => entry.name !== property),
                  { name: property, value },
                ];
                const mutated: ObjectSym = {
                  ...base,
                  key: `${base.key}:set:${property}:${node.start}`,
                  properties,
                  events: uniqueNumbers([...base.events, ...value.events]),
                };
                state.env.assign(node.left.object.name, mutated);
              } else if (base) {
                state.env.assign(
                  node.left.object.name,
                  withAdditionalEvents(makeUnknown(`member-write:${node.start}`, [base], base.rootKind), [...state.controlEvents, ...value.events]),
                );
              }
            }
          }
          this.bindPattern({ pattern: node.left, value, state, kind: 'let', observe: true });
        }
      }
      return value;
    }
    const left = this.scanExpression(node.left, state, observe);
    if (observe && node.left.type === 'Identifier') {
      state.env.assign(node.left.name, makeUnknown(`assignment:${node.start}`, [left, right], 'other'));
    }
    return makeUnknown(`assignment:${node.start}`, [left, right], 'other');
  }

  private scanConditionalExpression(node: Extract<AnyNode, { type: 'ConditionalExpression' }>, state: FlowState, observe: boolean): SymExpr {
    const test = this.scanExpression(node.test, state, observe);
    const consequentState = withFacts(cloneFlow(state), factsWhenTrue(test));
    const alternateState = withFacts(cloneFlow(state), factsWhenFalse(test));
    const consequent = this.scanExpression(node.consequent, consequentState, observe);
    const alternate = this.scanExpression(node.alternate, alternateState, observe);
    if (observe) replaceFlow(state, mergeFlows(consequentState, alternateState));
    return makeUnknown(`conditional:${node.start}`, [test, consequent, alternate], 'other');
  }

  private scanCallExpression(node: Extract<AnyNode, { type: 'CallExpression' }>, state: FlowState, observe: boolean): SymExpr {
    const callee = this.scanExpression(node.callee, state, observe);
    const args: SymExpr[] = [];
    let hasSpread = false;
    for (const argument of node.arguments) {
      if (argument.type === 'SpreadElement') {
        hasSpread = true;
        args.push(this.scanExpression(argument.argument, state, observe));
      } else {
        args.push(this.scanExpression(argument, state, observe));
      }
    }

    if (!hasSpread && args.length === 1 && node.callee.type === 'Identifier' && node.callee.name === 'String' && callee.key === '$id:String') {
      return makeStringify(args[0] ?? makeLiteral(undefined));
    }

    if (observe && callee.kind === 'access' && TARGET_MATCH_METHODS.has(callee.property)) {
      const operands = [...args];
      if (callee.object) operands.push(callee.object);
      this.checkTargetMatching(operands, state);
    }

    return makeUnknown(`call:${node.start}`, [callee, ...args], 'other');
  }

  private bindPattern(binding: BindingSpec): void {
    const { pattern, value, state, kind, observe } = binding;
    const childBinding = (childPattern: Pattern, childValue: SymExpr): BindingSpec => ({
      pattern: childPattern,
      value: childValue,
      state,
      kind,
      observe,
    });
    switch (pattern.type) {
      case 'Identifier':
        if (kind === 'param') state.env.declare(pattern.name, value, 'param');
        else state.env.declare(pattern.name, value, kind);
        return;
      case 'MemberExpression':
        // Writes to member objects are not aliases. The object expression was
        // already scanned when the assignment/member was parsed.
        return;
      case 'ObjectPattern':
        for (const property of pattern.properties) {
          if (property.type === 'RestElement') {
            this.bindPattern(childBinding(property.argument, makeUnknown(`rest:${property.start}`, [value], 'other')));
            continue;
          }
          const key = patternPropertyName(property);
          if (key === null) {
            this.bindPattern(childBinding(property.value, makeUnknown(`destructure:${property.start}`, [value], 'other')));
            continue;
          }
          const child = makeAccess(value, key);
          this.noteHiddenContextAccess(child, observe);
          this.bindPattern(childBinding(property.value, child));
        }
        return;
      case 'ArrayPattern':
        pattern.elements.forEach((element, index) => {
          if (!element) return;
          this.bindPattern(childBinding(element, makeAccess(value, String(index))));
        });
        return;
      case 'AssignmentPattern': {
        const fallback = this.scanExpression(pattern.right, state, observe);
        // A destructuring/defaulted alias remains provenance-bearing for the
        // non-defaulted case; the default branch itself carries no positive
        // evidence proof, so this representation stays conservative.
        this.bindPattern(childBinding(pattern.left, makeLogical('??', value, fallback)));
        return;
      }
      case 'RestElement':
        this.bindPattern(childBinding(pattern.argument, makeUnknown(`rest:${pattern.start}`, [value], 'other')));
        return;
      default:
        return;
    }
  }

  private static elementOf(right: SymExpr, position: number): SymExpr {
    if (right.kind === 'access') {
      const elementPath = [...right.path, '[*]'];
      const element: AccessSym = {
        kind: 'access',
        objectKey: right.key,
        property: '*',
        path: elementPath,
        root: right.root,
        key: serializeAccessKey(right.root, elementPath),
        events: [],
        accesses: [],
        rootKind: right.rootKind,
      };
      element.accesses = [element];
      return element;
    }
    return makeUnknown(`iterable-element:${position}`, [right], 'unknown');
  }

  private noteHiddenContextAccess(access: AccessSym, observe: boolean): void {
    if (!observe || !this.hiddenContextApplies || this.hiddenContext) return;
    if ((access.rootKind === 'input' || access.rootKind === 'parameter') && access.path[0] === 'context') {
      this.hiddenContext = true;
    }
  }

  private checkTargetMatching(symbols: readonly SymExpr[], state: FlowState): void {
    const accesses = targetOperandAccessesIn(symbols);
    const normalizedOwners = new Set<string>();
    for (const access of accesses) {
      if (access.property === 'normalizedPath') normalizedOwners.add(access.objectKey);
    }
    for (const owner of normalizedOwners) {
      if (!state.facts.has(targetEvidenceFact(owner))) this.rawPath = true;
    }
    if (accesses.some((access) => isPathishParamsAccess(access))) this.paramsFallback = true;
  }

  private checkCommandEquality(left: SymExpr, right: SymExpr): void {
    const leftCommands = targetOperandAccessesIn([left]).filter((access) => isCommandishParamsAccess(access));
    const rightCommands = targetOperandAccessesIn([right]).filter((access) => isCommandishParamsAccess(access));
    if (leftCommands.length === 0 && rightCommands.length === 0) return;

    let crossRow = false;
    for (const leftAccess of leftCommands) {
      for (const rightAccess of rightCommands) {
        if (ownerKeyForParamsAccess(leftAccess) !== ownerKeyForParamsAccess(rightAccess)) crossRow = true;
      }
    }
    if (crossRow) {
      this.paramsFallback = true;
      return;
    }

    // Same-row command text compared with a string literal (including a
    // literal resolved through a simple alias) is behavior-shape matching of
    // the action itself. A non-literal counterpart cannot be distinguished
    // from cross-call shared-target inference, so it fails closed.
    const oneSided = (leftCommands.length > 0) !== (rightCommands.length > 0);
    if (!oneSided) return;
    const counterpart = leftCommands.length > 0 ? right : left;
    if (stringLiteralValue(counterpart) === undefined) this.paramsFallback = true;
  }

  private createOutcomeEvents(left: SymExpr, right: SymExpr, state: FlowState): number[] {
    const accesses = targetOperandAccessesIn([left, right]);
    const outcomeAccesses = accesses.filter((access) => access.property === 'outcome');
    const canonicalAccesses = accesses.filter((access) => access.property === 'canonicalKind');
    const writeEvidenceLiteral = [left, right].some((sym) => {
      const value = stringLiteralValue(sym);
      return value === 'write' || value === 'execute';
    });
    const subjects = new Set<string>();
    // Only historical rows require distinct-call identity. The current action
    // is the call being evaluated; its canonicalKind/outcome-like fields are
    // not independent historical evidence and must not trigger this guard.
    const isCurrentActionSubject = (key: string): boolean => key === 'input.action';
    for (const access of outcomeAccesses) {
      if (!isCurrentActionSubject(access.objectKey)) subjects.add(access.objectKey);
    }
    if (writeEvidenceLiteral) {
      for (const access of canonicalAccesses) {
        if (!isCurrentActionSubject(access.objectKey)) subjects.add(access.objectKey);
      }
    }
    if (subjects.size === 0) return [];

    const eventIds: number[] = [];
    for (const subjectKey of subjects) {
      if (state.facts.has(callIdentityFact(subjectKey))) continue;
      const event: OutcomeUseEvent = {
        id: this.nextOutcomeEventId,
        subjectKey,
        legalUses: 0,
        illegalUse: false,
      };
      this.nextOutcomeEventId += 1;
      this.outcomeEvents.push(event);
      eventIds.push(event.id);
    }
    return eventIds;
  }

  private noteOutcomeUseInTest(test: SymExpr, node: Extract<AnyNode, { type: 'IfStatement' }>, state: FlowState): number[] {
    return this.unverifiedOutcomeEventsInTest(test, state, node.consequent);
  }

  private unverifiedOutcomeEventsInTest(test: SymExpr, state: FlowState, guardedStatements: AnyNode | readonly AnyNode[]): number[] {
    const unverified: number[] = [];
    for (const id of uniqueNumbers(test.events)) {
      const event = this.outcomeEvents.find((entry) => entry.id === id);
      if (!event) continue;
      if (state.facts.has(callIdentityFact(event.subjectKey))) {
        event.legalUses += 1;
        continue;
      }
      const leadingFacts = this.leadingIdentityExitFacts(guardedStatements, state);
      if (leadingFacts.has(callIdentityFact(event.subjectKey))) event.legalUses += 1;
      else unverified.push(id);
    }
    return unverified;
  }

  private static addControlEvents(state: FlowState, events: readonly number[]): void {
    state.controlEvents = uniqueNumbers([...state.controlEvents, ...events]);
  }

  /**
   * Outcome events whose history-row subject has NO distinct-call identity
   * proof dominating this control-flow path. Guard ordering inside one
   * dominated path is irrelevant: an early-exit identity guard analyzed AFTER
   * the outcome comparison still dominates every subsequent use on the
   * continuing path (rows failing the proof never reach the use), so an event
   * recorded as unverified at comparison time is legal here when the SAME
   * subject's `call-identity:` fact is present in the current path facts.
   * Facts intersect at control-flow joins, so a proof that does not dominate
   * the use (different row, one branch only) never appears here.
   */
  private unprovenOutcomeEventIds(ids: readonly number[], state: FlowState): number[] {
    return uniqueNumbers(ids).filter((id) => {
      const event = this.outcomeEvents.find((entry) => entry.id === id);
      return event !== undefined && !state.facts.has(callIdentityFact(event.subjectKey));
    });
  }

  /**
   * Mark outcome evidence as decision evidence only when it can reach an
   * enforcement-bearing result. Diagnostic allow/matched=false returns (for
   * example the canonical `sawUnprovenTarget` reason branch) do not prove a
   * distinct-call requirement by themselves.
   */
  private noteOutcomeUseInReturn(result: SymExpr, state: FlowState): void {
    if (result.kind !== 'object') {
      this.markOutcomeEventsIllegal(this.unprovenOutcomeEventIds([...state.controlEvents, ...result.events], state));
      return;
    }
    const decision = result.properties.find((property) => property.name === 'decision')?.value;
    const matched = result.properties.find((property) => property.name === 'matched')?.value;
    const benignDiagnostic = decision?.kind === 'literal'
      && decision.value === 'allow'
      && matched?.kind === 'literal'
      && matched.value === false;
    if (benignDiagnostic) return;
    const decisionEvents = uniqueNumbers([
      ...state.controlEvents,
      ...(decision?.events ?? []),
      ...(matched?.events ?? []),
    ]);
    this.markOutcomeEventsIllegal(this.unprovenOutcomeEventIds(decisionEvents, state));
  }

  private markOutcomeEventsIllegal(ids: readonly number[]): void {
    for (const id of uniqueNumbers(ids)) {
      const event = this.outcomeEvents.find((entry) => entry.id === id);
      if (event) event.illegalUse = true;
    }
  }

  private leadingIdentityExitFacts(statement: AnyNode | readonly AnyNode[], state: FlowState): Set<string> {
    const first = Array.isArray(statement)
      ? firstNonEmptyStatementInList(statement as readonly AnyNode[])
      : firstNonEmptyStatement(statement as AnyNode);
    const facts = new Set<string>();
    if (!first || first.type !== 'IfStatement') return facts;
    const test = this.scanExpression(first.test, state, false);
    if (definitelyExits(first.consequent)) {
      for (const fact of factsWhenFalse(test)) if (fact.startsWith('call-identity:')) facts.add(fact);
    }
    if (first.alternate && definitelyExits(first.alternate)) {
      for (const fact of factsWhenTrue(test)) if (fact.startsWith('call-identity:')) facts.add(fact);
    }
    return facts;
  }

  private finishOutcomeEvents(): void {
    for (const event of this.outcomeEvents) {
      if (event.illegalUse) this.callIdentity = true;
    }
  }
}

function flattenLogical(node: Expression, operator: '&&' | '||' | '??'): Expression[] {
  if (node.type === 'LogicalExpression' && node.operator === operator) {
    return [...flattenLogical(node.left, operator), ...flattenLogical(node.right, operator)];
  }
  return [node];
}

function memberPropertyName(member: Extract<AnyNode, { type: 'MemberExpression' }>): string | null {
  if (!member.computed) return member.property.type === 'Identifier' ? member.property.name : null;
  return member.property.type === 'Literal' && (typeof member.property.value === 'string' || typeof member.property.value === 'number')
    ? String(member.property.value)
    : null;
}

function patternPropertyName(property: Extract<AnyNode, { type: 'Property' }>): string | null {
  if (!property.computed) {
    if (property.key.type === 'Identifier') return property.key.name;
    if (property.key.type === 'Literal' && (typeof property.key.value === 'string' || typeof property.key.value === 'number')) {
      return String(property.key.value);
    }
    return null;
  }
  if (property.key.type === 'Literal' && (typeof property.key.value === 'string' || typeof property.key.value === 'number')) {
    return String(property.key.value);
  }
  return null;
}

function firstNonEmptyStatementInList(statements: readonly AnyNode[]): AnyNode | undefined {
  for (const statement of statements) {
    const first = firstNonEmptyStatement(statement);
    if (first) return first;
  }
  return undefined;
}

function firstNonEmptyStatement(statement: AnyNode): AnyNode | undefined {
  if (statement.type === 'EmptyStatement') return undefined;
  if (statement.type !== 'BlockStatement') return statement;
  for (const child of statement.body) {
    if (child.type === 'EmptyStatement') continue;
    if (child.type === 'BlockStatement') {
      const nested = firstNonEmptyStatement(child);
      if (nested) return nested;
      continue;
    }
    return child;
  }
  return undefined;
}

function definitelyExits(statement: AnyNode): boolean {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'EmptyStatement':
      return false;
    case 'BlockStatement':
      return statement.body.some((child) => definitelyExits(child));
    case 'LabeledStatement':
      return definitelyExits(statement.body);
    case 'IfStatement': {
      // Literal-dead branches do not establish an exit. This small amount of
      // constant folding is what keeps `if (false) return` from laundering an
      // evidence guard into the continuation.
      if (statement.test.type === 'Literal' && typeof statement.test.value === 'boolean') {
        return statement.test.value
          ? definitelyExits(statement.consequent)
          : statement.alternate !== null && statement.alternate !== undefined && definitelyExits(statement.alternate);
      }
      return statement.alternate !== null && statement.alternate !== undefined
        && definitelyExits(statement.consequent)
        && definitelyExits(statement.alternate);
    }
    default:
      return false;
  }
}

function isFunctionNode(node: AnyNode): node is FunctionLikeNode {
  return node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression';
}

function collectFunctionNodes(program: Program): FunctionLikeNode[] {
  const functions: FunctionLikeNode[] = [];
  // Acorn nodes are plain objects whose property values are unknown-shaped
  // until validated. The typeof narrowing here is the real runtime guard —
  // no type assertion — and every enumerated value is re-validated by
  // isAstNode before the recursion trusts it as a node.
  const ownValues = (value: unknown): unknown[] => {
    if (typeof value !== 'object' || value === null) return [];
    return Object.values(value);
  };
  const isAstNode = (value: unknown): value is AnyNode => (
    typeof value === 'object'
    && value !== null
    && typeof (value as { type?: unknown }).type === 'string'
    && typeof (value as { start?: unknown }).start === 'number'
    && typeof (value as { end?: unknown }).end === 'number'
  );
  const visit = (node: AnyNode): void => {
    if (isFunctionNode(node)) functions.push(node);
    for (const value of ownValues(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          if (isAstNode(child)) visit(child);
        }
      } else if (isAstNode(value)) {
        visit(value);
      }
    }
  };
  visit(program);
  return functions;
}

function parseImplementation(source: string): Program | null {
  const baseOptions = {
    ecmaVersion: 'latest' as const,
    allowReturnOutsideFunction: true,
  };
  try {
    return parse(source, { ...baseOptions, sourceType: 'script' });
  } catch {
    try {
      return parse(source, { ...baseOptions, sourceType: 'module' });
    } catch {
      // Invalid RuleCode cannot activate through the real compiler/sandbox
      // path. The scanner remains total here; the compiler owns the syntax
      // error and this gate claims no evidence verdict it cannot substantiate.
      return null;
    }
  }
}

/**
 * Scan persisted RuleCode sources for PRI-1324 evidence-semantics
 * incompatibilities. Pure function — no I/O; callers own loading the code
 * from persistence.
 *
 * Scanning is conservative in the fail-closed direction: code whose target
 * dependence cannot be proven compatible may be flagged; every flag names a
 * defect class so the Owner can regenerate, migrate, or deactivate.
 */
export function scanEvidenceSemanticsCompatibility(
  rules: readonly EvidenceSemanticsRuleSource[],
): EvidenceSemanticsScanResult {
  const findings: EvidenceSemanticsFinding[] = [];
  const parseFailures: EvidenceSemanticsParseFailure[] = [];
  for (const rule of rules) {
    if (typeof rule.implementationCode !== 'string' || rule.implementationCode.length === 0) {
      continue;
    }
    const program = parseImplementation(rule.implementationCode);
    if (!program) {
      // Unparseable source is UNVERIFIED, never clean: the scanner can
      // substantiate no evidence verdict for it, and silent skipping made the
      // read model report such rules as scanned-and-compatible (rc-9).
      parseFailures.push({
        ...(rule.activationId !== undefined ? { activationId: rule.activationId } : {}),
        artifactId: rule.artifactId,
        ...(rule.ruleId !== undefined ? { ruleId: rule.ruleId } : {}),
        ...(rule.principleId !== undefined ? { principleId: rule.principleId } : {}),
      });
      continue;
    }
    const analyzer = new EvidenceAstAnalyzer(rule.requiresContextVersion !== 2);
    const result = analyzer.analyze(program);
    const classes: EvidenceSemanticsDefectClass[] = [];
    if (result.rawPath) classes.push('raw_normalized_path_comparison');
    if (result.paramsFallback) classes.push('params_summary_path_fallback');
    if (result.callIdentity) classes.push('call_identity_unverified');
    if (result.hiddenContext) classes.push('hidden_context_read');
    for (const defectClass of classes) {
      findings.push({
        ...(rule.activationId !== undefined ? { activationId: rule.activationId } : {}),
        artifactId: rule.artifactId,
        ...(rule.ruleId !== undefined ? { ruleId: rule.ruleId } : {}),
        ...(rule.principleId !== undefined ? { principleId: rule.principleId } : {}),
        defectClass,
        channel: 'code_tool_hook',
      });
    }
  }
  return { findings, parseFailures };
}

const DEFECT_CLASS_NEXT_ACTION: Record<EvidenceSemanticsDefectClass, string> = {
  raw_normalized_path_comparison:
    'regenerate the rule so same-target decisions require structured_path targetEvidence on BOTH current and historical rows, or deactivate it',
  params_summary_path_fallback:
    'regenerate the rule so target identity comes only from structured_path targetEvidence, never from paramsSummary path/command fallback text, or deactivate it',
  call_identity_unverified:
    'regenerate the rule so historical failure/write evidence is used only after callIdentityRelation === distinct_from_current, or deactivate it',
  hidden_context_read:
    'regenerate the rule with requiresContextVersion 2 and explicit case-level ruleContext, or remove the hidden input.context read',
};

const DEFECT_CLASS_ORDER: readonly EvidenceSemanticsDefectClass[] = [
  'raw_normalized_path_comparison',
  'params_summary_path_fallback',
  'call_identity_unverified',
  'hidden_context_read',
];

/** Human-readable remediation text shared by all consumers of the scanner. */
export function formatEvidenceSemanticsRemediation(findings: readonly EvidenceSemanticsFinding[]): string {
  const byRule = new Map<string, EvidenceSemanticsFinding[]>();
  const defectClasses = new Set<EvidenceSemanticsDefectClass>();
  for (const finding of findings) {
    defectClasses.add(finding.defectClass);
    const key = finding.ruleId ?? finding.artifactId;
    const list = byRule.get(key) ?? [];
    list.push(finding);
    byRule.set(key, list);
  }
  const lines = [...byRule.entries()].map(([rule, ruleFindings]) => {
    const [first] = ruleFindings;
    const activation = first?.activationId ? ` (activation ${first.activationId})` : '';
    const classes = [...new Set(ruleFindings.map((finding) => finding.defectClass))].join(', ');
    return `  - ${rule}${activation}: ${classes}`;
  });
  const nextActions = DEFECT_CLASS_ORDER
    .filter((defectClass) => defectClasses.has(defectClass))
    .map((defectClass) => `  - ${defectClass}: ${DEFECT_CLASS_NEXT_ACTION[defectClass]}`);
  return [
    'One or more rules contradict the PRI-1324 evidence semantics (raw path identity, paramsSummary fallback, unverified call identity, or hidden context reads).',
    'Affected rules:',
    ...lines,
    'Next:',
    ...nextActions,
  ].join('\n');
}

/** Structured next action for one defect class (rc-9 — every refusal carries one). */
export function evidenceSemanticsNextAction(defectClass: EvidenceSemanticsDefectClass): string {
  return DEFECT_CLASS_NEXT_ACTION[defectClass];
}
