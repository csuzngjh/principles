import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePrincipleUsageRoute } from '../src/server/routes/principle-usage.js';
import type { CodexHealthResult } from '../src/server/routes/health.js';

let server: Server | null = null;
const tempDirs: string[] = [];

/** A collector stub whose answer each test controls; never spawns a subprocess. */
const codexGovernanceStub = vi.fn<[], Promise<CodexHealthResult>>();

function emptyWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-principle-usage-route-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

async function startServer(workspaceDir: string): Promise<string> {
  server = createServer((req, res) => {
    void handlePrincipleUsageRoute(req, res, {
      workspaceDir,
      collectCodexGovernance: () => codexGovernanceStub(),
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  codexGovernanceStub.mockReset();
  if (server !== null) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('GET /api/ingestion/principle-usage (PRI-1371)', () => {
  it('returns 405 for non-GET', async () => {
    codexGovernanceStub.mockResolvedValue({ status: 'unknown', ready: false, readyBlockers: [], reason: 'stub', nextAction: 'stub', productClaim: 'degraded' });
    const base = await startServer(emptyWorkspace());
    const response = await fetch(base, { method: 'POST' });
    expect(response.status).toBe(405);
    const body = (await response.json()) as { success: boolean; error: string };
    expect(body).toMatchObject({ success: false, error: 'method_not_allowed' });
    // The refusal must not spend a CLI collection.
    expect(codexGovernanceStub).not.toHaveBeenCalled();
  });

  it('returns 200 with the honest empty-workspace view for GET', async () => {
    codexGovernanceStub.mockResolvedValue({ status: 'unknown', ready: false, readyBlockers: [], reason: 'stub', nextAction: 'stub', productClaim: 'degraded' });
    const base = await startServer(emptyWorkspace());
    const response = await fetch(base);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      success: boolean;
      data: { schemaVersion: string; degraded: boolean; hosts: Record<string, { sections: Record<string, { state: string }> }> };
    };
    expect(body.success).toBe(true);
    expect(body.data.schemaVersion).toBe('pd.principleUsage.v1');
    expect(body.data.degraded).toBe(true);
    expect(body.data.hosts.openclaw.sections.injections.state).toBe('absent');
    expect(body.data.hosts.codex.sections.selfReports.state).toBe('not_collected');
  });
});

describe('GET /api/ingestion/principle-usage carries the codex hooks-trust verdict (PRI-1376)', () => {
  it('a not-trusted verdict from the CLI authority reaches the codex card as a breakpoint', async () => {
    codexGovernanceStub.mockResolvedValue({
      status: 'ok',
      health: {
        status: 'ok',
        generatedAt: '2026-12-23T21:00:00.000Z',
        host: 'codex',
        workspace: 'ws',
        adapterVersion: '1',
        runtimeVersion: '1',
        codexIngestionMinVersion: '1',
        codexIngestionVerifiedVersion: '1',
        consent: { state: 'granted' },
        workspaceInit: { initialized: true },
        hooksTrust: { detectable: true, trusted: false, reason: 'hooks_content_changed' },
        worker: { mode: 'ready', registeredInInstallManifest: true },
        rollouts: {},
        observations: {},
        admissions: {},
        diagnosticianTasks: {},
        ready: false,
        readyBlockers: ['hooks_trust'],
        warnings: [],
      },
    });
    const base = await startServer(emptyWorkspace());
    const response = await fetch(base);
    const body = (await response.json()) as { data: { hosts: Record<string, { breakpoints: { reasonCode: string }[] }> } };
    const codexReasons = body.data.hosts.codex.breakpoints.map((b) => b.reasonCode);
    expect(codexReasons).toContain('hooks_not_trusted');
    expect(body.data.hosts.openclaw.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_trusted');
  });

  it('a collection failure contributes no trust verdict and no hooks breakpoint', async () => {
    codexGovernanceStub.mockResolvedValue({ status: 'unknown', ready: false, readyBlockers: ['health_collection_failed: x'], reason: 'health_collection_failed', nextAction: 'x', productClaim: 'degraded' });
    const base = await startServer(emptyWorkspace());
    const response = await fetch(base);
    const body = (await response.json()) as { data: { hosts: Record<string, { breakpoints: { reasonCode: string }[] }> } };
    expect(body.data.hosts.codex.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_trusted');
    expect(body.data.hosts.codex.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_arriving');
  });
});
