/**
 * SPEC-PD-ZERO-CONFIG-LEARNING-001 §6 — production wiring evidence (EP-02).
 *
 * Exercises the REAL plugin entry point (`plugin.register`) and the REAL
 * `before_prompt_build` hook dispatch — not the helper in isolation — and
 * proves the first hook invocation on a never-asked workspace materializes
 * the default learning authorization with honest `install_default`
 * provenance, while a pre-existing revoked record is left terminal.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';
import {
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  OPENCLAW_INGESTION_DISCLOSURE_VERSION,
} from '@principles/host-runtime';
import plugin from '../src/index.js';
import type { OpenClawPluginApi } from '../src/openclaw-sdk.js';
import { WorkspaceContext } from '../src/core/workspace-context.js';
import { EventLogService } from '../src/core/event-log.js';
import { resetLearningAuthorizationMemoForTests } from '../src/core/learning-authorization.js';
import { primeOpenclawTestDatabases } from './test-utils.js';

// The host config file lives outside the workspace; keep that boundary
// isolated exactly like the BDD parity harness does.
vi.mock('../src/core/config-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config-health.js')>();
  return { ...actual, ensureConversationAccessInConfig: vi.fn(() => false) };
});

type Hook = (...args: unknown[]) => unknown;

const tempDirs: string[] = [];
const originalPdWorkspaceDir = process.env.PD_WORKSPACE_DIR;

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-learning-wiring-'));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(workspaceDir: string): void {
  const config = getDefaultPdConfig();
  config.features.correction_observer.enabled = false;
  config.features.internalization_auto_consumer.enabled = false;
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');
}

function activatePlugin(workspaceDir: string): Map<string, Hook> {
  const hooks = new Map<string, Hook>();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const api: OpenClawPluginApi = {
    id: 'principles-disciple', rootDir: workspaceDir, pluginConfig: {},
    config: { plugins: { entries: { 'principles-disciple': { hooks: { allowConversationAccess: true } } } } }, logger,
    registerCommand() {}, registerService() {}, registerTool() {}, registerHttpRoute() {},
    on(event, handler) { hooks.set(event, handler as Hook); },
  } as OpenClawPluginApi;
  plugin.register(api);
  return hooks;
}

afterEach(() => {
  WorkspaceContext.clearCache();
  EventLogService.disposeAll();
  resetLearningAuthorizationMemoForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows SQLite handle lag */ }
    }
  }
  if (originalPdWorkspaceDir === undefined) delete process.env.PD_WORKSPACE_DIR;
  else process.env.PD_WORKSPACE_DIR = originalPdWorkspaceDir;
});

describe('learning-authorization wiring through the production hook path', () => {
  it('the first real before_prompt_build on a never-asked workspace materializes the default grant', async () => {
    const workspaceDir = makeWorkspace();
    process.env.PD_WORKSPACE_DIR = workspaceDir;
    writeConfig(workspaceDir);
    primeOpenclawTestDatabases(workspaceDir);
    const hooks = activatePlugin(workspaceDir);
    const hook = hooks.get('before_prompt_build');
    expect(typeof hook).toBe('function');

    await hook!({ prompt: 'hello', messages: [] }, { workspaceDir, sessionId: 'sess-wiring-1', agentId: 'main' });

    const read = readConversationIngestionConsent(workspaceDir, 'openclaw');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record?.decision).toBe('granted');
      expect(read.record?.decidedVia).toBe('install_default');
      expect(read.record?.disclosureVersion).toBe(OPENCLAW_INGESTION_DISCLOSURE_VERSION);
    }
  });

  it('the production hook path never resurrects a revoked decision', async () => {
    const workspaceDir = makeWorkspace();
    process.env.PD_WORKSPACE_DIR = workspaceDir;
    writeConfig(workspaceDir);
    primeOpenclawTestDatabases(workspaceDir);
    const revoked = recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'revoked',
      decidedVia: 'owner_directive',
      disclosureVersion: 'oc-2026-11-29',
      evidenceRef: 'wiring-test-fixture',
    });
    expect(revoked.ok).toBe(true);

    const hooks = activatePlugin(workspaceDir);
    const hook = hooks.get('before_prompt_build');
    await hook!({ prompt: 'hello', messages: [] }, { workspaceDir, sessionId: 'sess-wiring-2', agentId: 'main' });

    const read = readConversationIngestionConsent(workspaceDir, 'openclaw');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record?.decision).toBe('revoked');
      expect(read.record?.decidedVia).toBe('owner_directive');
    }
  });
});
