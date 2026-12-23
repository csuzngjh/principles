import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { primeOpenclawTestDatabases } from '../test-utils.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';
import { normalizeWorkspacePath } from '../../src/utils/workspace-resolver.js';
import {
  recordPrincipleApplication,
  clearPrincipleApplicationLedgerCache,
} from '../../src/core/principle-application-ledger.js';
import {
  loadPrincipleReceiptMetadata,
  clearPrincipleReceiptMetadataCache,
} from '../../src/core/principle-receipt-metadata.js';
import { normalizeWorkspaceKey } from '../../src/utils/io.js';
import { resolveCorrectionAnchor } from '../../src/core/correction-anchor.js';
import {
  trackSessionControlActivity,
  trackBlock,
  setInjectedPrincipleIds,
  getInjectedPrincipleIds,
  getSession,
  listSessions,
  clearSession,
  seedSessionForTest,
} from '../../src/core/session-tracker.js';
import {
  describeExperimentWorkspaceViolation,
  assertExperimentPathInsideRoot,
  assertExperimentWorkspaceIsolation,
} from '../../src/core/experiment-workspace-guard.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function flipPathCasing(inputPath: string): string {
  return inputPath
    .split('')
    .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
    .join('');
}

describe('Batch 1 Property Invariants — Core Workspace, Disposal, Memory, Isolation, Path Guard', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    WorkspaceContext.clearCache();
    clearPrincipleApplicationLedgerCache();
    clearPrincipleReceiptMetadataCache();
  });

  afterEach(() => {
    WorkspaceContext.clearCache();
    clearPrincipleApplicationLedgerCache();
    clearPrincipleReceiptMetadataCache();
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('Invariant 1a: Workspace singleton authority across path spelling variants', () => {
    it('WorkspaceContext & TrajectoryRegistry resolve equivalent path spellings to the same singleton', () => {
      const baseDir = makeTempDir('pd-inv1-singleton-');
      tempDirs.push(baseDir);

      const trailingArb = process.platform === 'win32'
        ? fc.constantFrom('', '/', '\\', '//')
        : fc.constantFrom('', '/', '//', '/.');

      fc.assert(
        fc.property(
          fc.boolean(),
          fc.boolean(),
          trailingArb,
          (useForwardSlash, toggleCase, trailingSep) => {
            WorkspaceContext.clearCache();

            let variant = baseDir;
            if (process.platform === 'win32') {
              variant = useForwardSlash
                ? baseDir.replace(/\\/g, '/')
                : baseDir.replace(/\//g, '\\');
              if (toggleCase) {
                variant = flipPathCasing(variant);
              }
            }
            variant = `${variant}${trailingSep}`;

            const ctxA = WorkspaceContext.fromHookContext({ workspaceDir: baseDir });
            const ctxB = WorkspaceContext.fromHookContext({ workspaceDir: variant });
            expect(ctxB).toBe(ctxA);

            const trajA = TrajectoryRegistry.get(baseDir);
            const trajB = TrajectoryRegistry.get(variant);
            expect(trajB).toBe(trajA);

            WorkspaceContext.dispose(variant);
            const ctxAfterDispose = WorkspaceContext.fromHookContext({ workspaceDir: baseDir });
            expect(ctxAfterDispose).not.toBe(ctxA);
          },
        ),
        { numRuns: 20 },
      );
    });

    it('normalizeWorkspaceKey canonicalizes Windows drive/case/slash/trailing-sep and UNC variants on all platforms', () => {
      const segArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}$/);
      fc.assert(
        fc.property(
          segArb,
          segArb,
          fc.constantFrom('/', '\\'),
          fc.constantFrom('', '/', '\\', '//', '\\\\'),
          (dirA, dirB, sep, trailing) => {
            const canonicalWin = normalizeWorkspaceKey(`C:\\${dirA}\\${dirB}`, 'win32');
            const variantWin = normalizeWorkspaceKey(
              `${flipPathCasing(`c:${sep}${dirA}${sep}${dirB}`)}${trailing}`,
              'win32',
            );
            expect(variantWin).toBe(canonicalWin);

            const canonicalUnc = normalizeWorkspaceKey(`\\\\Server\\Share\\${dirA}`, 'win32');
            const variantUnc = normalizeWorkspaceKey(
              `\\\\${flipPathCasing('server')}\\${flipPathCasing('share')}${sep}${flipPathCasing(dirA)}${trailing}`,
              'win32',
            );
            expect(variantUnc).toBe(canonicalUnc);
          },
        ),
        { numRuns: 40 },
      );
    });

    it('normalizeWorkspacePath strips /memory and /docs suffixes regardless of Windows case or trailing separators', () => {
      const suffixArb = fc.constantFrom(
        'memory',
        'MEMORY',
        'Memory',
        'docs',
        'DOCS',
        'Docs',
      );
      const sepArb = fc.constantFrom('/', '\\');
      const trailingArb = fc.constantFrom('', '/', '\\');

      fc.assert(
        fc.property(
          fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/),
          suffixArb,
          sepArb,
          trailingArb,
          (projectName, suffix, sep, trailing) => {
            const winRoot = `C:\\Work\\${projectName}`;
            const input = `${winRoot}${sep}${suffix}${trailing}`;
            const normalized = normalizeWorkspacePath(input);
            expect(normalized.toLowerCase()).toBe(winRoot.toLowerCase());
          },
        ),
        { numRuns: 40 },
      );
    });
  });

  it.skipIf(process.platform === 'win32')('preserves distinct POSIX directory names with a terminal space or backslash', () => {
    const root = makeTempDir('pd-posix-workspace-spelling-');
    tempDirs.push(root);
    const plain = path.join(root, 'project');
    const spaced = plain + ' ';
    const backslash = plain + '\\';
    for (const dir of [plain, spaced, backslash]) fs.mkdirSync(dir);
    expect(normalizeWorkspacePath(backslash)).toBe(backslash);
    expect(new Set([plain, spaced, backslash].map((dir) => normalizeWorkspaceKey(dir))).size).toBe(3);
    expect(new Set([plain, spaced, backslash].map((dir) => TrajectoryRegistry.get(dir))).size).toBe(3);
  });

  describe('Invariant 1b: WorkspaceContext.dispose() closes all SQLite handles (no handle leak)', () => {
    it('disposing WorkspaceContext closes ledger and receipt-metadata SQLite connections so workspace can be deleted cleanly', () => {
      const wsDir = makeTempDir('pd-inv1-dispose-');
      tempDirs.push(wsDir);

      // Bootstrap state.db and trajectory.db as runtime entrypoints use bootstrapIfMissing: false
      primeOpenclawTestDatabases(wsDir);

      const variant = process.platform === 'win32'
        ? `${flipPathCasing(wsDir.replace(/\\/g, '/'))}/`
        : `${wsDir}/`;

      const wctx = WorkspaceContext.fromHookContext({ workspaceDir: wsDir });
      // Open trajectory DB
      expect(wctx.trajectory.isOpen).toBe(true);
      // Open principle-application-ledger SqliteConnection via BOTH canonical and variant spellings
      const recordedA = recordPrincipleApplication(wsDir, {
        principleId: 'P-DISPOSE-1',
        channel: 'prompt',
        level: 'presence',
        kind: 'prompt_injected',
        sessionId: 'sess-dispose',
      });
      const recordedB = recordPrincipleApplication(variant, {
        principleId: 'P-DISPOSE-2',
        channel: 'prompt',
        level: 'presence',
        kind: 'prompt_injected',
        sessionId: 'sess-dispose',
      });
      expect(recordedA).toBe(true);
      expect(recordedB).toBe(true);
      // Open principle-receipt-metadata SqliteConnection via BOTH spellings
      loadPrincipleReceiptMetadata(wsDir, 'rule-1', 'P-DISPOSE-1');
      loadPrincipleReceiptMetadata(variant, 'rule-2', 'P-DISPOSE-2');

      // Dispose via WorkspaceContext ONLY (without calling test-only clear*Cache helpers)
      WorkspaceContext.dispose(variant);

      // On Windows, any unclosed SqliteConnection locks .pd/state.db and throws EBUSY on rmSync.
      expect(() => fs.rmSync(wsDir, { recursive: true, force: false })).not.toThrow();
      expect(fs.existsSync(wsDir)).toBe(false);
    });
  });

  describe('Invariant 2a: session-tracker bounded memory', () => {
    it('keeps tracked sessions strictly bounded without manual garbageCollectSessions calls', () => {
      const createdIds: string[] = [];
      try {
        const totalToCreate = 1200;
        for (let i = 0; i < totalToCreate; i++) {
          const sid = `prop-mem-sess-${i}`;
          createdIds.push(sid);
          trackSessionControlActivity(sid, `/ws-mem-${i % 3}`);
        }
        // Must enforce a bounded cap (<= 1000) automatically
        expect(listSessions().length).toBeLessThanOrEqual(1000);
      } finally {
        for (const sid of createdIds) {
          clearSession(sid);
        }
      }
    });

    it('eviction terminates cleanly even if existing sessions have NaN lastActivityAt', () => {
      const createdIds: string[] = [];
      try {
        for (let i = 0; i < 1000; i++) {
          const sid = `prop-nan-sess-${i}`;
          createdIds.push(sid);
          seedSessionForTest(sid, `/ws-nan-${i % 2}`, Number.NaN);
        }
        const extraSid = 'prop-nan-sess-overflow';
        createdIds.push(extraSid);
        trackSessionControlActivity(extraSid, '/ws-nan-0');
        expect(listSessions().length).toBeLessThanOrEqual(1000);
        expect(getSession(extraSid, '/ws-nan-0')).toBeDefined();
      } finally {
        for (const sid of createdIds) {
          clearSession(sid);
        }
      }
    });
  });

  describe('Invariant 3b: session-tracker strict multi-workspace isolation', () => {
    it('same sessionId in two distinct workspaces never collides or leaks state', () => {
      const segArb = fc.stringMatching(/^[a-z0-9]{2,8}$/);
      fc.assert(
        fc.property(
          segArb,
          segArb,
          segArb,
          fc.array(segArb, { minLength: 1, maxLength: 4 }),
          fc.array(segArb, { minLength: 1, maxLength: 4 }),
          (wsASeg, wsBSeg, sidSeg, principlesA, principlesB) => {
            fc.pre(wsASeg !== wsBSeg);
            const wsA = path.resolve(os.tmpdir(), `pd-iso-a-${wsASeg}`);
            const wsB = path.resolve(os.tmpdir(), `pd-iso-b-${wsBSeg}`);
            const sid = `shared-sid-${sidSeg}`;

            try {
              setInjectedPrincipleIds(sid, principlesA, wsA, principlesA.map((p) => `act-a-${p}`));
              trackBlock(sid, wsA);

              // Workspace B must NOT see workspace A's session before writing its own
              expect(getSession(sid, wsB)).toBeUndefined();
              expect(getInjectedPrincipleIds(sid, wsB)).toBeUndefined();
              expect(listSessions(wsB).some((s) => s.sessionId === sid)).toBe(false);

              // Writing to workspace B must not overwrite workspace A.
              // (R6: the pairing reader getInjectedActivationIds is retired —
              // run-scoped receipts read persisted deliveries now — so the
              // pairing-isolation half of this invariant asserts the stored
              // state the writer produced, through the same getSession view.)
              setInjectedPrincipleIds(sid, principlesB, wsB, principlesB.map((p) => `act-b-${p}`));
              expect(getInjectedPrincipleIds(sid, wsA)).toEqual(principlesA);
              expect(getSession(sid, wsA)?.injectedActivationIds).toEqual(principlesA.map((p) => `act-a-${p}`));
              expect(getInjectedPrincipleIds(sid, wsB)).toEqual(principlesB);
              expect(getSession(sid, wsB)?.injectedActivationIds).toEqual(principlesB.map((p) => `act-b-${p}`));
              expect(getSession(sid, wsA)?.blockedAttempts).toBe(1);
              expect(getSession(sid, wsB)?.blockedAttempts).toBe(0);
            } finally {
              clearSession(sid);
            }
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  describe('Invariant 3c: principle-application-ledger per-workspace retention sweep isolation', () => {
    it('sweeping retention in workspace A does not starve workspace B retention sweep', () => {
      const wsA = makeTempDir('pd-inv3-ret-a-');
      const wsB = makeTempDir('pd-inv3-ret-b-');
      tempDirs.push(wsA, wsB);

      // Bootstrap state.db in both workspaces
      primeOpenclawTestDatabases(wsA);
      primeOpenclawTestDatabases(wsB);

      // Seed both workspaces
      expect(recordPrincipleApplication(wsA, {
        principleId: 'P-A',
        channel: 'prompt',
        level: 'presence',
        kind: 'prompt_injected',
        sessionId: 's-a',
      })).toBe(true);

      // Backdate a row in workspace B by 400 days (far past retention window)
      expect(recordPrincipleApplication(wsB, {
        principleId: 'P-B-OLD',
        channel: 'prompt',
        level: 'presence',
        kind: 'prompt_injected',
        sessionId: 's-b-old',
      })).toBe(true);

      // Close caches so we can inspect/backdate cleanly, then re-open A first
      clearPrincipleApplicationLedgerCache();

      // Directly backdate P-B-OLD in wsB's state.db using better-sqlite3 via SqliteConnection
      // Wait: we can use WorkspaceContext or Database directly
      const stateDbB = path.join(wsB, '.pd', 'state.db');
      expect(fs.existsSync(stateDbB)).toBe(true);

      // Use dynamic import of better-sqlite3 to backdate wsB's old row
      return import('better-sqlite3').then(({ default: Database }) => {
        const dbB = new Database(stateDbB);
        try {
          dbB.prepare("UPDATE principle_applications SET created_at = '2020-01-01T00:00:00.000Z' WHERE principle_id = 'P-B-OLD'").run();
        } finally {
          dbB.close();
        }

        // Now trigger a write in wsA FIRST (sets wsA's retention sweep clock)
        expect(recordPrincipleApplication(wsA, {
          principleId: 'P-A-2',
          channel: 'prompt',
          level: 'presence',
          kind: 'prompt_injected',
          sessionId: 's-a-2',
        })).toBe(true);

        // Immediately trigger a write in wsB — wsB has NOT swept yet, so P-B-OLD MUST be deleted!
        expect(recordPrincipleApplication(wsB, {
          principleId: 'P-B-NEW',
          channel: 'prompt',
          level: 'presence',
          kind: 'prompt_injected',
          sessionId: 's-b-new',
        })).toBe(true);

        clearPrincipleApplicationLedgerCache();
        const verifyDbB = new Database(stateDbB, { readonly: true });
        try {
          const oldRow = verifyDbB.prepare("SELECT principle_id FROM principle_applications WHERE principle_id = 'P-B-OLD'").get();
          const newRow = verifyDbB.prepare("SELECT principle_id FROM principle_applications WHERE principle_id = 'P-B-NEW'").get();
          expect(oldRow).toBeUndefined();
          expect(newRow).toBeDefined();
        } finally {
          verifyDbB.close();
        }
      });
    });
  });

  describe('Invariant 5a: experiment-workspace-guard adversarial paths (ERR-146 / ERR-195)', () => {
    it('rejects traversal, sibling prefix collisions, and undeclared workspaces inside experiment root', () => {
      const rootDir = makeTempDir('pd-inv5-exp-root-');
      const declaredWs = path.join(rootDir, 'workspace-declared');
      const otherWs = path.join(rootDir, 'workspace-other');
      const siblingRoot = `${rootDir}-evil`;
      fs.mkdirSync(declaredWs, { recursive: true });
      fs.mkdirSync(otherWs, { recursive: true });
      fs.mkdirSync(siblingRoot, { recursive: true });
      tempDirs.push(rootDir, siblingRoot);

      const env: NodeJS.ProcessEnv = {
        PD_EXPERIMENT_ROOT: rootDir,
        PD_WORKSPACE_DIR: declaredWs,
      };

      const segArb = fc.stringMatching(/^[a-z0-9_-]{1,10}$/);
      fc.assert(
        fc.property(segArb, (seg) => {
          // Traversal escaping root
          const escaped = path.join(declaredWs, '..', '..', '..', seg);
          expect(describeExperimentWorkspaceViolation(escaped, env)?.reason).toBe('workspace_outside_experiment_root');
          expect(() => assertExperimentPathInsideRoot(escaped, 'Test', env)).toThrow();

          // Sibling prefix collision (e.g. /tmp/pd-inv5-exp-root-xxx-evil/seg)
          const siblingTarget = path.join(siblingRoot, seg);
          expect(describeExperimentWorkspaceViolation(siblingTarget, env)?.reason).toBe('workspace_outside_experiment_root');
          expect(() => assertExperimentPathInsideRoot(siblingTarget, 'Test', env)).toThrow();

          // Inside root, existing directory, but NOT declared workspace
          expect(describeExperimentWorkspaceViolation(otherWs, env)?.reason).toBe('workspace_not_declared_experiment_workspace');

          // Declared workspace itself passes (including slash/case variants on Windows)
          const declaredVariant = process.platform === 'win32'
            ? flipPathCasing(declaredWs.replace(/\\/g, '/'))
            : declaredWs;
          expect(describeExperimentWorkspaceViolation(declaredVariant, env)).toBeNull();
          expect(() => assertExperimentPathInsideRoot(declaredVariant, 'Test', env)).not.toThrow();
        }),
        { numRuns: 30 },
      );

      // Relative PD_EXPERIMENT_ROOT fails closed
      expect(describeExperimentWorkspaceViolation(declaredWs, { PD_EXPERIMENT_ROOT: 'relative/root' })?.reason).toBe('experiment_root_not_absolute');
      // Non-existent directory inside root fails closed
      const missingInside = path.join(rootDir, 'does-not-exist');
      expect(describeExperimentWorkspaceViolation(missingInside, { PD_EXPERIMENT_ROOT: rootDir })?.reason).toBe('workspace_missing');
      // Throwing form agrees with describeExperimentWorkspaceViolation
      const prevRoot = process.env.PD_EXPERIMENT_ROOT;
      const prevWs = process.env.PD_WORKSPACE_DIR;
      try {
        process.env.PD_EXPERIMENT_ROOT = rootDir;
        process.env.PD_WORKSPACE_DIR = declaredWs;
        expect(() => assertExperimentWorkspaceIsolation(declaredWs, 'Test')).not.toThrow();
        expect(() => assertExperimentWorkspaceIsolation(siblingRoot, 'Test')).toThrow();
      } finally {
        if (prevRoot === undefined) delete process.env.PD_EXPERIMENT_ROOT;
        else process.env.PD_EXPERIMENT_ROOT = prevRoot;
        if (prevWs === undefined) delete process.env.PD_WORKSPACE_DIR;
        else process.env.PD_WORKSPACE_DIR = prevWs;
      }
    });
  });

  describe('Invariant 5b: session-tracker paired-array isolation (ERR-147)', () => {
    it('mutating input or returned injectedPrincipleIds / injectedActivationIds never corrupts stored state or index alignment', () => {
      const idArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
      fc.assert(
        fc.property(
          fc.array(fc.tuple(idArb, idArb), { minLength: 0, maxLength: 8 }),
          idArb,
          (pairs, wsSeg) => {
            const wsDir = path.resolve(os.tmpdir(), `pd-pair-${wsSeg}`);
            const sid = `pair-sess-${wsSeg}`;
            const pIds = pairs.map(([p]) => p);
            const aIds = pairs.map(([, a]) => a);
            const expectedP = [...pIds];
            const expectedA = [...aIds];

            try {
              setInjectedPrincipleIds(sid, pIds, wsDir, aIds);
              // Mutate caller input arrays after write
              pIds.push('MUTATED-INPUT-P');
              aIds.reverse();

              const gotP = getInjectedPrincipleIds(sid, wsDir);
              expect(gotP).toEqual(expectedP);

              // Mutate returned arrays
              (gotP as string[]).push('MUTATED-OUT-P');

              // Mutate listSessions snapshot — both arrays must be cloned
              // TOGETHER (PRI-899) even though the pairing reader itself is
              // retired (R6): listSessions is still a production surface.
              const listed = listSessions(wsDir).find((s) => s.sessionId === sid);
              expect(listed?.injectedPrincipleIds).toEqual(expectedP);
              expect(listed?.injectedActivationIds).toEqual(expectedA);
              listed?.injectedPrincipleIds?.push('MUTATED-LIST-P');
              listed?.injectedActivationIds?.push('MUTATED-LIST-A');

              // Authoritative stored state remains intact and index-aligned.
              // (R6: the pairing copy-reader is retired — run-scoped receipts
              // read persisted deliveries — so the stored state is asserted
              // through getSession, the same live view production has.)
              const afterP = getInjectedPrincipleIds(sid, wsDir);
              const afterState = getSession(sid, wsDir);
              expect(afterP).toEqual(expectedP);
              expect(afterState?.injectedActivationIds).toEqual(expectedA);
              expect(afterState?.injectedPrincipleIds?.length).toBe(afterState?.injectedActivationIds?.length);
            } finally {
              clearSession(sid);
            }
          },
        ),
        { numRuns: 40 },
      );
    });
  });

  describe('Hot-path regression: TrajectoryDatabase.listRecentToolCallSummariesForSession', () => {
    it('keeps the last executed write when more than 200 later reads hide it', () => {
      const workspace = makeTempDir('pd-correction-after-reads-');
      tempDirs.push(workspace);
      const db = TrajectoryRegistry.get(workspace);
      const sessionId = 'correction-after-reads';
      db.recordSession({ sessionId });
      const at = (seconds: number) => new Date(Date.UTC(2026, 11, 18, 0, 0, seconds)).toISOString();
      db.recordToolCall({ sessionId, toolName: 'EDIT', outcome: 'success', createdAt: at(0) });
      db.recordToolCall({ sessionId, toolName: 'write', outcome: 'failure', createdAt: at(2) });
      for (let i = 3; i < 204; i += 1) {
        db.recordToolCall({ sessionId, toolName: 'read', outcome: 'success', createdAt: at(i) });
      }
      db.recordToolCall({ sessionId, toolName: 'write', outcome: 'success', createdAt: at(207) });

      const turns = [{ id: 1, createdAt: at(1) }, { id: 2, createdAt: at(204) }];
      const expectedAnchor = { turnId: 1, reason: 'back_reference_tool_evidence' };
      const calls = db.listRecentToolCallSummariesForSession(sessionId, 200, at(204));
      expect(calls).toHaveLength(201);
      expect(resolveCorrectionAnchor('刚才那次改错了', turns, calls)).toEqual(expectedAnchor);

      db.recordToolCall({ sessionId, toolName: 'write', outcome: 'failure', createdAt: at(204) });
      const withRecentFailure = db.listRecentToolCallSummariesForSession(sessionId, 200, at(204));
      expect(resolveCorrectionAnchor('刚才那次改错了', turns, withRecentFailure)).toEqual(expectedAnchor);
    });

    it('returns bounded chronological { toolName, createdAt } projections without parsing params_json', async () => {
      const wsDir = makeTempDir('pd-hotpath-traj-');
      tempDirs.push(wsDir);
      const db = TrajectoryRegistry.get(wsDir);
      const sessionId = 'sess-hotpath';
      db.recordSession({ sessionId });

      for (let i = 0; i < 15; i++) {
        db.recordToolCall({
          sessionId,
          toolName: i % 2 === 0 ? 'edit' : 'read',
          outcome: 'success',
          paramsJson: { filePath: `src/file-${i}.ts` },
          createdAt: `2026-12-18T00:00:${String(i).padStart(2, '0')}.000Z`,
        });
      }

      // Corrupt params_json directly in SQLite to prove the lightweight projection
      // never reads or JSON.parses params_json.
      const { default: Database } = await import('better-sqlite3');
      const trajPath = path.join(wsDir, '.state', 'trajectory.db');
      const rawDb = new Database(trajPath);
      try {
        rawDb.prepare("UPDATE tool_calls SET params_json = '{not-valid-json' WHERE session_id = ?").run(sessionId);
      } finally {
        rawDb.close();
      }

      const summaries = db.listRecentToolCallSummariesForSession(sessionId, 5);
      expect(summaries).toHaveLength(5);
      expect(summaries[0]).toEqual({
        toolName: 'edit',
        createdAt: '2026-12-18T00:00:10.000Z',
      });
      expect(summaries[4]).toEqual({
        toolName: 'edit',
        createdAt: '2026-12-18T00:00:14.000Z',
      });
      // Returned objects only carry { toolName, createdAt }
      expect(Object.keys(summaries[0]).sort()).toEqual(['createdAt', 'toolName']);
    });
  });
});
