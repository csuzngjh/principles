import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER_FILE = path.join(PACKAGE_ROOT, 'src', 'installers', 'workbuddy-host-installer.ts');
const WORKBUDDY_MODULE_DIR = path.join(PACKAGE_ROOT, 'src', 'installers', 'workbuddy');
const MAX_MODULE_LINES = 850;

const EXPECTED_PUBLIC_EXPORTS = [
  'WORKBUDDY_PLUGIN_NAME',
  'WORKBUDDY_MARKETPLACE_NAME',
  'WORKBUDDY_PLUGIN_KEY',
  'WORKBUDDY_ENGINE_RELATIVE',
  'WorkbuddyCommandResult',
  'WorkbuddyCommandOptions',
  'WorkbuddyHostInstallerDeps',
  'WorkbuddyPaths',
  'resolveWorkbuddyPaths',
  'workbuddyEngineCandidateRoots',
  'resolveWorkbuddyEnginePath',
  'JsonFileRead',
  'readHostJsonFile',
  'writeHostJsonFileProtected',
  'WorkbuddyPluginPayload',
  'findWorkbuddyPluginPayload',
  'mergeWorkbuddyIntoInstallManifest',
  'FlagOverrideResult',
  'ensureWorkbuddyGovernanceEnabled',
  'readWorkbuddyPluginState',
  'readWorkbuddyHostState',
  'describeGovernanceDefaults',
  'setWorkbuddyFeatureFlag',
  'setWorkbuddyGovernanceFlag',
  'readWorkbuddyGovernanceFlagOverride',
  'WorkbuddyDetectDetails',
  'WorkbuddyEarlyPreflightDeps',
  'WorkbuddyEarlyPreflight',
  'runWorkbuddyEarlyPreflight',
  'WorkBuddyHostInstaller',
].sort();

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

function localModuleEdges(files: string[]): Map<string, string[]> {
  const fileSet = new Set(files.map((file) => path.normalize(file)));
  const edges = new Map<string, string[]>();
  const importPattern = /(?:import|export)\s+(?:type\s+)?(?:[\w*{},\s]+\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const targets: string[] = [];
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1];
      if (typeof specifier !== 'string') continue;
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

function publicExportsFromShell(text: string): string[] {
  const names: string[] = [];
  const listExportPattern = /export\s+(?:type\s+)?\{([\s\S]*?)\}(?:\s+from\s+['"][^'"]+['"])?/g;
  for (const match of text.matchAll(listExportPattern)) {
    const exportList = match[1];
    if (typeof exportList !== 'string') continue;
    for (const entry of exportList.split(',')) {
      const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
      if (name !== undefined && name.length > 0) names.push(name);
    }
  }
  const declarationExportPattern = /export\s+(?:declare\s+)?(?:abstract\s+)?(?:class|function|const|let|var|interface|type)\s+([A-Za-z0-9_]+)/g;
  for (const match of text.matchAll(declarationExportPattern)) {
    const declarationName = match[1];
    if (typeof declarationName === 'string' && declarationName.length > 0) names.push(declarationName);
  }
  return [...new Set(names)].sort();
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

  it('preserves the original 30-symbol public export surface of workbuddy-host-installer.ts', () => {
    const actual = publicExportsFromShell(fs.readFileSync(INSTALLER_FILE, 'utf8'));
    expect(actual).toEqual(EXPECTED_PUBLIC_EXPORTS);
  });
});
