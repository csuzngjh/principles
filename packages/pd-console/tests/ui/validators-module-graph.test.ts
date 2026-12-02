/**
 * Structural guard for the validators split.
 *
 * `src/ui/utils/validators.ts` is a thin barrel over one module per business
 * domain in `src/ui/utils/validators/`. Two invariants keep that safe in the
 * browser bundle, and neither is protected by tsc or ESLint today:
 *
 * 1. No domain module imports the barrel. The barrel imports every domain
 *    module, so a submodule importing `../validators.js` closes a cycle and
 *    leaves module initialization order to TDZ luck.
 * 2. The domain-module import graph is acyclic (same reason).
 *
 * Source scanning is the right tool here: the property under test IS the
 * module graph, not runtime behavior.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // packages/pd-console/tests/ui
const UTILS_DIR = join(HERE, '..', '..', 'src', 'ui', 'utils');
const MODULE_DIR = join(UTILS_DIR, 'validators');
const BARREL = join(UTILS_DIR, 'validators.ts');

type Graph = Record<string, string[]>;

/** Relative import specifiers of a source file (static `from '…'` and dynamic `import('…')`). */
function relativeSpecifiers(file: string): string[] {
  const text = readFileSync(file, 'utf-8');
  const specs: string[] = [];
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    if (spec !== undefined && spec.startsWith('.')) specs.push(spec);
  }
  return specs;
}

/** Domain graph: node = module file name, edge = relative import of another module in validators/. */
function domainGraph(dir: string): { graph: Graph; barrelImports: string[] } {
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts')).sort();
  const graph: Graph = {};
  const barrelImports: string[] = [];
  for (const name of files) {
    const edges: string[] = [];
    for (const spec of relativeSpecifiers(join(dir, name))) {
      if (spec === '../validators.js') barrelImports.push(name);
      const sibling = spec.match(/^\.\/([a-z-]+)\.js$/)?.[1];
      if (sibling !== undefined) edges.push(`${sibling}.ts`);
    }
    graph[name] = edges;
  }
  return { graph, barrelImports };
}

/** Returns one cycle as `[a, b, …, a]`, or null when the graph is acyclic. */
function findCycle(graph: Graph): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const walk = (node: string): string[] | null => {
    if (state.get(node) === 2) return null;
    if (state.get(node) === 1) return [...stack.slice(stack.indexOf(node)), node];
    state.set(node, 1);
    stack.push(node);
    for (const next of graph[node] ?? []) {
      const cycle = walk(next);
      if (cycle !== null) return cycle;
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };
  for (const node of Object.keys(graph)) {
    const cycle = walk(node);
    if (cycle !== null) return cycle;
  }
  return null;
}

describe('validators module graph (structural split guard)', () => {
  const { graph, barrelImports } = domainGraph(MODULE_DIR);
  const modules = Object.keys(graph);

  it('has domain modules to check', () => {
    expect(modules.length).toBeGreaterThan(1);
  });

  it('no domain module imports the barrel (would close a cycle)', () => {
    expect(barrelImports).toEqual([]);
  });

  it('domain-module imports are acyclic', () => {
    expect(findCycle(graph)).toBeNull();
  });

  it('the barrel stays thin: only re-exports, no imports or declarations of its own', () => {
    const statements = readFileSync(BARREL, 'utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0 && !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*'));
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^(export \{|export type \{|\}|  [A-Za-z0-9_]+,$)/);
    }
  });

  it('every domain module is reachable from the barrel', () => {
    const barrelText = readFileSync(BARREL, 'utf-8');
    const reexported = new Set([...barrelText.matchAll(/from '\.\/validators\/([a-z-]+)\.js';/g)].map((m) => `${m[1]}.ts`));
    for (const name of modules) expect(reexported, `${name} is not re-exported by the barrel`).toContain(name);
  });

  // Negative controls: the detectors above must be able to fail.
  it('cycle detector reports a cycle (self-loop injected into the real graph)', () => {
    const first = modules[0];
    if (first === undefined) throw new Error('no domain modules');
    const injected: Graph = { ...graph, [first]: [...(graph[first] ?? []), first] };
    expect(findCycle(injected)).toEqual([first, first]);
  });

  it('cycle detector reports a two-node cycle', () => {
    expect(findCycle({ 'a.ts': ['b.ts'], 'b.ts': ['a.ts'] })).toEqual(['a.ts', 'b.ts', 'a.ts']);
    expect(findCycle({ 'a.ts': ['b.ts'], 'b.ts': [] })).toBeNull();
  });
});
