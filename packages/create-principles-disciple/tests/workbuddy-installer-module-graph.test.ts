import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createScanner, LanguageVariant, SyntaxKind } = require('typescript/ast') as {
  createScanner(skipTrivia: boolean, languageVariant: number, text: string): {
    scan(): number;
    reScanSlashToken(): number;
    reScanTemplateToken(isTaggedTemplate: boolean): number;
    getTokenText(): string;
    getTokenValue(): string;
  };
  LanguageVariant: { Standard: number };
  SyntaxKind: Record<string, number>;
};

function K(name: string): number {
  const kind = SyntaxKind[name];
  if (kind === undefined) throw new Error(`typescript/ast does not expose SyntaxKind.${name}`);
  return kind;
}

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
  ['WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS', 'value'],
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

interface LexedToken {
  kind: number;
  text: string;
  value: string;
}

const REGEX_PREFIX_KINDS = new Set<number>([
  K('OpenParenToken'),
  K('OpenBracketToken'),
  K('OpenBraceToken'),
  K('CommaToken'),
  K('SemicolonToken'),
  K('ColonToken'),
  K('QuestionToken'),
  K('EqualsToken'),
  K('EqualsGreaterThanToken'),
  K('ExclamationToken'),
  K('TildeToken'),
  K('PlusToken'),
  K('MinusToken'),
  K('AsteriskToken'),
  K('AsteriskAsteriskToken'),
  K('SlashToken'),
  K('PercentToken'),
  K('AmpersandToken'),
  K('AmpersandAmpersandToken'),
  K('BarToken'),
  K('BarBarToken'),
  K('CaretToken'),
  K('QuestionQuestionToken'),
  K('EqualsEqualsToken'),
  K('EqualsEqualsEqualsToken'),
  K('ExclamationEqualsToken'),
  K('ExclamationEqualsEqualsToken'),
  K('LessThanToken'),
  K('GreaterThanToken'),
  K('LessThanEqualsToken'),
  K('GreaterThanEqualsToken'),
  K('LessThanLessThanToken'),
  K('GreaterThanGreaterThanToken'),
  K('GreaterThanGreaterThanGreaterThanToken'),
  K('PlusEqualsToken'),
  K('MinusEqualsToken'),
  K('AsteriskEqualsToken'),
  K('AsteriskAsteriskEqualsToken'),
  K('SlashEqualsToken'),
  K('PercentEqualsToken'),
  K('AmpersandEqualsToken'),
  K('BarEqualsToken'),
  K('CaretEqualsToken'),
  K('LessThanLessThanEqualsToken'),
  K('GreaterThanGreaterThanEqualsToken'),
  K('GreaterThanGreaterThanGreaterThanEqualsToken'),
  K('AmpersandAmpersandEqualsToken'),
  K('BarBarEqualsToken'),
  K('QuestionQuestionEqualsToken'),
  K('ReturnKeyword'),
  K('ThrowKeyword'),
  K('CaseKeyword'),
  K('TypeOfKeyword'),
  K('AwaitKeyword'),
  K('YieldKeyword'),
  K('DeleteKeyword'),
  K('VoidKeyword'),
  K('InKeyword'),
  K('InstanceOfKeyword'),
  K('NewKeyword'),
  K('ElseKeyword'),
  K('DoKeyword'),
  K('OfKeyword'),
]);

function canStartRegularExpression(token: LexedToken | undefined): boolean {
  return token === undefined || REGEX_PREFIX_KINDS.has(token.kind);
}

function lexTypeScriptModule(text: string): LexedToken[] {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  const tokens: LexedToken[] = [];
  const templateExpressionBraceDepths: number[] = [];
  while (true) {
    let kind = scanner.scan();
    const previous = tokens[tokens.length - 1];
    if ((kind === K('SlashToken') || kind === K('SlashEqualsToken')) && canStartRegularExpression(previous)) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === K('TemplateHead')) {
      templateExpressionBraceDepths.push(0);
    } else if (kind === K('OpenBraceToken') && templateExpressionBraceDepths.length > 0) {
      const depthIndex = templateExpressionBraceDepths.length - 1;
      templateExpressionBraceDepths[depthIndex] = (templateExpressionBraceDepths[depthIndex] ?? 0) + 1;
    } else if (kind === K('CloseBraceToken') && templateExpressionBraceDepths.length > 0) {
      const depthIndex = templateExpressionBraceDepths.length - 1;
      if (templateExpressionBraceDepths[depthIndex] === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === K('TemplateTail')) templateExpressionBraceDepths.pop();
      } else {
        templateExpressionBraceDepths[depthIndex] = (templateExpressionBraceDepths[depthIndex] ?? 0) - 1;
      }
    }
    tokens.push({ kind, text: scanner.getTokenText(), value: scanner.getTokenValue() });
    if (kind === K('EndOfFile')) break;
    if (tokens.length > 100_000) throw new Error('TypeScript lexer did not reach end of file');
  }
  return tokens;
}

