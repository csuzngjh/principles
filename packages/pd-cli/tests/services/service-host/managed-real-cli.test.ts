/**
 * REAL-CLI integration: the managed Service Host adapters drive the REAL
 * built pd-cli `codex|workbuddy worker --once --json --workspace` entry in
 * a fully sandboxed service_host_owned install (identity, host roots and
 * CLI-home all inside a temp home; the allowlist env pins HOME/USERPROFILE
 * so the child can never resolve outside the sandbox). Covers real cycles,
 * service_host liveness attribution, workspace mutex convergence for
 * concurrent bounded entries, cancellation, and lock release.
 *
 * The CLI entry points at THIS worktree's built dist via the test-only
 * resolveCliEntry probe; PRODUCTION always resolves the active-release
 * install (worker-adapter.ts, task §7.4). Skipped when dist is not built.
 */
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, createRuntimeStateHandle, getDefaultPdConfig } from '@principles/core/runtime';
import Database from 'better-sqlite3';
import { runServiceManagedOnce } from '../../../src/services/service-host/managed-run.js';
import { createCodexWorkerAdapter } from '../../../src/services/service-host/worker-adapter-codex.js';
import { serviceRunStatusPath } from '../../../src/services/service-host/status/service-run-status.js';

const PD_CLI_DIST_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist', 'index.js');
const hasDist = existsSync(PD_CLI_DIST_ENTRY);

