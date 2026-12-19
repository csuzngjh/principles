import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));

vi.mock('../../src/core/init.js', () => ({
  ensureWorkspaceTemplates: vi.fn(),
}));

vi.mock('../../src/core/learning-authorization.js', () => ({
  ensureOpenClawLearningAuthorization: vi.fn(),
}));

vi.mock('../../src/core/openclaw-tool-declaration.js', () => ({
  persistOpenClawToolDeclaration: vi.fn(),
}));

vi.mock('../../src/core/product-telemetry-trigger.js', () => ({
  scheduleTelemetryExportForWorkspace: vi.fn(),
}));

vi.mock('../../src/core/trajectory-retention-trigger.js', () => ({
  scheduleTrajectoryRetentionForWorkspace: vi.fn(),
}));

import { primeOpenclawTestDatabases } from '../test-utils.js';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { EventLogService } from '../../src/core/event-log.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import { ensureWorkspaceTemplates } from '../../src/core/init.js';
import {
  getSignalCollectorHost,
  prepareOpenClawPromptRound,
  resetPromptStateForTest,
} from '../../src/hooks/prompt.js';
import {
  createSignalLlmClassifierFromConfig,
  _resetSignalClassifierWarnState,
} from '../../src/core/signal-collector-host.js';
import { handleSharedRuleHostResult } from '../../src/hooks/gate.js';
import { PathResolutionError } from '../../src/core/path-resolver.js';
import plugin from '../../src/index.js';
import { normalizeWorkspaceKey } from '../../src/utils/io.js';

function flipPathCasing(inputPath: string): string {
  return inputPath
    .split('')
    .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
    .join('');
}

function toPlatformVariant(
  baseDir: string,
  useForwardSlash: boolean,
  toggleCase: boolean,
  trailingSep: string,
): string {
  let variant = baseDir;
  if (process.platform === 'win32') {
    variant = useForwardSlash
      ? baseDir.replace(/\\/g, '/')
      : baseDir.replace(/\//g, '\\');
    if (toggleCase) {
      variant = flipPathCasing(variant);
    }
  }
  return `${variant}${trailingSep}`;
}

const trailingArb = process.platform === 'win32'
  ? fc.constantFrom('', '/', '\\', '//', '\\\\')
  : fc.constantFrom('', '/', '//', '/.');

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeTempWorkspace(prefix: string, configOverride?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const pdDir = path.join(dir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  const cfg = configOverride ?? getDefaultPdConfig();
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), yaml.dump(cfg), 'utf8');
  return dir;
}

