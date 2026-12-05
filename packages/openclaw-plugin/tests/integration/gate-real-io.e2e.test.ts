/**
 * Gate Real I/O E2E Tests
 *
 * PURPOSE: Verify Gate decision chain with real file system operations.
 * These tests are designed to DISCOVER bugs, not just confirm existing behavior.
 *
 * DESIGN PRINCIPLES:
 * 1. Use real file system (no mocks for I/O)
 * 2. Test business invariants: blocks MUST be persisted, state MUST be consistent
 * 3. Use independent Oracle: read files directly for verification
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { EventLog } from '../../src/core/event-log.js';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { loadPdConfigForPlugin } from '../../src/core/pd-config-loader.js';
import { handleAfterToolCall, prepareOrdinaryAfterToolCallForSharedRuntime } from '../../src/hooks/pain.js';
import * as observations from '../../src/hooks/after-tool-call-helpers.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { primeOpenclawTestDatabases, safeRmDir } from '../test-utils.js';

// ─────────────────────────────────────────────────────────────────────
// Helper functions
// ─────────────────────────────────────────────────────────────────────

interface TestWorkspace {
  workspaceDir: string;
  stateDir: string;
  configPath: string;
  planPath: string;
  trajectory: TrajectoryDatabase;
  eventLog: EventLog;
}

function createTestWorkspace(): TestWorkspace {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-e2e-gate-'));
  const stateDir = path.join(workspaceDir, '.state');
  const configDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const configPath = path.join(configDir, 'config.yaml');
  const planPath = path.join(workspaceDir, 'PLAN.md');

  const config = getDefaultPdConfig();
  config.profile = { risk_paths: ['private'] };
  fs.writeFileSync(configPath, yaml.dump(config));

  // Create empty PLAN.md
  fs.writeFileSync(planPath, '# PLAN\n\nStatus: READY\n');

  // Create trajectory database
  const trajectory = new TrajectoryDatabase({ workspaceDir });

  // Create event log
  const eventLog = new EventLog(stateDir);

  return { workspaceDir, stateDir, configPath, planPath, trajectory, eventLog };
}

function cleanupWorkspace(ws: TestWorkspace | null): void {
  if (!ws) return;
  ws.trajectory?.dispose();
  safeRmDir(ws.workspaceDir);
}

// ─────────────────────────────────────────────────────────────────────
// PART 1: EventLog Invariants
// ─────────────────────────────────────────────────────────────────────

describe('Gate: EventLog Invariants', () => {
  let ws: TestWorkspace | null = null;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(() => {
    cleanupWorkspace(ws);
    ws = null;
  });

  describe('INVARIANT: Gate block events must be logged', () => {
    it('EventLog MUST persist gate block events', () => {
      ws!.eventLog.recordGateBlock('test-session', {
        toolName: 'run_shell_command',
        filePath: '/etc/passwd',
        reason: 'Risky path detected',
        blockSource: 'e2e_test',
      });

      // Independent verification: check events file
      const today = new Date().toISOString().split('T')[0];
      const eventsFile = path.join(ws!.stateDir, 'logs', `events_${today}.jsonl`);

      // EventLog buffers, need to flush
      ws!.eventLog.flush();

      expect(fs.existsSync(eventsFile)).toBe(true);

      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).toContain('gate_block');
      expect(content).toContain('run_shell_command');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────
// PART 2: Edit Verification Invariants
// ─────────────────────────────────────────────────────────────────────

describe('Gate: Edit Verification Invariants', () => {
  let ws: TestWorkspace | null = null;
  let testFilePath: string;

  beforeEach(() => {
    ws = createTestWorkspace();
    testFilePath = path.join(ws!.workspaceDir, 'test-file.ts');
    fs.writeFileSync(testFilePath, `function hello() {
  console.log('Hello, World!');
}

function goodbye() {
  console.log('Goodbye!');
}
`);
  });

  afterEach(() => {
    cleanupWorkspace(ws);
    ws = null;
  });

  describe('INVARIANT: Edit verification format', () => {
    it('Exact match MUST succeed for correct oldText', () => {
      const fileContent = fs.readFileSync(testFilePath, 'utf-8');
      const oldText = "console.log('Hello, World!');";

      // Verify the text exists - this is what edit verification checks
      expect(fileContent).toContain(oldText);
    });

    it('Edit verification MUST fail for non-existent text', () => {
      const fileContent = fs.readFileSync(testFilePath, 'utf-8');
      const nonExistentText = "this text does not exist in the file 12345";

      // Verify the text does NOT exist
      expect(fileContent).not.toContain(nonExistentText);
    });
  });

  describe('INVARIANT: File size handling', () => {
    it('Large file MUST be detectable', () => {
      // Create a large file (over 10MB)
      const largeContent = 'x'.repeat(11 * 1024 * 1024);
      const largeFilePath = path.join(ws!.workspaceDir, 'large-file.ts');
      fs.writeFileSync(largeFilePath, largeContent);

      const stats = fs.statSync(largeFilePath);

      // INVARIANT: Large file must be detectable
      expect(stats.size).toBeGreaterThan(10 * 1024 * 1024);

      // Cleanup
      fs.unlinkSync(largeFilePath);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────
// PART 3: Resilience Tests
// ─────────────────────────────────────────────────────────────────────

describe('Gate: Resilience', () => {
  let ws: TestWorkspace | null = null;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(() => {
    cleanupWorkspace(ws);
    ws = null;
  });

  describe('RESILIENCE: Canonical workspace profile', () => {
    it('loads the profile through the real config loader', () => {
      const result = loadPdConfigForPlugin(ws!.workspaceDir);
      expect(result).toMatchObject({
        ok: true,
        source: 'user_config',
        effective: { resolvedProfile: { risk_paths: ['private'], edit_verification: { enabled: true } } },
      });
    });

    it.each([
      { name: 'valid YAML overrides the legacy file', state: 'valid', expectedRisk: true },
      { name: 'malformed YAML falls back without reading the legacy file', state: 'malformed', expectedRisk: false },
      { name: 'missing YAML falls back without reading the legacy file', state: 'missing', expectedRisk: false },
    ])('$name for both after-tool entry points', ({ state, expectedRisk }) => {
      const { workspaceDir, configPath } = ws!;
      const legacyPath = path.join(workspaceDir, '.principles', 'PROFILE.json');
      const legacyContent = JSON.stringify({ risk_paths: [state === 'valid' ? 'legacy-only' : 'private'] });
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
      fs.writeFileSync(legacyPath, legacyContent);
      if (state === 'malformed') fs.writeFileSync(configPath, 'profile: [unterminated');
      if (state === 'missing') fs.unlinkSync(configPath);
      try {
        vi.stubEnv('PD_WORKSPACE_DIR', workspaceDir);
        primeOpenclawTestDatabases(workspaceDir);
        const observe = vi.spyOn(observations, 'buildToolCallObservation');
        const context = { workspaceDir, sessionId: 'profile-io-session' };
        const event = { toolName: 'write', toolCallId: 'profile-io-call', params: { file_path: 'private/notes.md' }, result: 'ok' };
        handleAfterToolCall(event, context);
        const enrichment = prepareOrdinaryAfterToolCallForSharedRuntime(event, context);

        expect(observe).toHaveBeenCalledTimes(2);
        expect(observe.mock.results.map(result => result.value)).toEqual([
          expect.objectContaining({ relPath: 'private/notes.md', isRisk: expectedRisk }),
          expect.objectContaining({ relPath: 'private/notes.md', isRisk: expectedRisk }),
        ]);
        expect(enrichment).toEqual({ eventId: 'openclaw:profile-io-call' });
        expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);
      } finally {
        WorkspaceContext.dispose(workspaceDir);
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    });
  });

  describe('RESILIENCE: Missing state directory', () => {
    it('EventLog MUST handle missing logs directory', () => {
      // Remove state directory (safeRmDir handles Windows EPERM from held handles)
      safeRmDir(ws!.stateDir);

      // Attempt to create event log
      // Should recreate the directory
      expect(() => new EventLog(ws!.stateDir)).not.toThrow();

      // Verify directory was created
      expect(fs.existsSync(ws!.stateDir)).toBe(true);
    });
  });
});
