import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
// PRI-686: the os mock must be registered before src/index is imported, so
// this import + call sit above it. Command resolvers now prioritize PD
// explicit sources; hiding the host machine's real
// ~/.openclaw/principles-disciple.json keeps registered handlers on this
// suite's mock ctx.workspaceDir.
import { isolatePdCanonicalConfig } from './utils/isolate-pd-canonical.js';
isolatePdCanonicalConfig();
import plugin, {
  checkConversationAccessConfig as publicCheckConversationAccessConfig,
  ensureConversationAccessInConfig,
  getPluginEntry,
  isExplicitConversationAccessOptOut,
  isRecord,
  loadFeatureFlagFromWorkspace,
  PrincipleTreeLedgerAdapter,
  shouldStartCorrectionObserver,
} from '../src/index';
import { OPENCLAW_WORKER_LIVENESS_FILE, readOpenClawWorkspaceOwnership } from '../src/openclaw-worker.js';
import { checkConversationAccessConfig } from '../src/core/config-health.js';
import type { PluginCommandDefinition, OpenClawPluginApi } from '../src/openclaw-sdk.js';

function createMockApi(): { registeredCommands: PluginCommandDefinition[]; registeredEvents: string[]; api: OpenClawPluginApi } {
  const registeredCommands: PluginCommandDefinition[] = [];
  const registeredEvents: string[] = [];
  const api: OpenClawPluginApi = {
    rootDir: '/mock',
    pluginConfig: { language: 'en' },
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    config: {},
    registerCommand: (cmd: PluginCommandDefinition) => {
      registeredCommands.push(cmd);
    },
    registerService: () => {},
    registerTool: () => {},
    registerHttpRoute: () => {},
    on: (event) => { registeredEvents.push(event); },
  };
  return { registeredCommands, registeredEvents, api };
}

describe('OpenClaw Plugin Scaffolding', () => {
  it('should export a valid register function', () => {
    expect(plugin).toBeDefined();
    expect(typeof plugin.register).toBe('function');
  });
});

it('keeps the previously published OpenClaw entrypoint names during cleanup', () => {
  expect(publicCheckConversationAccessConfig).toBe(checkConversationAccessConfig);
  for (const exported of [ensureConversationAccessInConfig, getPluginEntry, isExplicitConversationAccessOptOut,
    isRecord, loadFeatureFlagFromWorkspace, PrincipleTreeLedgerAdapter, shouldStartCorrectionObserver,
    readOpenClawWorkspaceOwnership]) {
    expect(typeof exported).toBe('function');
  }
  expect(OPENCLAW_WORKER_LIVENESS_FILE).toBe('openclaw-worker-liveness.json');
});

describe('live OpenClaw registration after legacy retirement', () => {
  it('registers the live prompt, pain and gate hooks but not slash commands or PRI-1150 observation', () => {
    const { registeredCommands, registeredEvents, api } = createMockApi();
    plugin.register(api);
    expect(registeredCommands).toEqual([]);
    expect(registeredEvents).not.toContain('llm_input');
    expect(registeredEvents).toEqual(expect.arrayContaining([
      'before_prompt_build', 'before_tool_call', 'after_tool_call', 'llm_output',
    ]));
  });
});

/**
 * PRI-1278 (service-host-only consolidation) — anti-reintroduction guard.
 *
 * The OpenClaw Gateway's in-process internalization consumer timer chain is
 * DELETED (not gated): the PD Service Host is the only background runtime
 * and drives bounded cycles through `pd openclaw worker --once`. The Gateway
 * adapter survives as a pure capability adapter — hooks ingest evidence, the
 * tool declaration persists, non-consuming services run. These assertions
 * pin that shape so the consumer cannot silently grow back:
 *
 *  - behavior: plugin registration never hands a consuming service to the
 *    host (the exact registered-service set is pinned);
 *  - structure: the deleted consumer/lease/quiesce modules stay deleted, no
 *    src module references them, and ONLY src/openclaw-worker.ts — the
 *    Service-Host-invoked capability — may drive the shared consumer cycle.
 */
