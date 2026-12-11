/**
 * Conservative OpenClaw Code Mode write-shape analysis.
 *
 * Code Mode presents JavaScript helper programs through the outer `exec` tool.
 * Arbitrary JavaScript is an execute action. This module recognises only a
 * small side-effect-free subset whose sole mutation is one literal write helper
 * call. Everything unrecognised remains execute/unproven; recognition never
 * bypasses policy evaluation.
 */
import { parse } from 'acorn';

const MAX_CODE_BYTES = 32 * 1024;
const EFFECTLESS_HELPERS = new Set(['write', 'read', 'json']);
const SAFE_GLOBALS = new Set(['undefined', 'NaN', 'Infinity']);
const RESERVED_BINDINGS = new Set(['write', 'read', 'json', 'JSON', ...SAFE_GLOBALS]);

type Ast = { type: string; [key: string]: unknown };

type Analysis = { ok: true; path: string } | { ok: false };

interface AnalyzerState {
  readonly writeCalls: Ast[];
  readonly scope: Set<string>;
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function asAst(value: unknown): Ast | null {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
    ? value as Ast
    : null;
}

function keyName(key: unknown): string | null {
  const node = asAst(key);
  if (node === null) return null;
  if (node.type === 'Identifier') return typeof node.name === 'string' ? node.name : null;
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  return null;
}

function calleeName(callee: unknown): string | null {
  const node = asAst(callee);
  if (node === null) return null;
  if (node.type === 'Identifier') return typeof node.name === 'string' ? node.name : null;
  if (node.type !== 'MemberExpression' || node.computed === true || node.optional === true) return null;
  const object = asAst(node.object);
  const property = asAst(node.property);
  return object?.type === 'Identifier' && object.name === 'JSON'
    && property?.type === 'Identifier' && property.name === 'stringify'
    ? 'JSON.stringify'
    : null;
}

function validIdentifier(node: Ast, state: AnalyzerState): boolean {
  return typeof node.name === 'string' && (state.scope.has(node.name) || SAFE_GLOBALS.has(node.name));
}

function validExpression(node: Ast, state: AnalyzerState): boolean {
  switch (node.type) {
    case 'Literal':
      return true;
    case 'Identifier':
      return validIdentifier(node, state);
    case 'ArrayExpression':
      return Array.isArray(node.elements) && node.elements.every((item) => item === null || (asAst(item) !== null && validExpression(asAst(item) as Ast, state)));
    case 'ObjectExpression':
      return Array.isArray(node.properties) && node.properties.every((item) => {
        const property = asAst(item);
        if (property === null || property.type !== 'Property') return false;
        if (property.computed === true || property.method === true || property.kind !== 'init') return false;
        const name = keyName(property.key);
        if (name === null || name === '__proto__') return false;
        const value = asAst(property.value);
        return value !== null && validExpression(value, state);
      });
    case 'AwaitExpression': {
      const argument = asAst(node.argument);
      return argument !== null && validExpression(argument, state);
    }
    case 'UnaryExpression': {
      if (node.operator === 'delete' || node.operator === 'void' || node.operator === 'typeof') return false;
      const argument = asAst(node.argument);
      return argument !== null && validExpression(argument, state);
    }
    case 'BinaryExpression':
    case 'LogicalExpression': {
      if (node.operator === '|' || node.operator === '>>' || node.operator === '>>>') return false;
      const left = asAst(node.left);
      const right = asAst(node.right);
      return left !== null && right !== null && validExpression(left, state) && validExpression(right, state);
    }
    case 'TemplateLiteral':
      return Array.isArray(node.expressions) && node.expressions.length === 0
        && Array.isArray(node.quasis) && node.quasis.every((quasi) => asAst(quasi)?.type === 'TemplateElement');
    case 'CallExpression': {
      if (node.optional === true) return false;
      const name = calleeName(node.callee);
      if (name === null || (name !== 'JSON.stringify' && !EFFECTLESS_HELPERS.has(name))) return false;
      if (!Array.isArray(node.arguments)) return false;
      if (name === 'write') state.writeCalls.push(node);
      return node.arguments.every((arg) => {
        const expression = asAst(arg);
        return expression !== null && validExpression(expression, state);
      });
    }
    default:
      return false;
  }
}

function validVariableDeclaration(node: Ast, state: AnalyzerState): boolean {
  if (node.kind !== 'const' || !Array.isArray(node.declarations)) return false;
  for (const item of node.declarations) {
    const declaration = asAst(item);
    if (declaration === null || declaration.type !== 'VariableDeclarator') return false;
    const id = asAst(declaration.id);
    const init = asAst(declaration.init);
    if (id?.type !== 'Identifier' || typeof id.name !== 'string' || RESERVED_BINDINGS.has(id.name) || state.scope.has(id.name)) return false;
    if (init === null || !validExpression(init, state)) return false;
    state.scope.add(id.name);
  }
  return true;
}

function validStatement(node: Ast, state: AnalyzerState): boolean {
  switch (node.type) {
    case 'VariableDeclaration':
      return validVariableDeclaration(node, state);
    case 'ExpressionStatement': {
      const expression = asAst(node.expression);
      return expression !== null && validExpression(expression, state);
    }
    case 'ReturnStatement': {
      const argument = asAst(node.argument);
      return node.argument == null || (argument !== null && validExpression(argument, state));
    }
    default:
      return false;
  }
}

function literalWritePath(call: Ast): string | null {
  if (!Array.isArray(call.arguments) || call.arguments.length !== 1) return null;
  const object = asAst(call.arguments[0]);
  if (object?.type !== 'ObjectExpression' || !Array.isArray(object.properties)) return null;
  let target: string | null = null;
  for (const item of object.properties) {
    const property = asAst(item);
    if (property === null || property.type !== 'Property') return null;
    const name = keyName(property.key);
    if (name !== 'path' && name !== 'file_path') continue;
    if (target !== null) return null;
    const value = asAst(property.value);
    if (value?.type !== 'Literal' || typeof value.value !== 'string' || value.value.length === 0 || value.value.includes('\0')) return null;
    target = value.value;
  }
  return target;
}

/** Returns the one literal write target only when the whole program is in the accepted effectless subset. */
export function analyzeCodeModeSingleWrite(code: unknown): Analysis {
  if (typeof code !== 'string' || code.length === 0 || utf8Length(code) > MAX_CODE_BYTES) return { ok: false };
  let program: Ast;
  try {
    program = parse(code, {
      ecmaVersion: 2022,
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    }) as unknown as Ast;
  } catch {
    return { ok: false };
  }
  if (program.type !== 'Program' || !Array.isArray(program.body)) return { ok: false };
  const state: AnalyzerState = { writeCalls: [], scope: new Set() };
  for (const item of program.body) {
    const statement = asAst(item);
    if (statement === null || !validStatement(statement, state)) return { ok: false };
  }
  if (state.writeCalls.length !== 1) return { ok: false };
  const target = literalWritePath(state.writeCalls[0] as Ast);
  return target === null ? { ok: false } : { ok: true, path: target };
}
