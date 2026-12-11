/**
 * PRI-439 Phase 3: Unified production input — pure normalizePath + action builder
 *
 * Golden Trace and OpenClaw Gate must produce the SAME `normalizedPath` for
 * 6 path types. This file tests the pure extraction + normalization logic
 * that both paths must share.
 *
 * 6 path types:
 *   1. Absolute POSIX  (/project/src/index.ts, /project)
 *   2. Absolute Windows (D:\project\src\index.ts, D:\project)
 *   3. Relative bare    (src/index.ts, /project)
 *   4. Relative ./      (./src/index.ts, /project)
 *   5. Relative ../     (../src/index.ts, /project) — escapes project
 *   6. Empty/null       (null / '' / undefined, /project)
 */
import { describe, it, expect } from 'vitest';
import type { CanonicalKind } from '../rule-context-v2.js';

// ── normalizePathPure: 6 path types ──────────────────────────────────────────

describe('PRI-439 Phase 3: normalizePathPure — 6 path types', () => {
  async function getModule() {
    return import('../rule-host-input-builder.js');
  }

  // ── Type 1: Absolute POSIX ───────────────────────────────────────────────

  it('type 1: absolute POSIX path relativizes to project dir', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('/project/src/index.ts', '/project')).toBe('src/index.ts');
  });

  it('type 1: absolute POSIX path outside project returns original', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('/etc/passwd', '/project')).toBe('/etc/passwd');
  });

  it('resolves dot segments in POSIX absolute paths before checking the project boundary', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('/work/project/src/../index.ts', '/work/project')).toBe('index.ts');
    expect(normalizePathPure('/work/project-old/index.ts', '/work/project')).toBe('/work/project-old/index.ts');
  });

  // ── Type 2: Absolute Windows ─────────────────────────────────────────────

  it('type 2: absolute Windows path relativizes to Windows project dir', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('D:\\project\\src\\index.ts', 'D:\\project')).toBe('src/index.ts');
  });

  it('type 2: absolute Windows path with forward slashes also works', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('D:/project/src/index.ts', 'D:/project')).toBe('src/index.ts');
  });

  // ── Type 3: Relative bare ────────────────────────────────────────────────

  it('type 3: relative bare path stays as-is when within project', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('src/index.ts', '/project')).toBe('src/index.ts');
  });

  // ── Type 4: Relative ./ ──────────────────────────────────────────────────

  it('type 4: relative ./ path normalizes to bare relative', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('./src/index.ts', '/project')).toBe('src/index.ts');
  });

  // ── Type 5: Relative ../ (escapes project) ───────────────────────────────

  it('type 5: relative ../ outside project stays relative to the project root', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('../src/index.ts', '/project')).toBe('../src/index.ts');
  });

  it('type 5: multiple parent segments are resolved from the filesystem root', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('../../src/index.ts', '/project')).toBe('../src/index.ts');
  });

  // ── Type 6: Empty/null ───────────────────────────────────────────────────

  it('type 6: null returns empty string', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure(null, '/project')).toBe('');
  });

  it('type 6: undefined returns empty string', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure(undefined, '/project')).toBe('');
  });

  it('type 6: empty string returns empty string', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('', '/project')).toBe('');
  });

  // ── Cross-platform determinism ───────────────────────────────────────────

  it('produces same result for / and \\ separators', async () => {
    const { normalizePathPure } = await getModule();
    const posixResult = normalizePathPure('/project/src/index.ts', '/project');
    const windowsResult = normalizePathPure('D:\\project\\src\\index.ts', 'D:\\project');
    expect(posixResult).toBe('src/index.ts');
    expect(windowsResult).toBe('src/index.ts');
    expect(posixResult).toBe(windowsResult);
  });

  // ── Synthetic paths (production gate uses these for pathless write tools) ─

  it('passes through synthetic <tool:...> paths unchanged', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('<tool:apply_patch>', '/project')).toBe('<tool:apply_patch>');
  });

  // ── Edge cases: mixed separators, drive case, trailing slashes ───────────

  it('type 2: mixed separators within a single path relativizes correctly', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('D:\\project/src\\index.ts', 'D:\\project')).toBe('src/index.ts');
  });

  it('drive letter case insensitivity: D: vs d: produces same result', async () => {
    const { normalizePathPure } = await getModule();
    const upper = normalizePathPure('D:\\project\\src\\index.ts', 'D:\\project');
    const lower = normalizePathPure('d:\\project\\src\\index.ts', 'd:\\project');
    expect(upper).toBe('src/index.ts');
    expect(lower).toBe('src/index.ts');
    expect(upper).toBe(lower);
  });

  it('compares Windows workspace path segments without case sensitivity', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('d:/WORK/PROJECT/src/file.ts', 'D:/work/project')).toBe('src/file.ts');
  });

  it('trailing slash on path is handled', async () => {
    const { normalizePathPure } = await getModule();
    // Trailing slash is dropped by split('/').filter(s => s.length > 0),
    // so '/project/src/' relativized against '/project' yields 'src' (no trailing slash).
    expect(normalizePathPure('/project/src/', '/project')).toBe('src');
  });

  it('workspace root with trailing slash relativizes correctly', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('/project/src/index.ts', '/project/')).toBe('src/index.ts');
  });

  it('resolves internal dot segments before returning a workspace-relative path', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('a/../file.txt', '/work/project')).toBe('file.txt');
  });

  it('normalizes relative paths whose final lexical target is outside the workspace', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('docs/../../secrets.json', 'C:/work/project')).toBe('../secrets.json');
    expect(normalizePathPure('docs\\..\\..\\secrets.json', 'C:\\work\\project')).toBe('../secrets.json');
  });

  it('preserves parent segments that escape a relative workspace root', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('../secrets.json', '.')).toBe('../secrets.json');
    expect(normalizePathPure('../../secrets.json', 'src')).toBe('../../secrets.json');
    expect(normalizePathPure('../../../secrets.json', '.')).toBe('../../../secrets.json');
  });

  it('clamps relative traversal at the filesystem root for absolute workspaces', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('../../../secrets.json', '/work/project')).toBe('../../secrets.json');
    expect(normalizePathPure('a/../file.txt', '/work/project')).toBe('file.txt');
  });

  it('uses final lexical ownership when relative segments leave and return to the workspace', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('../project/docs/./readme.md', 'C:/work/project')).toBe('docs/readme.md');
  });

  it('does not relativize an absolute path from a different Windows drive', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('D:/work/project/file.txt', 'C:/work/project')).toBe('D:/work/project/file.txt');
  });

  it('recognizes the workspace root and does not confuse a prefix sibling with the root', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('/work/project', '/work/project/')).toBe('.');
    expect(normalizePathPure('/work/project-old/file.txt', '/work/project')).toBe('/work/project-old/file.txt');
  });

  it('preserves UNC paths and does not treat them as POSIX workspace paths', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('\\\\server\\share\\folder\\file.txt', 'C:\\work\\project'))
      .toBe('//server/share/folder/file.txt');
  });

  it('normalizes absolute paths inside a UNC workspace by share boundary', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('\\\\server\\share\\project\\src\\a.ts', '\\\\server\\share\\project'))
      .toBe('src/a.ts');
    expect(normalizePathPure('\\\\server\\share-old\\project\\a.ts', '\\\\server\\share\\project'))
      .toBe('//server/share-old/project/a.ts');
  });

  it('normalizes the UNC workspace root itself to dot and compares server/share case-insensitively', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('\\\\SERVER\\SHARE\\PROJECT', '\\\\server\\share\\project\\'))
      .toBe('.');
    expect(normalizePathPure('\\\\SERVER\\SHARE\\PROJECT\\src\\a.ts', '\\\\server\\share\\project'))
      .toBe('src/a.ts');
  });

  it('preserves Windows root-relative paths whose drive cannot be established lexically', async () => {
    const { normalizePathPure } = await getModule();
    expect(normalizePathPure('\\work\\project\\file.txt', 'C:\\work\\project'))
      .toBe('/work/project/file.txt');
  });

  it('does not add shell parsing beyond the existing mutation-target heuristic', async () => {
    const { buildRuleHostAction } = await getModule();
    const command = 'echo safe && printf ok';
    const action = buildRuleHostAction('bash', { command }, '/work/project', { isBashTool: true });
    expect(action.normalizedPath).toBe(command);
  });

  it('does not normalize an unrecognized shell command into a workspace-relative file path', async () => {
    const { buildRuleHostAction } = await getModule();
    const command = 'echo docs/../secrets.json';
    const action = buildRuleHostAction('bash', { command }, '/work/project', { isBashTool: true });
    expect(action.normalizedPath).toBe(command);
  });

  it('normalizes an explicit path ahead of an opaque shell command', async () => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction(
      'bash',
      { file_path: 'src/../safe.ts', command: 'echo docs/../secrets.json' },
      '/work/project',
      { isBashTool: true },
    );
    expect(action.normalizedPath).toBe('safe.ts');
  });

  it('normalizes a shell mutation target extracted by the existing heuristic', async () => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction(
      'bash',
      { command: 'echo payload > docs/../secrets.json' },
      '/work/project',
      { isBashTool: true },
    );
    expect(action.normalizedPath).toBe('secrets.json');
  });

  it('derives the existing system-path risk fact from normalizedPath only', async () => {
    const { isSensitiveSystemPath } = await getModule();
    expect(isSensitiveSystemPath('/etc')).toBe(true);
    expect(isSensitiveSystemPath('/etc/passwd')).toBe(true);
    expect(isSensitiveSystemPath('/etc/../tmp/passwd')).toBe(false);
    expect(isSensitiveSystemPath('/etc-backup/passwd')).toBe(false);
    expect(isSensitiveSystemPath('etc/passwd')).toBe(false);
    expect(isSensitiveSystemPath(null)).toBe(false);
  });
});

