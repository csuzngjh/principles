/** Real shared prompt and adapter assembly against the isolated formal-store fixture. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildActivePrinciplePromptContext } from '@principles/host-runtime';
import { escapeXml } from '@principles/core/prompt-builder';

interface PresenceFixtureModule {
  PRESENCE_FIXTURE: { principleId: string; artifactId: string; activationId: string; text: string };
  seedPresenceFixture: (workspaceDir: string) => Promise<{ stateDbSha256: string }>;
  inspectPresenceFixture: (workspaceDir: string) => Promise<Record<string, unknown> & { ok: boolean }>;
}
interface PresenceConfigModule {
  buildPresencePdConfigText: () => string;
}

const scriptsLib = (name: string): string =>
  new URL(`../../../../scripts/dev/aa-controlled-admission/lib/${name}`, import.meta.url).href;

let tempWorkspaceDir: string;

vi.mock('../../src/core/diagnostician-task-store.js', async () => ({
  getPendingDiagnosticianTasks: vi.fn().mockReturnValue([]),
}));

vi.mock('../../src/core/event-log.js', () => ({
  EventLogService: {
    get: vi.fn().mockReturnValue({
      recordHeartbeatDiagnosis: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordAdaptiveDelivery: vi.fn(),
    }),
  },
}));

vi.mock('../../src/core/workspace-context.js', async () => {
  const { EventLogService } = await import('../../src/core/event-log.js');
  const mockEventLog = EventLogService.get('/mock');
  const context = () => ({
    workspaceDir: tempWorkspaceDir,
    stateDir: path.join(tempWorkspaceDir, '.principles'),
    resolve: (key: string) => path.join(tempWorkspaceDir, '.principles', key),
    trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn().mockReturnValue(1) },
    config: { get: vi.fn() },
    eventLog: mockEventLog,
  });
  return {
    WorkspaceContext: {
      fromHookContext: vi.fn().mockImplementation(context),
      fromHookContextExplicit: vi.fn().mockImplementation(context),
    },
  };
});

vi.mock('../../src/core/session-tracker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/session-tracker.js')>();
  return {
    ...actual,
    getSession: vi.fn().mockReturnValue({ currentGfi: 0 }),
    resetFriction: vi.fn(),
    trackFriction: vi.fn(),
    decayGfi: vi.fn(),
    getGfiDecayElapsed: vi.fn().mockReturnValue(0),
  };
});

vi.mock('../../src/core/path-resolver.js', () => ({
  PathResolver: { getExtensionRoot: vi.fn().mockReturnValue('/fake/extension') },
}));

vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  CorrectionCueLearner: { get: vi.fn().mockReturnValue({ recordTruePositive: vi.fn(), flush: vi.fn() }) },
}));


beforeEach(() => {
  vi.clearAllMocks();
  tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pri1152-fixture-'));
});

afterEach(() => {
  try {
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  } catch {
    // best-effort on Windows
  }
});

async function preparedWorkspace(): Promise<PresenceFixtureModule> {
  const fixture = (await import(scriptsLib('presence-fixture.mjs'))) as PresenceFixtureModule;
  const config = (await import(scriptsLib('presence-config.mjs'))) as PresenceConfigModule;
  fs.mkdirSync(path.join(tempWorkspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), config.buildPresencePdConfigText());
  await fixture.seedPresenceFixture(tempWorkspaceDir);
  return fixture;
}

function ctxFor(runId: string, sessionId: string) {
  return {
    workspaceDir: tempWorkspaceDir,
    trigger: 'user',
    sessionId,
    runId,
    api: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, runtime: {}, config: {} },
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('PRI-1152 isolated-host principle fixture — offline production chain', () => {
  it('pack inspection: formal stores, system_policy authority, no approvals row, single-escaped frozen directive', async () => {
    const fixture = await preparedWorkspace();
    const inspection = await fixture.inspectPresenceFixture(tempWorkspaceDir);
    expect(inspection.ok).toBe(true);
    expect(inspection).toMatchObject({ renderedAuthority: 'system_policy', approvalRows: 0, revisionEpoch: 0 });
  });

  it('fixture → shared route → final prompt contains the directive escaped exactly once', async () => {
    const fixture = await preparedWorkspace();
    const { PRESENCE_FIXTURE } = fixture;
    const escaped = escapeXml(PRESENCE_FIXTURE.text);

    const packed = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    expect(packed.activationIds).toEqual([PRESENCE_FIXTURE.activationId]);

    const runId = 'pri1152-run-r1';
    const sessionId = 'pri1152-session-r1';
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = { prompt: 'x', messages: [], trigger: 'user', sessionId } as unknown as Parameters<typeof handleBeforePromptBuild>[0];
    const result = await handleBeforePromptBuild(event, ctxFor(runId, sessionId), packed);
    const assembled = result?.prependSystemContext ?? '';

    // Escaped exactly once in the final assembly; never raw, never double.
    expect(count(assembled, escaped)).toBe(1);
    expect(count(assembled, escapeXml(escaped))).toBe(0);
    expect(assembled).not.toContain(PRESENCE_FIXTURE.text);
    expect(assembled).not.toContain('<presence>');
    expect(assembled).toContain(`<directive id="${PRESENCE_FIXTURE.principleId}" source="runtime_v2_activation" authority="system_policy">`);
  });
});