function isStringLiteral(token: LexedToken | undefined): token is LexedToken {
  return token?.kind === K('StringLiteral');
}

function moduleSpecifiersFromSource(_fileName: string, text: string): string[] {
  const tokens = lexTypeScriptModule(text);
  const specifiers: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind === K('ImportKeyword')) {
      if (tokens[index - 1]?.kind === K('DotToken')) continue;
      if (tokens[index + 1]?.kind === K('OpenParenToken')) {
        const argument = tokens[index + 2];
        if (isStringLiteral(argument)) specifiers.push(argument.value);
        continue;
      }
      const immediate = tokens[index + 1];
      if (isStringLiteral(immediate)) {
        specifiers.push(immediate.value);
        continue;
      }
      for (let cursor = index + 1; cursor < tokens.length && tokens[cursor]?.kind !== K('SemicolonToken') && tokens[cursor]?.kind !== K('EndOfFile'); cursor += 1) {
        if (tokens[cursor]?.kind === K('FromKeyword') && isStringLiteral(tokens[cursor + 1])) {
          specifiers.push((tokens[cursor + 1] as LexedToken).value);
          break;
        }
      }
    }
    if (token?.kind === K('ExportKeyword')) {
      for (let cursor = index + 1; cursor < tokens.length && tokens[cursor]?.kind !== K('SemicolonToken') && tokens[cursor]?.kind !== K('EndOfFile'); cursor += 1) {
        if (tokens[cursor]?.kind === K('FromKeyword') && isStringLiteral(tokens[cursor + 1])) {
          specifiers.push((tokens[cursor + 1] as LexedToken).value);
          break;
        }
      }
    }
  }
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

function exportedName(token: LexedToken | undefined): string {
  if (token === undefined) throw new Error('Missing export name');
  if (token.kind === K('Identifier') || token.kind === K('StringLiteral')) {
    return token.kind === K('StringLiteral') ? token.value : token.text;
  }
  throw new Error(`Unsupported export name token: ${token.text}`);
}

function parseExportList(tokens: LexedToken[], openBraceIndex: number, statementIsTypeOnly: boolean): Array<[string, 'type' | 'value']> {
  const entries: Array<[string, 'type' | 'value']> = [];
  let entry: LexedToken[] = [];
  const finishEntry = (): void => {
    if (entry.length === 0) return;
    let cursor = 0;
    let kind: 'type' | 'value' = statementIsTypeOnly ? 'type' : 'value';
    if (entry[cursor]?.kind === K('TypeKeyword')) {
      kind = 'type';
      cursor += 1;
    }
    let exported = entry[cursor];
    for (let index = cursor; index < entry.length; index += 1) {
      if (entry[index]?.kind === K('AsKeyword')) exported = entry[index + 1];
    }
    entries.push([exportedName(exported), kind]);
    entry = [];
  };
  for (let index = openBraceIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) break;
    if (token.kind === K('CloseBraceToken')) {
      finishEntry();
      return entries;
    }
    if (token.kind === K('CommaToken')) {
      finishEntry();
    } else {
      entry.push(token);
    }
  }
  throw new Error('Unterminated export list');
}