// ── extractFilePathFromParams ────────────────────────────────────────────────

describe('PRI-439 Phase 3: extractFilePathFromParams', () => {
  async function getModule() {
    return import('../rule-host-input-builder.js');
  }

  it('extracts file_path from params', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({ file_path: '/src/index.ts' })).toBe('/src/index.ts');
  });

  it('falls back to path if no file_path', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({ path: '/src/index.ts' })).toBe('/src/index.ts');
  });

  it('falls back to file if no path', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({ file: '/src/index.ts' })).toBe('/src/index.ts');
  });

  it('falls back to target if no file', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({ target: '/src/index.ts' })).toBe('/src/index.ts');
  });

  it('returns null when no path-like param exists', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({ command: 'echo hello' })).toBeNull();
  });

  it('returns null for empty params', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({})).toBeNull();
  });

  it('returns synthetic <tool:...> for pathless write tools', async () => {
    const { extractFilePathFromParams } = await getModule();
    expect(extractFilePathFromParams({}, { isWriteTool: true, toolName: 'apply_patch' })).toBe('<tool:apply_patch>');
  });

  it('extracts file path from bash command mutation regex', async () => {
    const { extractFilePathFromParams } = await getModule();
    const result = extractFilePathFromParams(
      { command: 'rm -rf /tmp/foo' },
      { isBashTool: true },
    );
    expect(result).toBe('/tmp/foo');
  });

  it('returns full bash command when no mutation target found', async () => {
    const { extractFilePathFromParams } = await getModule();
    const result = extractFilePathFromParams(
      { command: 'echo hello' },
      { isBashTool: true },
    );
    expect(result).toBe('echo hello');
  });
});