describe('W2-3 Property Tests — Windows Canonical Workspace Keys & Path Variants', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    WorkspaceContext.clearCache();
    resetPromptStateForTest();
    _resetSignalClassifierWarnState();
    vi.stubEnv('PD_TEST_KEY_NOT_SET', undefined);
  });

  afterEach(() => {
    WorkspaceContext.clearCache();
    resetPromptStateForTest();
    _resetSignalClassifierWarnState();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  describe('normalizeWorkspaceKey invariants', () => {
    it('collapses Windows casing, slash direction, and non-root trailing separators', () => {
      const segArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
      fc.assert(
        fc.property(
          fc.constantFrom('C', 'D', 'c', 'd'),
          fc.array(segArb, { minLength: 1, maxLength: 4 }),
          fc.boolean(),
          fc.boolean(),
          fc.constantFrom('', '/', '\\', '//', '\\\\'),
          (drive, segments, useForward, flipCase, trailing) => {
            const sep = useForward ? '/' : '\\';
            const rawBase = `${drive}:${sep}${segments.join(sep)}`;
            const variant = `${flipCase ? flipPathCasing(rawBase) : rawBase}${trailing}`;
            const canonical = `${drive.toLowerCase()}:\\${segments.join('\\').toLowerCase()}`;

            const key = normalizeWorkspaceKey(variant, 'win32');
            expect(key).toBe(canonical);
            expect(normalizeWorkspaceKey(key, 'win32')).toBe(key);
          },
        ),
        { numRuns: 100 },
      );
    });

    it('preserves Windows drive roots and POSIX case sensitivity, and returns empty for blank strings', () => {
      expect(normalizeWorkspaceKey('', 'win32')).toBe('');
      expect(normalizeWorkspaceKey('   ', 'linux')).toBe('');
      expect(normalizeWorkspaceKey('C:\\', 'win32')).toBe('c:\\');
      expect(normalizeWorkspaceKey('c:///', 'win32')).toBe('c:\\');
      if (process.platform !== 'win32') {
        expect(normalizeWorkspaceKey('/tmp/MyRepo/', 'linux')).toBe('/tmp/MyRepo');
        expect(normalizeWorkspaceKey('/tmp/myrepo', 'linux')).not.toBe(
          normalizeWorkspaceKey('/tmp/MyRepo', 'linux'),
        );
      } else {
        expect(normalizeWorkspaceKey('/tmp/myrepo', 'win32')).toBe(
          normalizeWorkspaceKey('/tmp/MyRepo/', 'win32'),
        );
      }
    });
  });

  describe('Cache 1: prompt.ts _processedSignalRunKeys', () => {
    it('deduplicates run claims and resetPromptStateForTest across equivalent workspace path spellings', () => {
      const baseDir = makeTempWorkspace('pd-w2-3-runk-');
      primeOpenclawTestDatabases(baseDir);
      tempDirs.push(baseDir);
      let iteration = 0;

      fc.assert(
        fc.property(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          (useForward, toggleCase, trailing) => {
            iteration += 1;
            resetPromptStateForTest();
            const variantA = baseDir;
            const variantB = toPlatformVariant(baseDir, useForward, toggleCase, trailing);
            const runId = `run-${iteration}`;
            const sessionId = `sess-${iteration}`;

            const wctxA = WorkspaceContext.fromHookContext({ workspaceDir: variantA });
            const wctxB = WorkspaceContext.fromHookContext({ workspaceDir: variantB });

            const logger = makeLogger();
            const event = { prompt: 'hello world', messages: [] };
            const ctxBase = {
              sessionId,
              sessionKey: sessionId,
              runId,
              trigger: 'user' as const,
              api: { logger },
            };

            const origRecordA = wctxA.trajectory.recordUserTurn.bind(wctxA.trajectory);
            const origRecordB = wctxB.trajectory.recordUserTurn.bind(wctxB.trajectory);
            let recordUserTurnCalls = 0;
            const spyA = vi.spyOn(wctxA.trajectory, 'recordUserTurn').mockImplementation((input) => {
              recordUserTurnCalls += 1;
              return origRecordA(input);
            });
            const spyB = vi.spyOn(wctxB.trajectory, 'recordUserTurn').mockImplementation((input) => {
              recordUserTurnCalls += 1;
              return origRecordB(input);
            });

            try {
              const round1 = prepareOpenClawPromptRound(event as never, { ...ctxBase, workspaceDir: variantA } as never);
              const round2 = prepareOpenClawPromptRound(event as never, { ...ctxBase, workspaceDir: variantB } as never);

              expect(round1).toBeDefined();
              expect(round2).toBe(round1);
              // Second call with equivalent path spelling MUST replay claimed run instead of rewriting user_turn.
              expect(recordUserTurnCalls).toBe(1);

              // Resetting by variantB must clear the entry created under variantA.
              resetPromptStateForTest(variantB);
              const round3 = prepareOpenClawPromptRound(event as never, { ...ctxBase, workspaceDir: variantA } as never);
              expect(round3).toBeDefined();
              expect(recordUserTurnCalls).toBe(2);
            } finally {
              spyA.mockRestore();
              spyB.mockRestore();
            }
          },
        ),
        { numRuns: 10 },
      );
    });
  });

  describe('Cache 2: prompt.ts _signalCollectorHosts', () => {
    it('returns the exact same SignalCollectorHost instance across equivalent workspace path spellings', () => {
      const baseDir = makeTempWorkspace('pd-w2-3-host-');
      tempDirs.push(baseDir);

      fc.assert(
        fc.property(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          (useForward, toggleCase, trailing) => {
            resetPromptStateForTest();
            const variantB = toPlatformVariant(baseDir, useForward, toggleCase, trailing);
            const logger = makeLogger();

            const wctxA = {
              workspaceDir: baseDir,
              stateDir: path.join(baseDir, '.state'),
            } as WorkspaceContext;
            const wctxB = {
              workspaceDir: variantB,
              stateDir: path.join(baseDir, '.state'),
            } as WorkspaceContext;

            const hostA = getSignalCollectorHost(wctxA, logger as never);
            const hostB = getSignalCollectorHost(wctxB, logger as never);
            expect(hostB).toBe(hostA);
          },
        ),
        { numRuns: 25 },
      );
    });
  });

  describe('Cache 3: signal-collector-host.ts signalClassifierWarnedWorkspaces', () => {
    it('emits needs_setup WARN only once across equivalent workspace path spellings', () => {
      const config = {
        version: 1,
        features: {
          signal_collector: { category: 'quiet', enabled: true },
        },
        runtimeProfiles: {
          'pi-ai.unused': { type: 'pi-ai', provider: 'openai', model: 'test-model', apiKeyEnv: 'PD_TEST_KEY_NOT_SET' },
        },
        internalAgents: {
          defaultRuntime: 'pi-ai.unused',
          agents: {
            diagnostician: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            dreamer: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            philosopher: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            scribe: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            artificer: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            evaluator: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            rolloutReviewer: { enabled: true, runtimeProfile: 'pi-ai.unused' },
            signalCollector: { enabled: true, runtimeProfile: 'pi-ai.unused' },
          },
        },
      };
      const baseDir = makeTempWorkspace('pd-w2-3-warn-', config);
      tempDirs.push(baseDir);

      fc.assert(
        fc.property(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          (useForward, toggleCase, trailing) => {
            _resetSignalClassifierWarnState();
            const logger = makeLogger();
            const variantB = toPlatformVariant(baseDir, useForward, toggleCase, trailing);

            createSignalLlmClassifierFromConfig({ workspaceDir: baseDir } as WorkspaceContext, logger);
            createSignalLlmClassifierFromConfig({ workspaceDir: variantB } as WorkspaceContext, logger);

            expect(logger.warn).toHaveBeenCalledTimes(1);
          },
        ),
        { numRuns: 20 },
      );
    });
  });

  describe('Cache 4: index.ts startedWorkspaces', () => {
    it('runs one-time workspace startup initialization only once across equivalent workspace path spellings', async () => {
      const baseDir = makeTempWorkspace('pd-w2-3-start-');
      tempDirs.push(baseDir);

      const hooks = new Map<string, (...args: unknown[]) => unknown>();
      const api = {
        id: 'principles-disciple',
        rootDir: baseDir,
        config: { plugins: { entries: { 'principles-disciple': { hooks: { allowConversationAccess: false } } } } },
        pluginConfig: { language: 'zh' },
        logger: makeLogger(),
        on: (name: string, handler: (...args: unknown[]) => unknown) => {
          hooks.set(name, handler);
        },
        registerService: vi.fn(),
        registerTool: vi.fn(),
        registerCommand: vi.fn(),
      };

      plugin.register(api as never);
      const beforePromptBuild = hooks.get('before_prompt_build');
      expect(beforePromptBuild).toBeTypeOf('function');

      await beforePromptBuild!({ prompt: 'hi', messages: [] }, { workspaceDir: baseDir, sessionId: 's1', agentId: 'main' });

      await fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          async (useForward, toggleCase, trailing) => {
            const variantB = toPlatformVariant(baseDir, useForward, toggleCase, trailing);
            await beforePromptBuild!({ prompt: 'hi again', messages: [] }, { workspaceDir: variantB, sessionId: 's2', agentId: 'main' });
            expect(ensureWorkspaceTemplates).toHaveBeenCalledTimes(1);
            const bootCalls = vi.mocked(SystemLogger.log).mock.calls.filter(([, code]) => code === 'SYSTEM_BOOT');
            expect(bootCalls).toHaveLength(1);
          },
        ),
        { numRuns: 20 },
      );
    });
  });

  describe('Part A: inlined PathResolutionError contract', () => {
    it('preserves name, message, code, category, and cause after removing src/config/errors.ts', () => {
      const cause = new Error('root cause');
      const err = new PathResolutionError('UNKNOWN_KEY', { cause });
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('PathResolutionError');
      expect(err.message).toBe('[PD:Path] Unknown path key: UNKNOWN_KEY');
      expect(err.code).toBe('PATH_RESOLUTION_ERROR');
      expect(err.category).toBe('workspace_invalid');
      expect(err.cause).toBe(cause);
    });
  });

  describe('Cache 5: gate.ts recordedRuleHostFaultKeys', () => {
    it('deduplicates repeated RuleHost evaluationFaults across equivalent stateDir path spellings', () => {
      const baseDir = makeTempWorkspace('pd-w2-3-fault-');
      tempDirs.push(baseDir);
      const canonicalStateDir = path.resolve(baseDir, '.state');
      let iteration = 0;

      fc.assert(
        fc.property(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          (useForward, toggleCase, trailing) => {
            iteration += 1;
            const variantB = toPlatformVariant(baseDir, useForward, toggleCase, trailing);
            const variantStateDir = toPlatformVariant(canonicalStateDir, useForward, toggleCase, trailing);

            const fault = {
              kind: 'unhealthy',
              activationId: `act-win-${iteration}`,
              artifactId: `art-win-${iteration}`,
              ruleId: `R_WIN_${iteration}`,
              mode: 'live',
              reason: `artifact_unhealthy: case_${iteration}`,
              nextAction: 'repair the artifact',
            };
            const hookResult = {
              decision: 'allow',
              source: 'test:w2-3-win-keys',
              metadata: { evaluatedLiveRules: 0, evaluationFaults: [fault] },
            };

            const wctxA = WorkspaceContext.fromHookContext({ workspaceDir: baseDir });
            const wctxB = {
              ...wctxA,
              workspaceDir: variantB,
              stateDir: variantStateDir,
            } as WorkspaceContext;

            const spy = vi.spyOn(WorkspaceContext, 'fromHookContext');
            spy.mockReturnValueOnce(wctxA).mockReturnValueOnce(wctxB);

            const logger = makeLogger();
            handleSharedRuleHostResult(
              { toolName: 'write_file', params: { file_path: '/tmp/a.txt' }, toolUseId: 't1' } as never,
              { workspaceDir: baseDir, sessionId: 'sess-fault', toolName: 'write_file', logger } as never,
              hookResult as never,
            );
            handleSharedRuleHostResult(
              { toolName: 'write_file', params: { file_path: '/tmp/a.txt' }, toolUseId: 't2' } as never,
              { workspaceDir: variantB, sessionId: 'sess-fault', toolName: 'write_file', logger } as never,
              hookResult as never,
            );
            spy.mockRestore();

            EventLogService.get(canonicalStateDir).flush();
            EventLogService.get(variantStateDir).flush();

            const logsDir = path.join(canonicalStateDir, 'logs');
            const rows = fs.existsSync(logsDir)
              ? fs.readdirSync(logsDir)
                .filter((name) => name.endsWith('.jsonl'))
                .flatMap((name) => fs.readFileSync(path.join(logsDir, name), 'utf8').trim().split('\n'))
                .filter((line) => line.length > 0)
                .map((line) => JSON.parse(line) as { type?: string; data?: { activationId?: string } })
              : [];

            const matching = rows.filter(
              (r) => r.type === 'rulehost_unhealthy' && r.data?.activationId === fault.activationId,
            );
            expect(matching).toHaveLength(1);
          },
        ),
        { numRuns: 15 },
      );
    });
  });
});
