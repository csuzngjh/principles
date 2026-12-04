/** D1: the live OpenClaw Pain hook keeps both authorization and trajectory collaborators. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let lastPainServiceOptions: Record<string, unknown> | null = null;

vi.mock('@principles/core/runtime', async () => {
  const actual = await vi.importActual<typeof import('@principles/core/runtime')>(
    '@principles/core/runtime',
  );
  return {
    ...actual,
    PainToPrincipleService: vi.fn().mockImplementation(function (options: Record<string, unknown>) {
      lastPainServiceOptions = options;
      return {
        recordPain: vi.fn().mockResolvedValue({
          status: 'succeeded',
          painId: 'pain-d1-layer-c',
          taskId: 'diagnosis_pain-d1-layer-c',
          candidateIds: [],
          ledgerEntryIds: [],
          observabilityWarnings: [],
          latencyMs: 1,
        }),
      };
    }),
    PrincipleTreeLedgerAdapter: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

vi.mock('../src/core/pd-config-loader.js', () => ({
  loadPdConfigForPlugin: vi.fn().mockReturnValue({ ok: true, effective: {}, source: 'defaults', warnings: [], errors: [] }),
}));

vi.mock('../src/core/intent-doc-reader-adapter.js', () => ({
  createIntentDocReader: vi.fn().mockReturnValue({ readIntentDoc: vi.fn().mockReturnValue(null) }),
  resolveIntentLang: vi.fn().mockReturnValue('en'),
}));

import { emitPainDetectedEvent } from '../src/hooks/pain.js';
import { SqliteConnection } from '@principles/core/runtime';
import { SystemLogger, disposeAllSystemLoggers } from '../src/core/system-logger.js';
import type { EvolutionLoopEvent } from '../src/core/evolution-types.js';

function makeTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-layerc-d1-'));
}

function makePainEvent(): EvolutionLoopEvent {
  return {
    ts: new Date().toISOString(),
    type: 'pain_detected',
    data: {
      painId: 'pain_d1_layer_c_001',
      painType: 'tool_failure',
      source: 'write',
      reason: 'D1 wiring probe',
      score: 75,
      sessionId: 'sess-d1-001',
    },
  } as EvolutionLoopEvent;
}

describe('Layer C — plugin hook entry wires authorization + trajectory reader', () => {
  let workspaceDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  const listUserTurns = vi.fn().mockReturnValue([]);
  const listAssistantTurns = vi.fn().mockReturnValue([]);

  beforeEach(() => {
    vi.clearAllMocks();
    lastPainServiceOptions = null;
    workspaceDir = makeTempWorkspace();
    // Bootstrap state.db so the real trigger/triage controllers (which the
    // hook invokes BEFORE constructing the service) find their tables — same
    // priming discipline as pain-dead-letter.test.ts.
    const prime = new SqliteConnection({ workspaceDir });
    prime.getDb();
    prime.close();
    disposeAllSystemLoggers();
    logSpy = vi.spyOn(SystemLogger, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy?.mockRestore();
    disposeAllSystemLoggers();
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    } catch {
      // best-effort on Windows
    }
  });

  it('hooks/pain.ts passes a WorkspaceContext.trajectory-backed reader AND a source-material authorization', async () => {
    const wctx = {
      workspaceDir,
      stateDir: path.join(workspaceDir, '.state'),
      evolutionReducer: { emitSync: vi.fn() },
      trajectory: {
        listUserTurnsForSession: listUserTurns,
        listAssistantTurns: listAssistantTurns,
      },
    };
    await emitPainDetectedEvent(wctx as never, makePainEvent());

    expect(lastPainServiceOptions).toBeTruthy();
    const reader = lastPainServiceOptions!.trajectoryTurnReader as Record<string, unknown> | undefined;
    expect(reader).toBeTruthy();
    expect(typeof reader!.listUserTurnsForSession).toBe('function');
    expect(typeof reader!.listAssistantTurns).toBe('function');
    // the reader actually delegates to WorkspaceContext.trajectory
    reader!.listUserTurnsForSession('sess-d1-001');
    expect(listUserTurns).toHaveBeenCalledWith('sess-d1-001');

    const authz = lastPainServiceOptions!.sourceMaterialAuthorization as
      | { isHostSourceMaterialAuthorized?: unknown }
      | undefined;
    expect(authz).toBeTruthy();
    expect(typeof authz!.isHostSourceMaterialAuthorized).toBe('function');
  });
});