// ── buildRuleHostAction: unified action snapshot ─────────────────────────────

describe('PRI-439 Phase 3: buildRuleHostAction — unified action snapshot', () => {
  async function getModule() {
    return import('../rule-host-input-builder.js');
  }

  it('produces action with toolName, normalizedPath, paramsSummary', async () => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction('write', { file_path: '/project/src/index.ts' }, '/project');
    expect(action.toolName).toBe('write');
    expect(action.normalizedPath).toBe('src/index.ts');
    expect(action.paramsSummary).toEqual({ file_path: '/project/src/index.ts' });
  });

  it('produces empty normalizedPath for null path', async () => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction('write', {}, '/project');
    expect(action.normalizedPath).toBe('');
  });

  it('produces synthetic path for pathless write tool', async () => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction('apply_patch', {}, '/project', { isWriteTool: true });
    expect(action.normalizedPath).toBe('<tool:apply_patch>');
  });

  it.each([
    { label: 'structured direct path', toolName: 'write', params: { file_path: '/project/src/a.ts' }, options: { isWriteTool: true }, evidence: 'structured_path', normalizedPath: 'src/a.ts' },
    { label: 'heuristic bash mutation candidate', toolName: 'bash', params: { command: 'touch src/b.ts' }, options: { isBashTool: true }, evidence: 'heuristic_path', normalizedPath: 'src/b.ts' },
    { label: 'opaque bash command', toolName: 'bash', params: { command: 'npm run build' }, options: { isBashTool: true }, evidence: 'opaque_command', normalizedPath: 'npm run build' },
    { label: 'synthetic pathless write label', toolName: 'apply_patch', params: {}, options: { isWriteTool: true }, evidence: 'synthetic_tool_label', normalizedPath: '<tool:apply_patch>' },
    { label: 'no target', toolName: 'read', params: {}, options: {}, evidence: 'no_target', normalizedPath: '' },
  ])('classifies $label without upgrading it to resource identity', async ({ toolName, params, options, evidence, normalizedPath }) => {
    const { buildRuleHostAction } = await getModule();
    const action = buildRuleHostAction(toolName, params, '/project', options);
    expect(action.targetEvidence).toBe(evidence);
    expect(action.normalizedPath).toBe(normalizedPath);
  });

  it('keeps the established direct-path priority structured while malformed evidence is unproven', async () => {
    const { buildRuleHostAction } = await getModule();
    expect(buildRuleHostAction('write', { file_path: '/project/a.ts', path: '/project/b.ts' }, '/project').targetEvidence).toBe('structured_path');
    expect(buildRuleHostAction('write', { file_path: 42 }, '/project').targetEvidence).toBe('unproven');
  });

  it('keeps later direct keys and bash extraction reachable when an earlier direct path is malformed', async () => {
    const { buildRuleHostAction } = await getModule();

    const laterDirect = buildRuleHostAction('write', { file_path: 0, path: '/project/src/b.ts' }, '/project', { isWriteTool: true });
    expect(laterDirect.targetEvidence).toBe('structured_path');
    expect(laterDirect.normalizedPath).toBe('src/b.ts');

    const bashMutation = buildRuleHostAction('bash', { file_path: false, command: 'rm src/a.ts' }, '/project', { isBashTool: true });
    expect(bashMutation.targetEvidence).toBe('heuristic_path');
    expect(bashMutation.normalizedPath).toBe('src/a.ts');

    const opaqueBash = buildRuleHostAction('bash', { file_path: 123, command: 'npm run build' }, '/project', { isBashTool: true });
    expect(opaqueBash.targetEvidence).toBe('opaque_command');
    expect(opaqueBash.normalizedPath).toBe('npm run build');
  });

  it('produces same normalizedPath as direct normalizePathPure call', async () => {
    const { buildRuleHostAction, normalizePathPure } = await getModule();
    const action = buildRuleHostAction('edit', { file_path: '/project/src/test.ts' }, '/project');
    const direct = normalizePathPure('/project/src/test.ts', '/project');
    expect(action.normalizedPath).toBe(direct);
  });
});

