import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import type { Node, Statement } from '@babel/types';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER_FILE = path.join(PACKAGE_ROOT, 'src', 'installers', 'workbuddy-host-installer.ts');
const WORKBUDDY_MODULE_DIR = path.join(PACKAGE_ROOT, 'src', 'installers', 'workbuddy');
const MAX_MODULE_LINES = 850;

const EXPECTED_PUBLIC_EXPORTS = [
  ['WORKBUDDY_PLUGIN_NAME', 'value'],
  ['WORKBUDDY_MARKETPLACE_NAME', 'value'],
  ['WORKBUDDY_PLUGIN_KEY', 'value'],
  ['WORKBUDDY_ENGINE_RELATIVE', 'value'],
  ['WorkbuddyCommandResult', 'type'],
  ['WorkbuddyCommandOptions', 'type'],
  ['WorkbuddyHostInstallerDeps', 'type'],
  ['WorkbuddyPaths', 'type'],
  ['resolveWorkbuddyPaths', 'value'],
  ['workbuddyEngineCandidateRoots', 'value'],
  ['resolveWorkbuddyEnginePath', 'value'],
  ['JsonFileRead', 'type'],
  ['readHostJsonFile', 'value'],
  ['writeHostJsonFileProtected', 'value'],
  ['WorkbuddyPluginPayload', 'type'],
  ['findWorkbuddyPluginPayload', 'value'],
  ['mergeWorkbuddyIntoInstallManifest', 'value'],
  ['FlagOverrideResult', 'type'],
  ['ensureWorkbuddyGovernanceEnabled', 'value'],
  ['readWorkbuddyPluginState', 'value'],
  ['readWorkbuddyHostState', 'value'],
  ['describeGovernanceDefaults', 'value'],
  ['setWorkbuddyFeatureFlag', 'value'],
  ['setWorkbuddyGovernanceFlag', 'value'],
  ['readWorkbuddyGovernanceFlagOverride', 'value'],
  ['WorkbuddyDetectDetails', 'type'],
  ['WorkbuddyEarlyPreflightDeps', 'type'],
  ['WorkbuddyEarlyPreflight', 'type'],
  ['runWorkbuddyEarlyPreflight', 'value'],
  ['WorkBuddyHostInstaller', 'value'],
].map(([name, kind]) => `${name}:${kind}`).sort();

function lineCount(text: string): number {
  const lines = text.split(/\r?\n/);
  return lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

function installerModuleFiles(): string[] {
  const submodules = fs.readdirSync(WORKBUDDY_MODULE_DIR)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => path.join(WORKBUDDY_MODULE_DIR, name));
  return [INSTALLER_FILE, ...submodules].map((file) => path.normalize(file)).sort();
}

function parseTypeScriptModule(fileName: string, text: string) {
  return parse(text, {
    sourceType: 'module',
    plugins: ['typescript'],
    errorRecovery: false,
    sourceFilename: fileName,
  });
}

function isBabelNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function walkBabelNode(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (isBabelNode(child)) walkBabelNode(child, visit);
    } else if (isBabelNode(value)) {
      walkBabelNode(value, visit);
    }
  }
}

function moduleSpecifiersFromSource(fileName: string, text: string): string[] {
  const ast = parseTypeScriptModule(fileName, text);
  const specifiers: string[] = [];
  for (const statement of ast.program.body) {
    if (
      (statement.type === 'ImportDeclaration' || statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration') &&
      statement.source !== null &&
      statement.source !== undefined
    ) {
      specifiers.push(statement.source.value);
    }
  }
  walkBabelNode(ast.program, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Import') return;
    const firstArgument = node.arguments[0];
    if (firstArgument?.type === 'StringLiteral') specifiers.push(firstArgument.value);
  });
  return specifiers;
}

function localModuleEdges(files: string[]): Map<string, string[]> {
  const fileSet = new Set(files.map((file) => path.normalize(file)));
  const edges = new Map<string, string[]>();
  for (const file of files) {
    const targets: string[] = [];
    for (const specifier of moduleSpecifiersFromSource(file, fs.readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) continue;
      const withoutExtension = specifier.endsWith('.js') ? specifier.slice(0, -3) + '.ts' : specifier;
      const resolved = path.normalize(path.resolve(path.dirname(file), withoutExtension));
      if (fileSet.has(resolved) && resolved !== file) targets.push(resolved);
    }
    edges.set(file, [...new Set(targets)].sort());
  }
  return edges;
}

