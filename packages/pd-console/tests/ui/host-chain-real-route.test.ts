// @vitest-environment jsdom
/** Production CLI authority -> addressed HTTP route -> real client -> real page. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { applyTrajectorySchemaBase, SqliteConnection, getDefaultPdConfig } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { ensureGovernanceSchema, readGovernanceAdmissionCounts } from '@principles/host-runtime';
import { deriveInstallationId } from '@principles/install-layout';
import { handleRequest, initServices, closeServices } from '../../src/server/index.js';
import { publicCatalog as toPublicCatalog } from '../../src/server/routes/console-targets.js';
import { createTargetCatalogManager, type TargetCatalogManager } from '../../src/server/console-targets.js';
import { parseConsoleCatalog, WORKSPACE_REF_HEADER, BINDING_REVISION_HEADER } from '../../src/ui/utils/console-target.js';
import { applyConsoleCatalog, resetConsoleTargetState, selectConsoleTarget, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';
import { IngestionStatusPage } from '../../src/ui/pages/ingestion-status/IngestionStatusPage.js';

const cli = vi.hoisted(() => ({ entry: '' }));
vi.mock('../../src/server/models/CodexGovernanceHealthModel.js', async (original) => ({
  ...(await original<typeof import('../../src/server/models/CodexGovernanceHealthModel.js')>()),
  resolvePdCliEntry: () => ({ ok: true, entry: cli.entry }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key, i18n: { language: 'en' } }),
}));

const roots: string[] = [];
const nativeFetch = globalThis.fetch;
let server: http.Server | undefined;
let catalog: TargetCatalogManager | undefined;
const AT = '2026-12-29T09:00:00.000Z';
function makeRoot(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-chain-${label}-`));
  roots.push(dir);
  return dir;
}

function makeWorkspace(label: string, populated: boolean): string {
  const workspace = makeRoot(label);
  fs.mkdirSync(path.join(workspace, '.pd'));
  const config = getDefaultPdConfig();
  config.features['host.workbuddy'].enabled = true;
  config.features.workbuddy_conversation_ingestion.enabled = true;
  config.features.workbuddy_live_keyword_pain.enabled = false;
  fs.writeFileSync(path.join(workspace, '.pd', 'config.yaml'), JSON.stringify(config));
  const dbPath = resolveTrajectoryDbPath(workspace);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  ensureGovernanceSchema(db);
  db.close();
  expect(readGovernanceAdmissionCounts({ workspaceDir: workspace }).ok).toBe(true);
  const conn = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
  conn.getDb();
  conn.close();
  if (populated) {
    const seeded = new Database(dbPath);
    seeded.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,host_kind,tool_use_id,turn_id) VALUES ('oc','Read','success','{}',?,'openclaw','tool1','turn1')").run(AT);
    seeded.prepare("INSERT INTO user_turns(session_id,turn_index,created_at) VALUES ('oc',0,?)").run(AT);
    seeded.prepare("INSERT INTO governance_signal_admissions(host_kind,logical_observation_key,rollout_identity,root_session_id,signal_kind,decision,created_at,updated_at) VALUES ('codex','adm','r','s','user_correction','pending_llm_review',?,?)").run(AT, AT);
    seeded.close();
  }
  return workspace;
}

afterEach(async () => {
  cleanup();
  resetConsoleTargetState();
  vi.unstubAllGlobals();
  catalog?.stop();
  await closeServices();
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Host chain normal addressed journey', () => {
  it('opens actual OpenClaw and WorkBuddy cards and shows only selected-workspace facts from the actual CLI/SQLite route', async () => {
    const alpha = makeWorkspace('alpha', true);
    const beta = makeWorkspace('beta', false);
    const home = makeRoot('home');
    cli.entry = path.join(makeRoot('source-cli'), 'health.mjs');
    const register = createRequire(import.meta.url).resolve('tsx/esm/api');
    const authority = pathToFileURL(path.resolve(process.cwd(), '../pd-cli/src/commands/health-ingestion.ts')).href;
    // The real assessor called by pd health; CI need not build CLI dist here.
    fs.writeFileSync(cli.entry, `import { createRequire } from 'node:module';
      createRequire(import.meta.url)(${JSON.stringify(register)}).register();
      const { assessIngestionHealth } = await import(${JSON.stringify(authority)});
      const workspaceDir = process.argv[process.argv.indexOf('--workspace') + 1];
      const ingestion = await assessIngestionHealth({ workspaceDir, home: ${JSON.stringify(home)}, codexHome: ${JSON.stringify(home)} });
      console.log(JSON.stringify({ generatedAt: new Date().toISOString(), workspace: workspaceDir, ingestion }));`);
    const pdHome = path.join(home, '.pd');
    const installationId = deriveInstallationId(pdHome);
    catalog = createTargetCatalogManager({
      async readStatus() {
        return { ok: true, document: {
          schemaVersion: 'pd.service-status.v1',
          installation: { pdHome, homeDir: home, homeSource: 'os.userInfo()', mode: 'production' },
          workspaces: [alpha, beta].map((canonicalDir) => ({
            canonicalDir, discoveryVerdict: 'authorized', ownerState: 'service_host_owned', effectiveOwner: 'service_host',
            hosts: ['workbuddy', 'codex', 'openclaw'], hostBindingState: 'bound',
            sources: [{ source: 'claim', host: 'workbuddy', via: 'host_declaration', path: canonicalDir }],
            checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
          })),
          discoverySampledAt: AT,
        } };
      },
    }, installationId);
    await catalog.refresh();
    const publicCatalog = parseConsoleCatalog(toPublicCatalog(catalog.current()));
    if (publicCatalog === null) throw new Error('catalog invalid');
    const selected = publicCatalog.targets.find((target) => target.name === path.basename(alpha));
    if (!selected) throw new Error('target missing');
    const services = await initServices(beta, { scopeMode: 'aggregate', installationId, targetCatalog: catalog });
    server = http.createServer(handleRequest(services));
    await new Promise<void>((resolve) => { server?.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('fixture port missing');
    const origin = `http://127.0.0.1:${address.port}`;
    const chainRefs: { ref: string | null; revision: string | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('connection', 'close');
      if (String(input) === '/api/ingestion/chain') {
        chainRefs.push({ ref: headers.get(WORKSPACE_REF_HEADER), revision: headers.get(BINDING_REVISION_HEADER) });
        // First expansion suffers a transient HTTP read failure. Subsequent reads
        // go to the same real addressed HTTP/SQLite route.
        if (chainRefs.length === 1) return new Response(JSON.stringify({ success: false, error: 'temporary_unavailable' }), {
          status: 503, headers: { 'content-type': 'application/json' },
        });
      }
      return nativeFetch(new URL(String(input), origin), { ...init, headers });
    }));
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(publicCatalog);
    selectConsoleTarget(selected);
    await act(async () => { render(createElement(MemoryRouter, null, createElement(IngestionStatusPage))); });

    const open = async (host: string) => {
      const summary = await screen.findByTestId(`host-chain-${host}-summary`, {}, { timeout: 20000 });
      await act(async () => { fireEvent.click(summary); });
      const card = within(screen.getByTestId(`host-chain-${host}`));
      await card.findByTestId('host-chain-stage-binding', {}, { timeout: 20000 });
      return card;
    };
    // OpenClaw has a not_wired CLI checkpoint row, but its chain remains
    // meaningful. Refresh must discard its stale failure just like monitored rows.
    const original = await screen.findByTestId('host-chain-openclaw-summary', {}, { timeout: 20000 });
    await act(async () => { fireEvent.click(original); });
    await screen.findByTestId('host-chain-openclaw-error');
    expect(chainRefs).toHaveLength(1);

    const refresh = screen.getByRole('button', { name: 'pages.ingestionStatus.refresh' });
    await act(async () => { fireEvent.click(refresh); });
    await waitFor(() => expect(refresh.hasAttribute('disabled')).toBe(false), { timeout: 20000 });
    expect(screen.queryByTestId('host-chain-openclaw-error')).toBeNull();
    expect(chainRefs).toHaveLength(1); // refresh does not poll unopened chains
    const oc = await open('openclaw');
    expect(oc.getByTestId('host-chain-stage-binding').getAttribute('data-first-breakpoint')).toBeNull();
    expect(oc.getByTestId('host-chain-stage-tools_and_order').textContent).toContain('tool_calls:1');
    expect(oc.getByTestId('host-chain-stage-tools_and_order').textContent).toContain('native_tool_order_not_collected');
    expect(oc.getByTestId('host-chain-stage-stage2').textContent).toContain('pending_llm_review:0');
    const wb = await open('workbuddy');
    expect(wb.getByTestId('host-chain-stage-detection').textContent).toContain('live_keyword_flag_disabled');
    expect(wb.getByTestId('host-chain-stage-stage2').textContent).toContain('pending_llm_review:0');
    const codex = await open('codex');
    expect(codex.getByTestId('host-chain-stage-stage2').textContent).toContain('pending_llm_review:1');
    expect(chainRefs).toEqual(Array.from({ length: 4 }, () => ({ ref: selected.workspaceRef, revision: selected.bindingRevision })));
  }, 60000);
});