// ── RuleHost entry contract ──────────────────────────────────────────────────

describe("PRI-1184 F3': isRuleHostEvaluableKind — RuleHost entry contract", () => {
  async function getModule() {
    return import('../rule-host-input-builder.js');
  }

  // One row per CanonicalKind, so a new kind cannot be added without an
  // explicit routing decision here.
  const CASES: readonly (readonly [CanonicalKind, boolean])[] = [
    ['read', false],
    ['search', false],
    ['write', true],
    ['execute', true],
    ['agent', true],
    ['other', false],
  ];

  it.each(CASES)('canonicalKind %s is evaluable: %s', async (kind, expected) => {
    const { isRuleHostEvaluableKind } = await getModule();
    expect(isRuleHostEvaluableKind(kind)).toBe(expected);
  });

  it('admits exactly the write, execute and agent families', async () => {
    const { isRuleHostEvaluableKind } = await getModule();
    const admitted = CASES
      .filter(([kind]) => isRuleHostEvaluableKind(kind))
      .map(([kind]) => kind);
    expect(admitted).toEqual(['write', 'execute', 'agent']);
  });
});

// ── Shared file-header patch projection ─────────────────────────────────────

describe('extractFileHeaderPatchTargets — shared native patch projection', () => {
  it('extracts lexical targets from patch/input/command with production carrier precedence', async () => {
    const { extractFileHeaderPatchTargets } = await import('../rule-host-input-builder.js');
    const patch = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch';
    expect(extractFileHeaderPatchTargets({ patch })).toEqual(['src/app.ts']);
    expect(extractFileHeaderPatchTargets({ input: patch })).toEqual(['src/app.ts']);
    expect(extractFileHeaderPatchTargets({ command: patch })).toEqual(['src/app.ts']);
    expect(extractFileHeaderPatchTargets({ patch, input: '*** Begin Patch\n*** Update File: wrong.ts\n*** End Patch' })).toEqual(['src/app.ts']);
  });

  it('preserves multi-file header order and never invents a single target', async () => {
    const { extractFileHeaderPatchTargets } = await import('../rule-host-input-builder.js');
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Delete File: src/b.ts\n*** Move from: src/c.ts\n*** Move to: src/d.ts\n*** End Patch';
    expect(extractFileHeaderPatchTargets({ input: patch })).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
  });

  it('returns undefined for absent, malformed, empty-target, NUL-containing, or oversized payloads', async () => {
    const { extractFileHeaderPatchTargets } = await import('../rule-host-input-builder.js');
    expect(extractFileHeaderPatchTargets({})).toBeUndefined();
    expect(extractFileHeaderPatchTargets({ input: 'not a patch' })).toBeUndefined();
    expect(extractFileHeaderPatchTargets({ input: '*** Begin Patch\n*** Update File:\n*** End Patch' })).toBeUndefined();
    expect(extractFileHeaderPatchTargets({ input: '*** Begin Patch\n*** Update File: bad\0.ts\n*** End Patch' })).toBeUndefined();
    expect(extractFileHeaderPatchTargets({ input: `*** Begin Patch\n*** Update File: src/app.ts\n${'x'.repeat(1024 * 1024)}\n*** End Patch` })).toBeUndefined();
  });
});