function directExportNames(tokens: LexedToken[], exportIndex: number): Array<[string, 'type' | 'value']> {
  let cursor = exportIndex + 1;
  while (
    tokens[cursor]?.kind === K('DeclareKeyword') ||
    tokens[cursor]?.kind === K('AbstractKeyword') ||
    tokens[cursor]?.kind === K('AsyncKeyword')
  ) {
    cursor += 1;
  }
  const keyword = tokens[cursor];
  if (keyword === undefined) return [];
  if (keyword.kind === K('ClassKeyword') || keyword.kind === K('FunctionKeyword')) {
    const nameToken = tokens.slice(cursor + 1).find((token) => token.kind === K('Identifier'));
    if (nameToken === undefined) throw new Error('Anonymous export declarations cannot be exactly inventoried');
    return [[nameToken.text, 'value']];
  }
  if (
    keyword.kind === K('InterfaceKeyword') ||
    keyword.kind === K('EnumKeyword') ||
    keyword.kind === K('TypeKeyword')
  ) {
    const nameToken = tokens[cursor + 1];
    if (nameToken === undefined || nameToken.kind !== K('Identifier')) throw new Error('Unsupported type export declaration');
    return [[nameToken.text, 'type']];
  }
  if (keyword.kind === K('ConstKeyword') || keyword.kind === K('LetKeyword') || keyword.kind === K('VarKeyword')) {
    const firstName = tokens[cursor + 1];
    if (firstName === undefined || firstName.kind !== K('Identifier')) throw new Error('Destructuring exports cannot be exactly inventoried by this guard');
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    for (let scan = cursor + 2; scan < tokens.length; scan += 1) {
      const token = tokens[scan];
      if (token === undefined || token.kind === K('EndOfFile')) break;
      if (token.kind === K('SemicolonToken') && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) break;
      if (token.kind === K('OpenParenToken')) parenDepth += 1;
      else if (token.kind === K('CloseParenToken')) parenDepth = Math.max(0, parenDepth - 1);
      else if (token.kind === K('OpenBracketToken')) bracketDepth += 1;
      else if (token.kind === K('CloseBracketToken')) bracketDepth = Math.max(0, bracketDepth - 1);
      else if (token.kind === K('OpenBraceToken')) braceDepth += 1;
      else if (token.kind === K('CloseBraceToken')) braceDepth = Math.max(0, braceDepth - 1);
      else if (token.kind === K('CommaToken') && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        throw new Error('multi-declarator exports cannot be exactly inventoried; use one declaration per export or an export list');
      }
    }
    return [[firstName.text, 'value']];
  }
  throw new Error(`Unsupported export declaration token: ${keyword.text}`);
}

function publicExportsFromShell(text: string): string[] {
  const tokens = lexTypeScriptModule(text);
  const names = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index]?.kind !== K('ExportKeyword')) continue;
    const first = tokens[index + 1];
    if (first === undefined || first.kind === K('EndOfFile')) continue;
    if (first.kind === K('DefaultKeyword')) throw new Error('default exports are not allowed in the pinned shell surface');
    if (first.kind === K('AsteriskToken')) {
      if (tokens[index + 2]?.kind === K('AsKeyword') && tokens[index + 3]?.kind === K('Identifier')) {
        names.add(`${(tokens[index + 3] as LexedToken).text}:value`);
      } else {
        throw new Error('export * is not allowed in the pinned shell surface');
      }
      continue;
    }
    if (first.kind === K('OpenBraceToken')) {
      for (const [name, kind] of parseExportList(tokens, index + 1, false)) names.add(`${name}:${kind}`);
      continue;
    }
    if (first.kind === K('TypeKeyword') && tokens[index + 2]?.kind === K('OpenBraceToken')) {
      for (const [name, kind] of parseExportList(tokens, index + 2, true)) names.add(`${name}:${kind}`);
      continue;
    }
    for (const [name, kind] of directExportNames(tokens, index)) names.add(`${name}:${kind}`);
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

  it('extracts dependency edges and export names through the TypeScript lexer', () => {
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
    expect(moduleSpecifiersFromSource('fixture.ts', "obj.import('./not-a-module.js');\n")).toEqual([]);
    expect(moduleSpecifiersFromSource('fixture.ts', "if (!/import('not-a-module.js')/.test(value)) {}\n")).toEqual([]);
    expect(() => publicExportsFromShell('export default class Extra {}\n')).toThrow('default exports');
    expect(() => publicExportsFromShell("export * from './workbuddy/registration-ops.js';\n")).toThrow('export *');
    expect(() => publicExportsFromShell('export const WORKBUDDY_PLUGIN_NAME = 1, EXTRA_EXPORT = 2;\n')).toThrow('multi-declarator exports');
    expect(() => publicExportsFromShell('export const WORKBUDDY_PLUGIN_NAME = () => { cleanup(); }, EXTRA_EXPORT = 2;\n')).toThrow('multi-declarator exports');
  });

  it('preserves the original 31-symbol public export surface of workbuddy-host-installer.ts', () => {
    const actual = publicExportsFromShell(fs.readFileSync(INSTALLER_FILE, 'utf8'));
    expect(actual).toEqual(EXPECTED_PUBLIC_EXPORTS);
  });
});