describe('PRI-1278 service-host-only anti-reintroduction guard', () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(thisDir, '..');
  const srcRoot = path.join(packageRoot, 'src');

  function collectTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  }

  it('plugin registration never registers a consuming service', () => {
    const registeredServices: Array<{ id?: string }> = [];
    const api: OpenClawPluginApi = {
      rootDir: '/mock',
      pluginConfig: { language: 'en' },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      config: {},
      registerCommand: () => {},
      registerService: (service: { id?: string }) => { registeredServices.push(service); },
      registerTool: () => {},
      registerHttpRoute: () => {},
      on: () => {},
    };

    plugin.register(api);

    const ids = registeredServices.map((s) => s.id);
    // The legacy consumer can never come back as a registered service…
    expect(ids).not.toContain('principles-internalization-auto-consumer');
    // Both live services must remain registered, and no new service may appear.
    expect(ids.toSorted()).toEqual([
      'principles-correction-observer',
      'principles-disciple-trajectory',
    ]);
    expect(ids.some((id) => typeof id === 'string' && id.includes('consumer'))).toBe(false);
  });

  it('the deleted consumer, lease and quiesce-ack modules stay deleted', () => {
    for (const deleted of [
      'service/internalization-auto-consumer-service.ts',
      'service/gateway-consumer-lease.ts',
      'service/gateway-quiesce-ack.ts',
    ]) {
      expect(fs.existsSync(path.join(srcRoot, deleted)), `${deleted} must stay deleted`).toBe(false);
    }
    // No surviving module may import them (a re-added importer would fail
    // compilation anyway; this scan makes the regression legible).
    const offenders: string[] = [];
    for (const file of collectTsFiles(srcRoot)) {
      const text = fs.readFileSync(file, 'utf8');
      if (/internalization-auto-consumer-service|gateway-consumer-lease|gateway-quiesce-ack/.test(text)) {
        offenders.push(path.relative(srcRoot, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('only the Service-Host-invoked worker may drive the shared consumer cycle', () => {
    // Consumption requires the shared host-runtime cycle. Inside this
    // package exactly ONE module may reference it: src/openclaw-worker.ts,
    // which runs OUTSIDE the Gateway process under `pd openclaw worker
    // --once` with the service_host_owned admission gate. Any other src
    // module referencing it means the Gateway grew a consumer back.
    const drivers: string[] = [];
    for (const file of collectTsFiles(srcRoot)) {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('runInternalizationConsumerCycle')) {
        drivers.push(path.relative(srcRoot, file).replace(/\\/g, '/'));
      }
    }
    expect(drivers).toEqual(['openclaw-worker.ts']);
  });
});

describe('checkConversationAccessConfig — PRI-343', () => {
  it('returns authorized:false with reason and nextAction when allowConversationAccess is not true', () => {
    const result = checkConversationAccessConfig({ hooks: { allowConversationAccess: false } });
    expect(result.authorized).toBe(false);
    expect(result.reason).toBeDefined();
    expect(typeof result.reason).toBe('string');
    expect(result.reason!.length).toBeGreaterThan(0);
    expect(result.nextAction).toBeDefined();
    expect(typeof result.nextAction).toBe('string');
    expect(result.nextAction!.length).toBeGreaterThan(0);
  });

  it('returns authorized:true when allowConversationAccess is true', () => {
    const result = checkConversationAccessConfig({ hooks: { allowConversationAccess: true } });
    expect(result.authorized).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.nextAction).toBeUndefined();
  });

  it('returns authorized:false when hooks object is missing', () => {
    const result = checkConversationAccessConfig({ enabled: true });
    expect(result.authorized).toBe(false);
    expect(result.reason).toBeDefined();
    expect(result.nextAction).toBeDefined();
  });

  it('returns authorized:false when pluginConfig is null', () => {
    const result = checkConversationAccessConfig(null);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBeDefined();
  });

  it('returns authorized:false when pluginConfig is undefined', () => {
    const result = checkConversationAccessConfig(undefined);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBeDefined();
  });
});