// ── Golden Trace replay uses normalizePathPure (integration) ──────────────────

describe('PRI-439 Phase 3: Golden Trace replay produces non-null normalizedPath', () => {
  it('createSyntheticRuleHostInput with projectDir produces normalized path from params', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const input = createSyntheticRuleHostInput(
      { toolName: 'write', params: { file_path: '/project/src/secrets.env' } },
      {},
      { projectDir: '/project' },
    );
    expect(input.action.normalizedPath).toBe('src/secrets.env');
    expect(input.action.normalizedPath).not.toBeNull();
  });

  it('createSyntheticRuleHostInput without projectDir falls back to null (backwards compat)', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const input = createSyntheticRuleHostInput(
      { toolName: 'write', params: { file_path: '/project/src/secrets.env' } },
    );
    // Without projectDir, normalizedPath is null (backwards compat with existing callers)
    expect(input.action.normalizedPath).toBeNull();
  });

  it('explicit normalizedPath override takes precedence over projectDir extraction', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const input = createSyntheticRuleHostInput(
      { toolName: 'write', params: { file_path: '/project/src/secrets.env' } },
      { normalizedPath: 'custom/path.ts' },
      { projectDir: '/project' },
    );
    expect(input.action.normalizedPath).toBe('custom/path.ts');
  });
});


// ── PRI-1208 Stage 2: one RuleHostInput assembly ─────────────────────────────

