/**
 * PRI-911A — identity writer 生产接线守卫（静态架构回归）。
 *
 * 本票把 `pi_artifacts.source_principle_id` 收紧为"canonical ledger UUID 或 NULL"。
 * 每个生产 EvaluatorRunner 都必须注入 ledgerIdentity。未注入时为了兼容
 * 旧调用者会只检查 UUID 形状而不验证账本成员，因此生产接线仍需全仓检查。
 * 已有 runner 行为测试验证身份遥测是否发出，事件注册由严格遥测门禁验证。
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__ → internalization → runtime → src → principles-core → packages
const packagesDir = path.resolve(here, '..', '..', '..', '..', '..');

/** Production sources only: no tests, no dist, no declaration output. */
function walkProductionTs(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '__tests__') continue;
    walkProductionTs(path.join(dir, entry.name), acc);
  }
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.endsWith('.d.ts')) continue;
    acc.push(path.join(dir, file));
  }
  return acc;
}

/**
 * Return the argument text of every `needle(` occurrence, matched by brace-pair
 * counting (the constructor calls in scope are plain object literals).
 */
function extractCallArguments(src: string, needle: string): { snippet: string; line: number }[] {
  const found: { snippet: string; line: number }[] = [];
  let from = 0;
  for (;;) {
    const at = src.indexOf(needle, from);
    if (at === -1) return found;
    const open = at + needle.length - 1;
    let depth = 0;
    let end = -1;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) return found; // unbalanced — fail closed via the assertion below
    found.push({
      snippet: src.slice(open + 1, end),
      line: src.slice(0, at).split('\n').length,
    });
    from = end;
  }
}

/** Body of `name( … )`, matched by brace-pair counting from the first `{`. */
function extractFunctionBody(src: string, name: string): string {
  const at = src.indexOf(name);
  expect(at, `${name} must exist`).toBeGreaterThanOrEqual(0);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced braces after ${name}`);
}

describe('PRI-911A: identity writer production wiring guards', () => {
  it('the sanctioned deps factory injects ledgerIdentity (G1 authority)', () => {
    const src = fs.readFileSync(
      path.join(packagesDir, 'pd-cli', 'src', 'services', 'rulehost-pipeline-runner.ts'), 'utf-8');
    expect(extractFunctionBody(src, 'export function createEvaluatorRunnerDeps'))
      .toContain('ledgerIdentity');
  });

  it('every production EvaluatorRunner construction injects ledgerIdentity (G1)', () => {
    const sites: { rel: string; line: number }[] = [];
    for (const pkg of ['principles-core', 'host-runtime', 'pd-cli', 'openclaw-plugin']) {
      const srcDir = path.join(packagesDir, pkg, 'src');
      if (!fs.existsSync(srcDir)) continue;
      for (const file of walkProductionTs(srcDir)) {
        for (const call of extractCallArguments(fs.readFileSync(file, 'utf-8'), 'new EvaluatorRunner(')) {
          sites.push({ rel: path.relative(packagesDir, file), line: call.line });
          // A site is wired when it either states `ledgerIdentity` inline or goes
          // through the factory asserted above; a bare `deps` variable fails closed
          // so new call sites cannot silently downgrade to the shape-only gate.
          const wired = call.snippet.includes('ledgerIdentity')
            || call.snippet.includes('createEvaluatorRunnerDeps(');
          expect(
            wired,
            `${path.relative(packagesDir, file)}:${call.line} constructs EvaluatorRunner without `
            + '`ledgerIdentity` and without the sanctioned `createEvaluatorRunnerDeps` factory — '
            + 'that site would only gate the UUID shape, not ledger membership.',
          ).toBe(true);
        }
      }
    }
    // Non-vacuity: the two known production sites must still be found.
    // (PRI-1293 Phase 2B moved the run-once construction into the shared
    // executor — the surviving sites are the executor in host-runtime's
    // internalization-consumer-cycle.ts and the sanctioned CLI factory in
    // rulehost-pipeline-runner.ts.)
    expect(sites.length).toBeGreaterThanOrEqual(2);
  });
});
