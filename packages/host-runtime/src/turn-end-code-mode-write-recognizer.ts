/**
 * Loose OpenClaw Code Mode write/edit recognition for turn_end evidence.
 *
 * Unlike the single-write production-route recognizer, this intentionally does
 * not require the whole helper program to be side-effect free. turn_end runs
 * after execution, so the conservative question is whether any direct
 * identifier call write(...) or edit(...) occurred anywhere in the program.
 */
import { parse } from 'acorn';

const MAX_CODE_BYTES = 32 * 1024;

type Ast = { type: string; [key: string]: unknown };

interface RecognizedWrite {
  readonly kind: 'write' | 'edit';
  readonly path?: string;
  readonly targetProven: boolean;
}

interface Recognition {
  readonly status: 'complete' | 'incomplete';
  readonly writes: readonly RecognizedWrite[];
  readonly reason?: string;
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function ast(value: unknown): Ast | null {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
    ? value as Ast
    : null;
}

function keyName(key: unknown): string | null {
  const node = ast(key);
  if (node === null) return null;
  if (node.type === 'Identifier') return typeof node.name === 'string' ? node.name : null;
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  return null;
}

function literalPath(call: Ast): string | undefined {
  if (!Array.isArray(call.arguments) || call.arguments.length === 0) return undefined;
  const object = ast(call.arguments[0]);
  if (object?.type !== 'ObjectExpression' || !Array.isArray(object.properties)) return undefined;
  let found: string | undefined;
  let ambiguous = false;
  for (const item of object.properties) {
    const property = ast(item);
    if (property?.type !== 'Property' || keyName(property.key) !== 'path') continue;
    const value = ast(property.value);
    const literal = value?.type === 'Literal' && typeof value.value === 'string' ? value.value : undefined;
    if (found !== undefined || literal === undefined) ambiguous = true;
    else found = literal;
  }
  return ambiguous ? undefined : found;
}

function visit(value: unknown, writes: RecognizedWrite[]): void {
  const node = ast(value);
  if (node === null) {
    if (Array.isArray(value)) for (const item of value) visit(item, writes);
    return;
  }
  if (node.type === 'CallExpression') {
    const callee = ast(node.callee);
    if (callee?.type === 'Identifier' && (callee.name === 'write' || callee.name === 'edit')) {
      const path = literalPath(node);
      writes.push({
        kind: callee.name,
        ...(path === undefined ? {} : { path }),
        targetProven: path !== undefined,
      });
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const child: unknown = node[key];
    if (Array.isArray(child)) for (const item of child) visit(item, writes);
    else visit(child, writes);
  }
}

/** Recognize direct helper write/edit calls anywhere in a Code Mode JavaScript program. */
export function recognizeCodeModeWriteCalls(code: unknown): Recognition {
  if (typeof code !== 'string' || code.length === 0) {
    return { status: 'complete', writes: [] };
  }
  if (utf8Length(code) > MAX_CODE_BYTES) {
    return { status: 'incomplete', writes: [], reason: 'size_limit_exceeded' };
  }
  let program: unknown;
  try {
    program = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch {
    try {
      program = parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
      });
    } catch {
      return { status: 'incomplete', writes: [], reason: 'parse_failed' };
    }
  }
  const writes: RecognizedWrite[] = [];
  visit(program, writes);
  return { status: 'complete', writes };
}