describe('PRI-1208 Stage 2: one RuleHostInput assembly for runtime and replay', () => {
  it('derives the same isRiskPath and estimatedLineChanges from the same action', async () => {
    const { buildRuleHostAction, buildRuleHostInput } = await import('../rule-host-input-builder.js');
    const { buildToolSemanticRegistry } = await import('../tool-semantic-registry.js');
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const { estimateLineChanges } = await import('../../risk/risk-calculator-policy.js');

    const built = buildToolSemanticRegistry();
    if (!built.ok) throw new Error(`registry build failed: ${built.errors.join(', ')}`);
    const toolSemantics = built.registry;

    const params = { file_path: '/etc/passwd', content: 'a\nb' };
    const action = buildRuleHostAction('write_file', params, '/project', { canonicalKind: 'write' });
    const expectedLines = estimateLineChanges({ toolName: 'write_file', params }, toolSemantics);

    const runtime = buildRuleHostInput({
      action,
      sessionId: 'session-parity',
      epTier: 1,
      bashRisk: 'normal',
      estimatedLineChanges: expectedLines,
    });
    const replay = createSyntheticRuleHostInput(
      { toolName: 'write_file', params },
      { session: { sessionId: 'session-parity' }, evolution: { epTier: 1 } },
      { projectDir: '/project', toolSemantics },
    );

    expect(replay.action).toEqual(action);
    expect(runtime.workspace.isRiskPath).toBe(true);
    expect(replay.workspace.isRiskPath).toBe(runtime.workspace.isRiskPath);
    expect(runtime.derived.estimatedLineChanges).toBe(expectedLines);
    expect(replay.derived.estimatedLineChanges).toBe(runtime.derived.estimatedLineChanges);
  });

  it('keeps isRiskPath=false for a safe path and for a pathless action', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const safe = createSyntheticRuleHostInput(
      { toolName: 'write_file', params: { file_path: '/project/src/a.ts' } },
      {},
      { projectDir: '/project' },
    );
    expect(safe.workspace.isRiskPath).toBe(false);
    const pathless = createSyntheticRuleHostInput(
      { toolName: 'write_file', params: {} },
      {},
      { projectDir: '/project' },
    );
    expect(pathless.workspace.isRiskPath).toBe(false);
  });

  it('keeps the legacy estimatedLineChanges=0 when no shared registry is available', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const input = createSyntheticRuleHostInput(
      { toolName: 'write_file', params: { file_path: '/project/src/a.ts', content: 'a\nb' } },
      {},
      { projectDir: '/project' },
    );
    expect(input.derived.estimatedLineChanges).toBe(0);
  });

  it('still lets an explicit replay override win', async () => {
    const { createSyntheticRuleHostInput } = await import('../synthetic-rule-host-input.js');
    const input = createSyntheticRuleHostInput(
      { toolName: 'write_file', params: { file_path: '/etc/passwd' } },
      { workspace: { isRiskPath: false }, derived: { estimatedLineChanges: 7 } },
      { projectDir: '/project' },
    );
    expect(input.workspace.isRiskPath).toBe(false);
    expect(input.derived.estimatedLineChanges).toBe(7);
  });
});

describe('host-owned recovery controls preserve exact official access', () => {
  // RulePolicy audit R1: bare `pd` is resolved by the shell and may be a same-named script, so it is an
  // ordinary command. The recovery entry is the installer-owned shim the host lists as trusted.
  const TRUSTED = '/opt/principles-disciple/bin/pd';
  const trusted = { canonicalKind: 'execute' as const, trustedPdBinaries: [TRUSTED] };
  it.each([
    ['activation list --json', 'pd_status'],
    ['activation list --json --workspace "C:/workspace with spaces"', 'pd_status'],
    ['activation deactivate --activation-id act_123', 'rulecode_deactivate'],
    ['activation deactivate --activation-id act_123 -w /workspace', 'rulecode_deactivate'],
  ])('recognizes %s behind the trusted shim, and not as bare pd', async (rest, expected) => {
    const { buildRuleHostAction } = await import('../rule-host-input-builder.js');
    const { classifyCommandRisk } = await import('../bash-risk.js');
    const command = `${TRUSTED} ${rest}`;
    expect(classifyCommandRisk(command)).not.toBe('safe');
    expect(buildRuleHostAction('Bash', { command }, '/workspace', trusted).recoveryControl).toBe(expected);
    // without the host's proof of the installed shim, or spelled with the bare word, nobody's recovery control
    expect(buildRuleHostAction('Bash', { command }, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command: `pd ${rest}` }, '/workspace', trusted).recoveryControl).toBeUndefined();
  });
  it.each([
    'pd activation list --json && rm file', 'pd activation list --json > result',
    'pd activation list --json | cat', 'pd activation list --json\npd activation promote',
    'pd activation list --json $(touch file)', 'pd activation list --json `touch file`',
    'env pd activation list --json', 'command pd activation list --json',
    '/tmp/pd activation list --json', 'echo pd activation list --json',
    'pd activation promote --activation-id act_123', 'pd activation list --json --unknown',
    'pd activation list --json --workspace --json',
    'pd activation list --json --workspace /a --workspace /b',
    'pd activation deactivate --activation-id "$ID"',
    'pd activation deactivate --activation-id --json',
    'pd activation deactivate --activation-id act_123 --reason-code x',
  ])('does not grant control authority to %s', async (command) => {
    const { buildRuleHostAction } = await import('../rule-host-input-builder.js');
    // the same words behind the trusted shim widen nothing either
    const behindShim = command.replace(/^pd /, `${TRUSTED} `);
    expect(buildRuleHostAction('Bash', { command, recoveryControl: 'pd_status' }, '/workspace', trusted).recoveryControl).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command: behindShim, recoveryControl: 'pd_status' }, '/workspace', trusted).recoveryControl).toBeUndefined();
  });
  it('ignores params authority and non-execute tools', async () => {
    const { buildRuleHostAction } = await import('../rule-host-input-builder.js');
    const params = { command: `${TRUSTED} activation list --json`, recoveryControl: 'rulecode_deactivate' };
    expect(buildRuleHostAction('read', params, '/workspace', { ...trusted, canonicalKind: 'read' }).recoveryControl).toBeUndefined();
    expect(buildRuleHostAction('Bash', params, '/workspace', trusted).recoveryControl).toBe('pd_status');
    // a marker claimed in params cannot vouch for a bare word
    const bare = { command: 'pd activation list --json', recoveryControl: 'pd_status' as const };
    expect(buildRuleHostAction('Bash', bare, '/workspace', trusted).recoveryControl).toBeUndefined();
  });
});

