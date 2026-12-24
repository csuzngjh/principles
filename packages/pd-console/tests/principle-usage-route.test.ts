import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handlePrincipleUsageRoute } from '../src/server/routes/principle-usage.js';

let server: Server | null = null;
const tempDirs: string[] = [];

function emptyWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-principle-usage-route-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

async function startServer(workspaceDir: string): Promise<string> {
  server = createServer((req, res) => {
    handlePrincipleUsageRoute(req, res, { workspaceDir });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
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
    const base = await startServer(emptyWorkspace());
    const response = await fetch(base, { method: 'POST' });
    expect(response.status).toBe(405);
    const body = (await response.json()) as { success: boolean; error: string };
    expect(body).toMatchObject({ success: false, error: 'method_not_allowed' });
  });

  it('returns 200 with the honest empty-workspace view for GET', async () => {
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