function findCycles(edges: Map<string, string[]>): string[][] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycles: string[][] = [];
  const visit = (node: string, stack: string[]): void => {
    if (visiting.has(node)) {
      const start = stack.indexOf(node);
      cycles.push([...stack.slice(start), node].map((file) => path.basename(file)));
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const target of edges.get(node) ?? []) visit(target, [...stack, node]);
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of edges.keys()) visit(node, []);
  return cycles;
}

function exportedDeclarationNames(statement: Statement): Array<[string, 'type' | 'value']> {
  if (statement.type !== 'ExportNamedDeclaration' || statement.declaration === null || statement.declaration === undefined) return [];
  const declaration = statement.declaration;
  if (declaration.type === 'VariableDeclaration') {
    return declaration.declarations.map((entry) => {
      if (entry.id.type !== 'Identifier') throw new Error('Destructuring exports cannot be exactly inventoried by this guard');
      return [entry.id.name, 'value'] as [string, 'type' | 'value'];
    });
  }
  if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
    if (declaration.id === null || declaration.id === undefined) throw new Error('Anonymous export declarations cannot be exactly inventoried');
    return [[declaration.id.name, 'value']];
  }
  if (declaration.type === 'TSInterfaceDeclaration' || declaration.type === 'TSTypeAliasDeclaration' || declaration.type === 'TSEnumDeclaration') {
    return [[declaration.id.name, 'type']];
  }
  throw new Error('Unsupported export declaration kind: ' + declaration.type);
}

function publicExportsFromShell(text: string): string[] {
  const ast = parseTypeScriptModule(INSTALLER_FILE, text);
  const names = new Set<string>();
  for (const statement of ast.program.body) {
    if (statement.type === 'ExportNamedDeclaration') {
      for (const [name, kind] of exportedDeclarationNames(statement)) names.add(name + ':' + kind);
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ExportSpecifier' || specifier.type === 'ExportNamespaceSpecifier') {
          const exported = specifier.exported;
          const name = exported.type === 'Identifier' ? exported.name : exported.value;
          const kind = (specifier.type === 'ExportSpecifier' && specifier.exportKind === 'type') || statement.exportKind === 'type' ? 'type' : 'value';
          names.add(name + ':' + kind);
        } else {
          throw new Error('Unsupported export specifier kind: ' + specifier.type);
        }
      }
      continue;
    }
    if (statement.type === 'ExportAllDeclaration') throw new Error('export * is not allowed in the pinned shell surface');
    if (statement.type === 'ExportDefaultDeclaration') throw new Error('default exports are not allowed in the pinned shell surface');
  }
  return [...names].sort();
}

describe('WorkBuddy installer module graph', () => {
  it('keeps the orchestration shell and every workbuddy submodule at or below 850 lines', () => {
    const violations: string[] = [];
    for (const file of installerModuleFiles()) {
      const count = lineCount(fs.readFileSync(file, 'utf8'));
      if (count > MAX_MODULE_LINES) violations.push(`${path.basename(file)}: ${count} lines`);
    }
    expect(violations, `files over ${MAX_MODULE_LINES} lines`).toEqual([]);
  });

  it('keeps local installer-module dependencies acyclic', () => {
    const cycles = findCycles(localModuleEdges(installerModuleFiles()));
    expect(cycles, `dependency cycles: ${cycles.map((cycle) => cycle.join(' -> ')).join('; ')}`).toEqual([]);
  });

  it('extracts dependency edges and export names through the TypeScript parser', () => {
    const edgeSource = [
      "// import './commented.js';",
      "import /* dependency */ './static.js';",
      "export { value } from './reexport.js';",
      "export const load = () => import('./dynamic.js');",
    ].join('\n');
    expect(moduleSpecifiersFromSource('fixture.ts', edgeSource).sort()).toEqual([
      './dynamic.js',
      './reexport.js',
      './static.js',
    ]);
    expect(() => publicExportsFromShell('export default class Extra {}\n')).toThrow('default exports');
    expect(() => publicExportsFromShell("export * from './workbuddy/registration-ops.js';\n")).toThrow('export *');
  });

  it('preserves the original 30-symbol public export surface of workbuddy-host-installer.ts', () => {
    const actual = publicExportsFromShell(fs.readFileSync(INSTALLER_FILE, 'utf8'));
    expect(actual).toEqual(EXPECTED_PUBLIC_EXPORTS);
  });
});