// ── PRI-1309: six target classes — mechanical target presence vs semantic attribution ──

describe('PRI-1309 characterization: six RuleHost target classes and the semantic attribution boundary', () => {
  const PROJECT_DIR = '/work/project';
  const SINGLE_FILE_PATCH = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@',
    '-old',
    '+new',
    '*** End Patch',
  ].join('\n');
  const MULTI_FILE_PATCH = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@',
    '-old',
    '+new',
    '*** Update File: docs/readme.md',
    '@@',
    '-before',
    '+after',
    '*** End Patch',
  ].join('\n');

  async function buildAction(
    toolName: string,
    params: Record<string, unknown>,
    canonicalKind: CanonicalKind,
  ) {
    const { buildRuleHostAction, deriveToolHintsFromCanonicalKind } = await import('../rule-host-input-builder.js');
    const hints = deriveToolHintsFromCanonicalKind(canonicalKind);
    return buildRuleHostAction(toolName, params, PROJECT_DIR, { ...hints, canonicalKind });
  }

  it('class 1 resource-attributed: a direct structured path is the only trustworthy target class', async () => {
    const action = await buildAction('write_file', { file_path: '/work/project/src/a.ts', content: 'x' }, 'write');
    expect(action.normalizedPath).toBe('src/a.ts');
    expect(action.canonicalKind).toBe('write');
    expect(action.paramsSummary).toEqual({ file_path: '/work/project/src/a.ts', content: 'x' });
  });

  it('class 1 negative control: direct extraction recognizes exactly file_path/path/file/target, in that priority order', async () => {
    const { extractFilePathFromParams } = await import('../rule-host-input-builder.js');
    expect(extractFilePathFromParams({ file_path: 'src/file-path.ts', path: 'src/path.ts' })).toBe('src/file-path.ts');
    expect(extractFilePathFromParams({ path: 'src/path.ts', file: 'src/file.ts' })).toBe('src/path.ts');
    expect(extractFilePathFromParams({ file: 'src/file.ts', target: 'src/target.ts' })).toBe('src/file.ts');
    expect(extractFilePathFromParams({ target: 'src/target.ts' })).toBe('src/target.ts');
    // Similar-looking keys are not direct resource evidence.
    expect(extractFilePathFromParams({ filepath: 'src/filepath.ts', filename: 'src/name.ts' })).toBeNull();
  });

  it('class 2 synthetic-target: a pathless write gets a <tool:...> label rather than a resource identity', async () => {
    const action = await buildAction('write_file', { content: 'x' }, 'write');
    expect(action.normalizedPath).toBe('<tool:write_file>');
    expect(action.normalizedPath?.startsWith('<tool:')).toBe(true);
  });

  it('canonicalKind authority: conflicting legacy hints cannot turn write into shell extraction or execute into a synthetic write', async () => {
    const { buildRuleHostAction } = await import('../rule-host-input-builder.js');
    const write = buildRuleHostAction(
      'apply_patch',
      { command: SINGLE_FILE_PATCH },
      PROJECT_DIR,
      { isBashTool: true, isWriteTool: false, canonicalKind: 'write' },
    );
    expect(write.normalizedPath).toBe('<tool:apply_patch>');

    const execute = buildRuleHostAction(
      'bash',
      { command: 'git status' },
      PROJECT_DIR,
      { isBashTool: false, isWriteTool: true, canonicalKind: 'execute' },
    );
    expect(execute.normalizedPath).toBe('git status');
    expect(execute.normalizedPath).not.toBe('<tool:bash>');
  });

  it('class 2 synthetic-target: native Codex apply_patch command/input/patch carriers are never interpreted as shell', async () => {
    const shapes: readonly [carrier: string, params: Record<string, unknown>][] = [
      ['native command carrier', { command: SINGLE_FILE_PATCH }],
      ['legacy input carrier', { input: SINGLE_FILE_PATCH }],
      ['legacy patch carrier', { patch: SINGLE_FILE_PATCH }],
    ];
    for (const [carrier, params] of shapes) {
      const action = await buildAction('apply_patch', params, 'write');
      expect(action.normalizedPath, `${carrier}: canonicalKind=write means no execute-command fallback`).toBe('<tool:apply_patch>');
      expect(action.canonicalKind).toBe('write');
      expect(action.paramsSummary).toEqual(params);
    }
  });

  it('class 2/6 synthetic-target: a multi-file apply_patch collapses to the same synthetic label, invisible per-file targets included', async () => {
    const single = await buildAction('apply_patch', { command: SINGLE_FILE_PATCH }, 'write');
    const multi = await buildAction('apply_patch', { command: MULTI_FILE_PATCH }, 'write');
    expect(multi.normalizedPath).toBe('<tool:apply_patch>');
    expect(multi.normalizedPath).toBe(single.normalizedPath);
    // Negative control: the synthetic label does not silently privilege the first
    // (or any) file header as the action's resource identity.
    expect(multi.normalizedPath).not.toContain('src/a.ts');
    expect(multi.normalizedPath).not.toContain('docs/readme.md');
    expect(multi.paramsSummary.command).toBe(MULTI_FILE_PATCH);
  });

  it('class 3 opaque-command: git status enters as the full command string, mechanically non-empty but not resource identity', async () => {
    const command = 'git status';
    const action = await buildAction('bash', { command }, 'execute');
    expect(action.normalizedPath, 'the execute fallback is opaque command text; non-empty is not semantic resource attribution').toBe(command);
    expect(action.normalizedPath).not.toBe('');
    expect(action.canonicalKind).toBe('execute');
  });

  it('class 4 no-target: pure query, pathless agent and execute without command all produce the empty skip target', async () => {
    const cases: readonly [label: string, toolName: string, params: Record<string, unknown>, kind: CanonicalKind][] = [
      ['pure query', 'grep', { query: 'needle' }, 'search'],
      ['pathless agent', 'sessions_spawn', { task: 'investigate the workspace' }, 'agent'],
      ['execute missing command', 'bash', {}, 'execute'],
    ];
    for (const [label, toolName, params, kind] of cases) {
      const action = await buildAction(toolName, params, kind);
      expect(action.normalizedPath, `${label}: no extraction target means the empty skip sentinel`).toBe('');
      expect(action.canonicalKind).toBe(kind);
    }
  });

  it.each([
    ['cp src dst', 'src', 'dst'],
    ['mv old new', 'old', 'new'],
    ['rm a b', 'a', 'b'],
  ] as const)('class 5 attribution-unprovable: `%s` currently captures only first token `%s`, never the full mutation surface', async (command, captured, invisible) => {
    const action = await buildAction('bash', { command }, 'execute');
    expect(
      action.normalizedPath,
      'characterization of current behavior only: first-token extraction is not proof that the named token is the sole or true resource',
    ).toBe(captured);
    expect(action.normalizedPath).not.toContain(invisible);
    expect(action.paramsSummary.command).toBe(command);
  });

  it('class 6 multi-target collapse: shell keeps only the first token while patch stays synthetic; neither becomes trustworthy resource attribution', async () => {
    const shell = await buildAction('bash', { command: 'rm a b' }, 'execute');
    expect(shell.normalizedPath, 'the second rm operand is invisible in normalizedPath').toBe('a');
    expect(shell.normalizedPath).not.toContain('b');

    const patch = await buildAction('apply_patch', { command: MULTI_FILE_PATCH }, 'write');
    expect(patch.normalizedPath, 'the patch remains a synthetic label rather than compressing many files into one path').toBe('<tool:apply_patch>');
    expect(patch.normalizedPath).not.toContain('src/a.ts');
    expect(patch.normalizedPath).not.toContain('docs/readme.md');
  });
});
