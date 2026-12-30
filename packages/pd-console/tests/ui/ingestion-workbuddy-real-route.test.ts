// @vitest-environment jsdom
/**
 * Valid selected workspace journey: actual CLI ingestion authority (source
 * runner in CI, where pd-cli dist need not be built), actual subprocess
 * collection, HTTP dispatcher/target catalog, React UI and normal setting
 * PATCH, then both real health reads. Only isolated fixture config is written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as yaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { recordConversationIngestionConsent } from '@principles/host-runtime';
import { deriveInstallationId } from '@principles/install-layout';
import { handleRequest, type AppServices } from '../../src/server/index.js';
import { publicCatalog as publicCatalogOf } from '../../src/server/routes/console-targets.js';
import { createTargetCatalogManager, type TargetCatalogManager } from '../../src/server/console-targets.js';
import { disposeHealthModels } from '../../src/server/routes/health.js';
import { parseConsoleCatalog, BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER } from '../../src/ui/utils/console-target.js';
import { applyConsoleCatalog, resetConsoleTargetState, selectConsoleTarget, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';
import { IngestionStatusPage } from '../../src/ui/pages/ingestion-status/IngestionStatusPage.js';

const cli = vi.hoisted(() => ({ entry: '' }));
vi.mock('../../src/server/models/CodexGovernanceHealthModel.js', async (original) => ({
  ...(await original<typeof import('../../src/server/models/CodexGovernanceHealthModel.js')>()),
  resolvePdCliEntry: () => ({ ok: true, entry: cli.entry }),
}));
vi.mock('../../src/ui/pages/ingestion-status/PrincipleUsagePanel.js', () => ({ PrincipleUsagePanel: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const roots: string[] = [];
let server: http.Server | undefined;
let catalog: TargetCatalogManager | undefined;
function makeRoot(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-live-keyword-${label}-`));
  roots.push(dir);
  return dir;
}
function makeWorkspace(label: string, recording: boolean): string {
  const dir = makeRoot(label);
  fs.mkdirSync(path.join(dir, '.pd'));
  const config = getDefaultPdConfig();
  config.features['host.workbuddy'].enabled = true;
  config.features['workbuddy_conversation_ingestion'].enabled = recording;
  config.features['workbuddy_live_keyword_pain'].enabled = false;
  config.features['automatic_pain_submission'].enabled = false;
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(config));
  if (recording) {
    const grant = recordConversationIngestionConsent(dir, 'workbuddy', {
      decision: 'granted', decidedVia: 'owner_directive', evidenceRef: 'synthetic test consent',
      disclosureVersion: 'wb-1', decidedAt: '2026-12-29T08:00:00.000Z',
    });
    if (!grant.ok) throw new Error('fixture consent failed');
  }
  return dir;
}
const configBytes = (dir: string): string => fs.readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8');
const nativeFetch = globalThis.fetch;

afterEach(async () => {
  cleanup();
  resetConsoleTargetState();
  vi.unstubAllGlobals();
  catalog?.stop();
  disposeHealthModels();
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('WorkBuddy live recognition through the real addressed health and settings routes', () => {
  it('changes only the selected workspace and refreshes both reading surfaces without altering recording or pause', async () => {
    const alpha = makeWorkspace('alpha', true);
    const beta = makeWorkspace('beta', false);
    const primary = makeWorkspace('primary', false);
    const home = makeRoot('host-home');
    const sourceRunner = makeRoot('source-cli');
    cli.entry = path.join(sourceRunner, 'health.mjs');
    const register = createRequire(import.meta.url).resolve('tsx/esm/api');
    const authority = pathToFileURL(path.resolve(process.cwd(), '../pd-cli/src/commands/health-ingestion.ts')).href;
    // The same assessor invoked by pd health, not a handwritten substitute.
    // Use an isolated host home with no transcript material.
    fs.writeFileSync(cli.entry, `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
      createRequire(import.meta.url)(${JSON.stringify(register)}).register();
      const { assessIngestionHealth } = await import(${JSON.stringify(authority)});
      const workspaceDir = process.argv[process.argv.indexOf('--workspace') + 1];
      const ingestion = await assessIngestionHealth({ workspaceDir, home: ${JSON.stringify(home)}, codexHome: ${JSON.stringify(home)} });
      console.log(JSON.stringify({ generatedAt: new Date().toISOString(), workspace: workspaceDir, ingestion }));`);
    const preflight = JSON.parse(execFileSync(process.execPath, [cli.entry, 'health', '--workspace', alpha, '--json'], { encoding: 'utf-8' }));
    expect(preflight.ingestion.workbuddy).toMatchObject({
      ingestionFlag: { state: 'ENABLED' }, liveKeywordFlag: { state: 'DISABLED' }, consent: { state: 'granted' },
    });
    const pdHome = path.join(home, '.pd');
    const installationId = deriveInstallationId(pdHome);
    const row = (canonicalDir: string) => ({
      canonicalDir, discoveryVerdict: 'authorized', ownerState: 'service_host_owned', effectiveOwner: 'service_host',
      hosts: ['workbuddy'], hostBindingState: 'bound',
      sources: [{ source: 'claim', host: 'workbuddy', via: 'host_declaration', path: canonicalDir }],
      checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    });
    catalog = createTargetCatalogManager({
      async readStatus() {
        return { ok: true, document: {
          schemaVersion: 'pd.service-status.v1',
          installation: { pdHome, homeDir: home, homeSource: 'os.userInfo()', mode: 'production' },
          workspaces: [row(alpha), row(beta)],
          discoverySampledAt: '2026-12-29T08:00:00.000Z',
        } };
      },
    }, installationId);
    await catalog.refresh();
    const publicCatalog = parseConsoleCatalog(publicCatalogOf(catalog.current()));
    if (publicCatalog === null) throw new Error('fixture catalog did not validate');
    const selected = publicCatalog.targets.find((target) => target.name === path.basename(alpha));
    const other = publicCatalog.targets.find((target) => target.name === path.basename(beta));
    if (!selected || !other) throw new Error('fixture target missing');
    const services = { workspaceDir: primary, scopeMode: 'aggregate', installationId, targetCatalog: catalog } as unknown as AppServices;
    server = http.createServer(handleRequest(services));
    await new Promise<void>((resolve) => { server?.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('fixture port missing');
    const origin = `http://127.0.0.1:${address.port}`;
    const requests: { url: string; method: string; ref: string | null; revision: string | null }[] = [];
    const responses: { url: string; ref: string | null; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('connection', 'close');
      const url = String(input);
      requests.push({ url, method: init?.method ?? 'GET', ref: headers.get(WORKSPACE_REF_HEADER), revision: headers.get(BINDING_REVISION_HEADER) });
      const response = await nativeFetch(new URL(url, origin), { ...init, headers });
      if (url.startsWith('/api/health/ingestion') || url === '/api/ingestion/flow-status') {
        responses.push({ url, ref: headers.get(WORKSPACE_REF_HEADER), body: await response.clone().json() });
      }
      return response;
    }));
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(publicCatalog);
    selectConsoleTarget(selected);
    const betaBefore = configBytes(beta);
    const primaryBefore = configBytes(primary);
    const alphaBefore = getDefaultPdConfig();
    alphaBefore.features['host.workbuddy'].enabled = true;
    alphaBefore.features['workbuddy_conversation_ingestion'].enabled = true;
    alphaBefore.features['workbuddy_live_keyword_pain'].enabled = false;
    alphaBefore.features['automatic_pain_submission'].enabled = false;
    await act(async () => { render(createElement(MemoryRouter, null, createElement(IngestionStatusPage))); });

    const button = await screen.findByTestId('ingestion-workbuddy-enable-live', {}, { timeout: 20000 });
    expect(requests.some((request) => request.url === '/api/health/ingestion' && request.ref === selected.workspaceRef)).toBe(true);
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    await waitFor(() => expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull(), { timeout: 20000 });
    expect(requests.filter((request) => request.method === 'PATCH')).toEqual([{
      url: '/api/config/features/workbuddy_live_keyword_pain', method: 'PATCH',
      ref: selected.workspaceRef, revision: selected.bindingRevision,
    }]);
    expect(requests.some((request) => request.url === '/api/health/ingestion?refresh=1' && request.ref === selected.workspaceRef)).toBe(true);
    expect(requests.filter((request) => request.url === '/api/ingestion/flow-status' && request.ref === selected.workspaceRef).length).toBeGreaterThan(1);
    expect(responses.find((response) => response.url === '/api/health/ingestion?refresh=1'
      && response.ref === selected.workspaceRef)?.body).toMatchObject({
      success: true, data: { status: 'ok', snapshot: { ingestion: { workbuddy: {
        hostFlag: { state: 'ENABLED' }, ingestionFlag: { state: 'ENABLED' },
        liveKeywordFlag: { state: 'ENABLED' }, consent: { state: 'granted' },
      } } } },
    });
    await waitFor(() => expect(responses.filter((response) => response.url === '/api/ingestion/flow-status'
      && response.ref === selected.workspaceRef).at(-1)?.body).toMatchObject({
      success: true, data: { perception: {
        flags: { automatic_pain_submission: false },
        hosts: { workbuddy: { ingestionFlagEnabled: true, liveKeywordEnabled: true } },
      } },
    }));
    const alphaAfter = yaml.load(configBytes(alpha));
    expect(alphaAfter).toEqual({ ...alphaBefore, features: {
      ...alphaBefore.features,
      workbuddy_live_keyword_pain: { category: 'quiet', enabled: true, source: 'owner' },
    } });
    expect(configBytes(beta)).toBe(betaBefore);
    expect(configBytes(primary)).toBe(primaryBefore);

    // Beta has recording OFF and recognition OFF, so its own health cannot
    // offer a misleading recognition action. Both its facts stay unchanged.
    await act(async () => { selectConsoleTarget(other); });
    await waitFor(() => expect(responses.find((response) => response.url === '/api/health/ingestion'
      && response.ref === other.workspaceRef)?.body).toMatchObject({
      success: true, data: { status: 'ok', snapshot: { ingestion: { workbuddy: {
        ingestionFlag: { state: 'DISABLED' }, liveKeywordFlag: { state: 'DISABLED' },
      } } } },
    }), { timeout: 20000 });
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
    expect(requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  }, 60000);
});