const dirs: string[] = [];
const modelServers: Server[] = [];
function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pd-sh-real-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(modelServers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Sandbox install: manifest + active record + an (empty) codex home for clean catch-up. */
function sandboxInstall(home: string, workspaces: string[]): void {
  const pdDir = path.join(home, '.pd');
  mkdirSync(pdDir, { recursive: true });
  const manifestFile = path.join(pdDir, 'install.json');
  const activeFile = path.join(pdDir, 'active.json');
  const backgroundExecutions = Object.fromEntries(workspaces.map((workspaceDir) => [workspaceDir, {
    state: 'service_host_owned',
    effectiveOwner: 'service_host',
    generation: 1,
    operationId: null,
    previousOwner: null,
    targetOwner: null,
    updatedAt: '2026-11-20T00:00:00.000Z',
  }]));
  writeFileSync(manifestFile, JSON.stringify({ layoutVersion: 1, mode: 'canonical', hosts: ['codex', 'workbuddy'], workspaces, backgroundExecutions }), 'utf8');
  writeFileSync(activeFile, JSON.stringify({
    schemaVersion: 1, generation: 5, releaseId: 'bundled-9.9.9-real', releaseMetadataDigest: 'a'.repeat(64),
    previousReleaseId: null, transactionId: 'txn-real-1', productVersion: '9.9.9',
  }), 'utf8');
  const codexHome = path.join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
}

/**
 * Credential-shaped env NAME (F4 review fix): deliberately NOT matching the
 * generic credential pattern (`*_API_KEY|*_KEY|*_TOKEN|...`) — the child can
 * only receive it through the config-derived `apiKeyEnv` allowlist, proving
 * that path end-to-end through the real CLI. The value is inert.
 */
const SHADOW_TEST_PROFILE_ENV = 'PD_SHADOW_TEAM_AUTH';
const SHADOW_TEST_PROFILE = 'pd.shadow-test';

async function startRejectingModel(authorizationHeaders: Array<string | undefined>): Promise<string> {
  const server = createServer((request, response) => {
    authorizationHeaders.push(request.headers.authorization);
    request.resume();
    // Exercise the real adapter failure path without socket timeouts or a provider.
    response.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ error: { message: 'intentional fixture rejection' } }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  modelServers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Model fixture has no TCP address');
  return `http://127.0.0.1:${address.port}/v1`;
}

/** A workspace with a VALID config (defaults + host flag on + ready profile), trajectory store and state store. */
async function workspaceWithConfig(
  home: string, workspaceName: string, hostFlag: 'host.codex' | 'host.workbuddy',
  authorizationHeaders: Array<string | undefined> = [],
): Promise<string> {
  const ws = path.join(home, workspaceName);
  const pdDir = path.join(ws, '.pd');
  const semanticsDir = path.join(pdDir, 'host-tool-semantics');
  mkdirSync(semanticsDir, { recursive: true });
  const hostKind = hostFlag === 'host.codex' ? 'codex' : 'workbuddy';
  const declarationFile = path.join(semanticsDir, `${hostKind}.json`);
  // A VALID declaration (the saveHostToolDeclaration payload shape, F2):
  // since the review fix the binding-evidence probe VALIDATES the content,
  // so a bare `{hostKind}` file no longer admits the adapter.
  writeFileSync(declarationFile, JSON.stringify({
    version: 2,
    hostKind,
    mappings: [{ rawToolName: 'Read', canonicalKind: 'read' }],
    declaredAt: '2026-11-21T00:00:00.000Z',
  }), 'utf8');
  const config = getDefaultPdConfig();
  const features = config.features as Record<string, { enabled?: boolean }>;
  if (features[hostFlag] !== undefined) features[hostFlag].enabled = true;
  // A ready runtime profile so the downstream consumer resolves instead of
  // degrading with runtime_config_error (same discipline as WB fixtures).
  (config.runtimeProfiles as Record<string, unknown>)[SHADOW_TEST_PROFILE] = {
    type: 'pi-ai', provider: 'test-provider', model: 'test-model',
    apiKeyEnv: SHADOW_TEST_PROFILE_ENV, baseUrl: await startRejectingModel(authorizationHeaders),
    maxRetries: 0, timeoutMs: 2_000,
  };
  config.internalAgents.defaultRuntime = SHADOW_TEST_PROFILE;
  const configFile = path.join(pdDir, 'config.yaml');
  writeFileSync(configFile, JSON.stringify(config), 'utf8');
  const stateDir = path.join(ws, '.state');
  mkdirSync(stateDir, { recursive: true });
  const trajectory = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory);
  trajectory.close();
  const handle = await createRuntimeStateHandle({ workspaceDir: ws, readonly: false, bootstrapIfMissing: true });
  await handle.close().catch(() => undefined);
  return ws;
}

/** Seed one pending diagnostician task that is actually EXECUTABLE (F10): the
 * worker's bridge validates the persisted payload (diagnostic_payload_invalid
 * on bare rows), so the seed carries the minimal legacy-normalizable
 * diagnosticJson the real admission path persists. */
async function seedPendingTask(ws: string, taskId: string): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir: ws, readonly: false, bootstrapIfMissing: true });
  try {
    await handle.stateManager.createTask({
      taskId,
      taskKind: 'diagnostician',
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
      inputRef: `pd-shadow-test:${taskId}`,
      diagnosticJson: JSON.stringify({
        sourcePainId: `pain_${taskId}`,
        // 'manual' = the owner-reported source the legacy normalization
        // branch recognizes (a made-up source name would infer
        // automatic_hook provenance and the execution gate would skip it).
        source: 'manual',
        reasonSummary: 'fixture: review-concurrency task seed',
        painId: `pain_${taskId}`,
      }),
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function taskState(ws: string, taskId: string): Promise<{ status: string; attemptCount: number }> {
  const handle = await createRuntimeStateHandle({ workspaceDir: ws, readonly: true });
  try {
    const tasks = await handle.stateManager.listTasks({ taskKind: 'diagnostician' });
    const task = tasks.find((t) => t.taskId === taskId);
    if (task === undefined) throw new Error(`task ${taskId} vanished`);
    return { status: task.status, attemptCount: task.attemptCount };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const cliEntryProbe = { resolveCliEntry: () => ({ kind: 'entry' as const, entry: PD_CLI_DIST_ENTRY, source: 'canonical' as const }) };

beforeAll(() => {
  // The inert credential reaches the worker through the profile allowlist.
  process.env[SHADOW_TEST_PROFILE_ENV] = 'fixture-inert-value';
});
afterAll(() => {
  delete process.env[SHADOW_TEST_PROFILE_ENV];
});

describe.skipIf(!hasDist)('real CLI cycles through the shadow adapters', () => {
  it('T11a+T12 Codex: a real --once cycle completes, records service_host driver liveness and a truthful outcome', async () => {
    const home = tempHome();
    const ws = await workspaceWithConfig(home, 'real-codex-ws', 'host.codex');
    sandboxInstall(home, [ws]);
    const result = await runServiceManagedOnce({
      triggerSource: 'manual',
      trustedHomeDir: home,
      timeoutMs: 120_000,
      probes: cliEntryProbe,
    });
    if (!result.ok || result.outcome !== 'completed') {
      throw new Error(`expected completed, got: ${JSON.stringify(result).slice(0, 600)}`);
    }
    expect(result.executions[0]?.admission).toBe('executed');
    const execution = result.executions[0]?.execution;
    expect(execution).toBeDefined();
    // The REAL CLI produced the result — no injected spawn.
    expect(execution?.worker.cliEntry).toBe(PD_CLI_DIST_ENTRY);
    expect(['cycle_completed', 'cycle_completed_without_business_progress', 'degraded']).toContain(execution?.cycleOutcome);
    expect(execution?.worker.exitCode).toBe(0);
    // T12: the new three-way driver identity landed in the real liveness file.
    const livenessFile = path.join(ws, '.state', 'codex-worker-liveness.json');
    const liveness = JSON.parse(readFileSync(livenessFile, 'utf8')) as { lastCycleDriver?: string; lastInvocationId?: string };
    expect(liveness.lastCycleDriver).toBe('service_host');
    // F13: the coordinator invocation id is recorded by the real worker and
    // read back through the adapter health projection — the correlation loop
    // closes on the REAL CLI path.
    expect(liveness.lastInvocationId).toBe(execution?.invocationId);
    expect(execution?.health.lastInvocationId).toBe(execution?.invocationId);
    // The status file persisted the managed section.
    const statusFile = serviceRunStatusPath(path.join(home, '.pd'));
    const persisted = JSON.parse(readFileSync(statusFile, 'utf8')) as { dryRun: boolean; managed?: unknown };
    expect(persisted.dryRun).toBe(false);
    expect(persisted.managed).toBeDefined();
  }, 180_000);

  it('T11b+T12 WorkBuddy: a real --once cycle completes and writes the NEW workbuddy liveness record', async () => {
    const home = tempHome();
    const ws = await workspaceWithConfig(home, 'real-wb-ws', 'host.workbuddy');
    sandboxInstall(home, [ws]);
    const result = await runServiceManagedOnce({
      triggerSource: 'manual',
      trustedHomeDir: home,
      timeoutMs: 120_000,
      probes: cliEntryProbe,
    });
    if (!result.ok || result.outcome !== 'completed') {
      throw new Error(`expected completed, got: ${JSON.stringify(result).slice(0, 600)}`);
    }
    expect(result.executions[0]?.admission).toBe('executed');
    const execution = result.executions[0]?.execution;
    expect(execution?.worker.exitCode).toBe(0);
    expect(execution?.hostKind).toBe('workbuddy');
    // The liveness file that did NOT exist before this change.
    const livenessFile = path.join(ws, '.state', 'workbuddy-worker-liveness.json');
    const liveness = JSON.parse(readFileSync(livenessFile, 'utf8')) as {
      lastCycleDriver?: string; lastCycleCompletedAt?: string; lastCycleMode?: string; lastInvocationId?: string;
    };
    expect(liveness.lastCycleDriver).toBe('service_host');
    expect(typeof liveness.lastCycleCompletedAt).toBe('string');
    expect(liveness.lastCycleMode).toMatch(/^(ready|degraded)$/);
    // F13: invocation-id correlation on the WorkBuddy path too.
    expect(liveness.lastInvocationId).toBe(execution?.invocationId);
  }, 180_000);

  it('concurrency: executability proven first, then two PARALLEL real bounded entries — the workspace mutex admits exactly ONE consumer and the lease still prevents any double claim', async () => {
    const home = tempHome();
    const authorizationHeaders: Array<string | undefined> = [];
    const ws = await workspaceWithConfig(home, 'concurrent-ws', 'host.codex', authorizationHeaders);
    sandboxInstall(home, [ws]);
    // Probe task: proves the pipeline can actually reach the lease/execution
    // boundary on this workspace (F10 review fix — the race phase below must
    // not be allowed to "pass" because the task was never executable).
    const probeTaskId = 'concurrency-fixture-probe';
    const raceTaskId = 'concurrency-fixture-race';
    await seedPendingTask(ws, probeTaskId);
    await seedPendingTask(ws, raceTaskId);
    const adapter = createCodexWorkerAdapter();
    const runOne = (invocation: string): Promise<{ cycleOutcome: string; invocationId: string }> => adapter.executeOnce({
      workspaceDir: ws,
      activeRelease: { present: true, readable: true, valid: true, verdict: 'ok' },
      invocationId: invocation,
      timeoutMs: 120_000,
      identity: {
        pdHome: path.join(home, '.pd'), homeDir: home, homeSource: 'injected',
        manifestPath: path.join(home, '.pd', 'install.json'), activeRecordPath: path.join(home, '.pd', 'active.json'),
        hostRoots: { openclawHome: path.join(home, '.openclaw'), codexHome: path.join(home, '.codex'), workbuddyConfigDir: path.join(home, '.workbuddy') },
        mode: 'production',
        environment: { inheritedExperimentRoot: false, experimentRootStripped: false, ignoredIdentityEnvVars: [], inheritedHostRootEnvVars: [], ignoredHostRootEnvVars: [] },
      },
      // The allowlist picks VALUES from the inherited env by the config
      // derived credential NAMES — an empty inherited env means the worker
      // child runs without the profile credential (readiness not_ready), so
      // the fixture supplies the value explicitly (F4 end-to-end).
      inheritedEnv: { PD_SHADOW_TEAM_AUTH: 'fixture-inert-value' },
      probes: cliEntryProbe,
    });
    // ── Pre-flight: ONE sequential cycle executes ONE of the seeded tasks ──
    // (which one is picked depends on equal updated_at ordering — the
    // invariant is the TOTAL, not the identity of the claimed task).
    const preflight = await runOne('conc-preflight');
    expect(['cycle_completed', 'cycle_completed_without_business_progress', 'degraded']).toContain(preflight.cycleOutcome);
    const probeState = await taskState(ws, probeTaskId);
    const raceStatePreflight = await taskState(ws, raceTaskId);
    // F10: the pipeline can actually reach the lease/execution boundary —
    // exactly ONE task was claimed and attempted (≥1 attempt, no longer
    // pending); the other is untouched.
    const attemptsAfterPreflight = probeState.attemptCount + raceStatePreflight.attemptCount;
    expect(attemptsAfterPreflight).toBe(1);
    const claimedAfterPreflight =
      (probeState.status !== 'pending' ? 1 : 0) + (raceStatePreflight.status !== 'pending' ? 1 : 0);
    expect(claimedAfterPreflight).toBe(1);
    const preflightRequests = authorizationHeaders.length;
    expect(preflightRequests).toBeGreaterThan(0);
    expect(new Set(authorizationHeaders)).toEqual(new Set(['Bearer fixture-inert-value']));
    // ── Race: two PARALLEL real cycles, one eligible task left (the task
    // claimed in pre-flight is now inside its retry_wait backoff, skipped by
    // both) ──
    const [first, second] = await Promise.all([runOne('conc-a'), runOne('conc-b')]);
    for (const outcome of [first.cycleOutcome, second.cycleOutcome]) {
      expect(['cycle_completed', 'cycle_completed_without_business_progress', 'paused', 'degraded']).toContain(outcome);
    }
    // The Service-Host-only ordering is mutex first, lease second: the loser
    // is normally paused before consuming, and the winner is the only cycle
    // that can even reach the task lease. Across both racing entries exactly
    // ONE further claim happened (total attempts 1 → 2), and NO task was ever
    // attempted twice — a double claim would show an attemptCount of 2.
    const probeStateRace = await taskState(ws, probeTaskId);
    const raceState = await taskState(ws, raceTaskId);
    expect(probeStateRace.attemptCount + raceState.attemptCount).toBe(2);
    expect(probeStateRace.attemptCount).toBeLessThanOrEqual(1);
    expect(raceState.attemptCount).toBeLessThanOrEqual(1);
    expect(authorizationHeaders.length).toBeGreaterThan(preflightRequests);
    expect(new Set(authorizationHeaders)).toEqual(new Set(['Bearer fixture-inert-value']));
  }, 240_000);

  it('F11: an aborted coordinator signal cancels the in-flight real worker child, persists the truthful outcome and releases the lock', async () => {
    const home = tempHome();
    const ws = await workspaceWithConfig(home, 'abort-ws', 'host.codex');
    sandboxInstall(home, [ws]);
    const controller = new AbortController();
    // Abort mid-cycle: the real worker takes ~1s, abort fires at ~200ms.
    setTimeout(() => controller.abort(), 200);
    const result = await runServiceManagedOnce({
      triggerSource: 'manual',
      trustedHomeDir: home,
      timeoutMs: 120_000,
      signal: controller.signal,
      probes: cliEntryProbe,
    });
    expect(result.ok && result.outcome === 'completed').toBe(true);
    if (!result.ok || result.outcome !== 'completed') return;
    const execution = result.executions[0]?.execution;
    expect(execution?.cycleOutcome).toBe('cancelled');
    expect(execution?.worker.cancelled).toBe(true);
    // The persisted status records the same truthful outcome.
    const statusFile = serviceRunStatusPath(path.join(home, '.pd'));
    const persisted = JSON.parse(readFileSync(statusFile, 'utf8')) as {
      managed?: { executions?: { workspaceState?: string; execution?: { cycleOutcome?: string } }[] };
    };
    expect(persisted.managed?.executions?.[0]?.execution?.cycleOutcome).toBe('cancelled');
    // Lock released: a subsequent managed run on the same install succeeds.
    const next = await runServiceManagedOnce({
      triggerSource: 'manual',
      trustedHomeDir: home,
      timeoutMs: 120_000,
      probes: cliEntryProbe,
    });
    expect(next.ok && next.outcome === 'completed').toBe(true);
  }, 240_000);
});
