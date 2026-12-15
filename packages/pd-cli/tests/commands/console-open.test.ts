/**
 * pd console open tests (PRI-300).
 *
 * Covers:
 *   - isLoopbackHost() returns true for loopback, false for LAN/public
 *   - isPortInUse() / findAvailablePort() detect busy ports
 *   - planConsoleLaunch() classifies reused / started / refused / failed
 *   - non-loopback host is refused before any port work
 *   - port-in-use-by-non-console case (reused but unhealthy) is structured
 *   - console runtime not installed is structured failure
 *   - workspace missing is structured failure
 *   - CLI command wiring: pd console open --help, --workspace, --port, --json, --host
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as net from 'node:net';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as childProcessModule from 'node:child_process';
import { EventEmitter } from 'node:events';
import { getBuiltPdCliPath } from '../helpers/pd-cli-path.js';
import {
  isLoopbackHost,
  normalizeLoopbackHost,
  buildConsoleUrl,
  isPortInUse,
  findAvailablePort,
  planConsoleLaunch,
  probeConsoleHealth,
  classifyStaleConsoleInstance,
  argvMatchesServerEntry,
  sanitizeProcCwd,
  socketAddrAnswersHost,
  parseSsListenOwners,
  parseLsofListenOwners,
  parseNetTcpOwners,
  openBrowser,
} from '../../src/services/console-launcher.js';

vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>();
  return {
    ...original,
    spawn: (...args: any[]) => {
      if ((globalThis as any).__mockSpawn) {
        return (globalThis as any).__mockSpawn(...args);
      }
      return original.spawn(...args as [any, any]);
    },
  };
});

// ─── Loopback safety ─────────────────────────────────────────────────────────

describe('isLoopbackHost', () => {
  it('returns true for 127.0.0.1, localhost, ::1, 127.x.x.x', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('127.0.0.42')).toBe(true);
  });

  it('returns false for non-loopback hosts (LAN, public, 0.0.0.0)', () => {
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('192.168.1.5')).toBe(false);
    expect(isLoopbackHost('10.0.0.1')).toBe(false);
    expect(isLoopbackHost('172.16.0.1')).toBe(false);
    expect(isLoopbackHost('8.8.8.8')).toBe(false);
    expect(isLoopbackHost('myhost.example.com')).toBe(false);
  });
});

// ─── IPv6 loopback normalization ─────────────────────────────────────────────

describe('normalizeLoopbackHost', () => {
  it('strips brackets from [::1] → ::1', () => {
    expect(normalizeLoopbackHost('[::1]')).toBe('::1');
  });

  it('passes through 127.0.0.1 unchanged', () => {
    expect(normalizeLoopbackHost('127.0.0.1')).toBe('127.0.0.1');
  });

  it('passes through localhost unchanged', () => {
    expect(normalizeLoopbackHost('localhost')).toBe('localhost');
  });

  it('passes through ::1 unchanged (already normalized)', () => {
    expect(normalizeLoopbackHost('::1')).toBe('::1');
  });

  it('passes through non-loopback as-is (caller must reject)', () => {
    expect(normalizeLoopbackHost('0.0.0.0')).toBe('0.0.0.0');
  });
});

// ─── URL formatting for IPv6 ─────────────────────────────────────────────────

describe('buildConsoleUrl', () => {
  it('wraps ::1 in brackets for valid URL', () => {
    expect(buildConsoleUrl('::1', 3100)).toBe('http://[::1]:3100');
  });

  it('keeps 127.0.0.1 unchanged', () => {
    expect(buildConsoleUrl('127.0.0.1', 3100)).toBe('http://127.0.0.1:3100');
  });

  it('keeps localhost unchanged', () => {
    expect(buildConsoleUrl('localhost', 3100)).toBe('http://localhost:3100');
  });

  it('keeps 127.x.x.x unchanged', () => {
    expect(buildConsoleUrl('127.0.0.42', 3119)).toBe('http://127.0.0.42:3119');
  });
});

// ─── Port detection ──────────────────────────────────────────────────────────

describe('isPortInUse', () => {
  let server: net.Server;

  beforeEach(async () => {
    server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('returns true for a port that accepts a TCP connection', async () => {
    const addr = server.address();
    if (typeof addr === 'object' && addr) {
      const inUse = await isPortInUse(addr.address, addr.port, 1000);
      expect(inUse).toBe(true);
    }
  });

  it('returns false for a port that is closed', async () => {
    const addr = server.address();
    if (typeof addr === 'object' && addr) {
      // Close the server, then probe
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const inUse = await isPortInUse(addr.address, addr.port, 800);
      expect(inUse).toBe(false);
    }
  });
});

describe('findAvailablePort', () => {
  it('returns the first port in the range that is not in use', async () => {
    // Pick a very high port to avoid colliding with running services
    const port = await findAvailablePort('127.0.0.1', 49000, 5);
    expect(port).not.toBeNull();
    expect(port).toBeGreaterThanOrEqual(49000);
  });

  it('skips occupied ports and returns the next free one', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(49100, '127.0.0.1', () => resolve());
    });
    try {
      // Should skip 49100 and return 49101
      const port = await findAvailablePort('127.0.0.1', 49100, 5);
      expect(port).toBe(49101);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns null when all ports in the range are occupied', async () => {
    // Open 3 ports and check that findAvailablePort with limit=2 returns null
    const servers: net.Server[] = [];
    const ports: number[] = [];
    for (let i = 0; i < 3; i++) {
      const s = net.createServer();
      await new Promise<void>((resolve) => {
        s.listen(0, '127.0.0.1', () => {
          const a = s.address();
          if (typeof a === 'object' && a) ports.push(a.port);
          resolve();
        });
      });
      servers.push(s);
    }
    try {
      const port = await findAvailablePort('127.0.0.1', ports[0], 1);
      expect(port).toBeNull();
    } finally {
      for (const s of servers) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    }
  });

  it('does not return ports above 65535 when fallback goes out of range', async () => {
    (globalThis as any).__mockIsPortInUse = async (host: string, port: number) => {
      if (port === 65535) return true;
      return false;
    };
    try {
      const port = await findAvailablePort('127.0.0.1', 65535, 2);
      expect(port).toBeNull();
    } finally {
      delete (globalThis as any).__mockIsPortInUse;
    }
  });
});

// ─── planConsoleLaunch: refused (non-loopback) ──────────────────────────────

describe('planConsoleLaunch — refused (non-loopback host)', () => {
  it('refuses 0.0.0.0', async () => {
    const result = await planConsoleLaunch({
      workspaceDir: '/tmp/anywhere',
      preferredPort: 3100,
      host: '0.0.0.0',
    });
    expect(result.status).toBe('refused');
    expect(result.reason).toMatch(/non-loopback/i);
    expect(result.nextAction).toBeDefined();
  });

  it('refuses LAN host 192.168.1.5', async () => {
    const result = await planConsoleLaunch({
      workspaceDir: '/tmp/anywhere',
      preferredPort: 3100,
      host: '192.168.1.5',
    });
    expect(result.status).toBe('refused');
    expect(result.reason).toMatch(/192\.168\.1\.5/);
  });

  it('normalizes [::1] to ::1 and uses it for port probing', async () => {
    // [::1] should be normalized to ::1 and NOT refused
    const preferred = 49250;
    expect(await isPortInUse('::1', preferred)).toBe(false);
    const result = await planConsoleLaunch({
      workspaceDir: '/tmp/anywhere',
      preferredPort: preferred,
      host: '[::1]',
    });
    expect(result.status).toBe('started');
    expect(result.host).toBe('::1');
    // URL must have brackets for valid IPv6 URL format
    expect(result.url).toBe(`http://[::1]:${preferred}`);
  });

  it('formats ::1 URL with brackets (no raw IPv6 in URL)', async () => {
    const preferred = 49251;
    expect(await isPortInUse('::1', preferred)).toBe(false);
    const result = await planConsoleLaunch({
      workspaceDir: '/tmp/anywhere',
      preferredPort: preferred,
      host: '::1',
    });
    expect(result.status).toBe('started');
    expect(result.host).toBe('::1');
    expect(result.url).toBe(`http://[::1]:${preferred}`);
  });
});

// ─── planConsoleLaunch: started (port free) ─────────────────────────────────

describe('planConsoleLaunch — started (preferred port free)', () => {
  it('returns started on the preferred port when no service is running', async () => {
    const preferred = 49200;
    // Verify the port is free first
    expect(await isPortInUse('127.0.0.1', preferred)).toBe(false);
    const result = await planConsoleLaunch({
      workspaceDir: '/tmp/anywhere',
      preferredPort: preferred,
      host: '127.0.0.1',
    });
    expect(result.status).toBe('started');
    expect(result.reused).toBe(false);
    expect(result.port).toBe(preferred);
    expect(result.url).toBe(`http://127.0.0.1:${preferred}`);
  });
});

// ─── planConsoleLaunch: reused (existing healthy console) ──────────────────

describe('planConsoleLaunch — reused (healthy console on preferred port)', () => {
  it('returns reused when /api/health returns 200 on the preferred port', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          instance: { pid: 1, serverEntry: null, webIndexExists: true, workspaceDir: '/tmp/anywhere' },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const result = await planConsoleLaunch({
        workspaceDir: '/tmp/anywhere',
        preferredPort: addr.port,
        host: '127.0.0.1',
      });
      expect(result.status).toBe('reused');
      expect(result.reused).toBe(true);
      expect(result.url).toBe(`http://127.0.0.1:${addr.port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reuses a healthy Console for a caller without credentials', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({
        success: true,
        data: {
          overall: 'healthy',
          instance: { pid: 1, serverEntry: null, webIndexExists: true, workspaceDir: '/tmp/anywhere' },
        },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const result = await planConsoleLaunch({
        workspaceDir: '/tmp/anywhere', preferredPort: addr.port,
        host: '127.0.0.1',
      });
      expect(result.status).toBe('reused');
      expect(result.reused).toBe(true);
      expect(result.url).toBe(`http://127.0.0.1:${addr.port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(resolve));
    }
  });

  it('does NOT classify a non-console responder as reused', async () => {
    // Server returns 200 on any path but with a non-OK status code from /api/health
    const server = http.createServer((req, res) => {
      res.statusCode = 500;
      res.end('error');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const result = await planConsoleLaunch({
        workspaceDir: '/tmp/anywhere',
        preferredPort: addr.port,
        host: '127.0.0.1',
      });
      // health 500 → not healthy → falls through to "started" (port is occupied by non-console → next port)
      // but it may also stay in "started" if no fallback is found
      expect(result.status === 'started' || result.status === 'failed').toBe(true);
      if (result.status === 'started') {
        // It should have moved to a different port (not addr.port)
        expect(result.port).not.toBe(addr.port);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── planConsoleLaunch: started with port fallback ──────────────────────────

describe('planConsoleLaunch — port fallback', () => {
  it('moves to next free port when preferred is occupied by a non-console', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = 500; // not a healthy console
      res.end('error');
    });
    await new Promise<void>((resolve) => server.listen(49300, '127.0.0.1', () => resolve()));
    try {
      const result = await planConsoleLaunch({
        workspaceDir: '/tmp/anywhere',
        preferredPort: 49300,
        host: '127.0.0.1',
      });
      expect(result.status).toBe('started');
      expect(result.port).toBe(49301);
      expect(result.reason).toMatch(/busy|49300/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── probeConsoleHealth ─────────────────────────────────────────────────────

describe('probeConsoleHealth', () => {
  it('returns healthy=true for a server that returns 200 on /api/health', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns healthy=false with reason for a server that returns 500', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(false);
      expect(h.reason).toBeDefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never sends an Authorization header (the Console has no credential)', async () => {
    let receivedAuth: string | undefined;
    const server = http.createServer((req, res) => {
      receivedAuth = req.headers.authorization;
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(true);
      expect(receivedAuth).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns healthy=false with reason when server returns 401 (unauthorized)', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = 401;
      res.end('unauthorized');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(false);
      expect(h.reason).toMatch(/401/);
      expect(h.reason).not.toMatch(/non-console/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('401 is NOT misclassified as healthy even with a valid token', async () => {
    const server = http.createServer((req, res) => {
      // Simulate a console that requires auth and rejects bad tokens
      if (req.headers.authorization !== 'Bearer correct-token') {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      // Wrong token → 401 → should NOT be healthy
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port, token: 'wrong-token' });
      expect(h.healthy).toBe(false);
      expect(h.reason).toMatch(/401/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── CLI command wiring ──────────────────────────────────────────────────────

/**
 * Help and early validation never launch a Console. Keep them on the real
 * binary, but run their independent probes concurrently with private homes.
 */
async function runConsoleOptionProbe(args: (workspace: string) => string[]): Promise<string> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-options-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      childProcessModule.execFile(process.execPath, [getBuiltPdCliPath(), ...args(sandbox)], {
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '../../../..'),
        env: buildChildEnv(sandbox),
        timeout: 8_000,
      }, (error, stdout) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve(stdout); // refusal/validation intentionally exits nonzero
      });
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('CLI console option probes (no service required)', () => {
  it.concurrent('console open subcommand is registered (pd console open --help)', async ({ expect }) => {
    const out = await runConsoleOptionProbe(() => ['console', 'open', '--help']);
    expect(out).toContain('--workspace');
    expect(out).toContain('--port');
    expect(out).toContain('--host');
    expect(out).toContain('--json');
    expect(out).toContain('--no-browser');
  });

  it.concurrent('console subcommand list shows "open" subcommand', async ({ expect }) => {
    const out = await runConsoleOptionProbe(() => ['console', '--help']);
    expect(out).toMatch(/\bopen\b/);
  });

  it.concurrent('pd console open --host 0.0.0.0 --json returns a refused JSON object', async ({ expect }) => {
    const out = await runConsoleOptionProbe((ws) => ['console', 'open', '--workspace', ws, '--host', '0.0.0.0', '--json', '--no-browser']);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe('refused');
    expect(parsed.reason).toMatch(/non-loopback/i);
    expect(parsed.nextAction).toBeDefined();
  });

  it.concurrent('pd console open --port 99999 --json returns a structured failure (invalid port)', async ({ expect }) => {
    const out = await runConsoleOptionProbe((ws) => ['console', 'open', '--workspace', ws, '--port', '99999', '--json', '--no-browser']);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe('failed');
    expect(parsed.reason).toMatch(/Invalid --port/);
  });

  it.concurrent('rejects partial numeric strings like 3100abc', async ({ expect }) => {
    const out = await runConsoleOptionProbe((ws) => ['console', 'open', '--workspace', ws, '--port', '3100abc', '--json', '--no-browser']);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe('failed');
    expect(parsed.reason).toMatch(/Invalid --port/);
  });

  it.concurrent('rejects port 0', async ({ expect }) => {
    const out = await runConsoleOptionProbe((ws) => ['console', 'open', '--workspace', ws, '--port', '0', '--json', '--no-browser']);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe('failed');
    expect(parsed.reason).toMatch(/Invalid --port/);
  });

  it.concurrent('refuses non-loopback hosts even when workspace is missing', async ({ expect }) => {
    const out = await runConsoleOptionProbe(() => ['console', 'open', '--host', '192.168.1.100', '--json', '--no-browser']);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe('refused');
    expect(parsed.reason).toMatch(/non-loopback/i);
    expect(parsed.workspaceDir).toBe('');
  });
});

describe('CLI command wiring (pd console open)', () => {
  let cliPath: string;
  let workspaceRoot: string;
  let tmp: string;

  beforeEach(() => {
    workspaceRoot = path.resolve(__dirname, '../../../..');
    cliPath = path.join(workspaceRoot, 'packages', 'pd-cli', 'dist', 'index.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-open-test-'));
    // Isolated fake HOME so the tests never read from — or rmSync-destroy — a
    // real ~/.openclaw install on developer machines. runPd() points the CLI
    // child at this home via __PD_CONSOLE_TEST_FAKE_HOME.
    const fakeHome = path.join(tmp, 'home');
    process.env.__PD_CONSOLE_TEST_FAKE_HOME = fakeHome;
    // Fake a console install: dir + ESM package.json + dist/server.js with a
    // minimal HTTP server. The package.json "type": "module" makes the fake
    // server's module system deterministic regardless of whether a real
    // extension-root package.json exists above the console dir.
    const consoleDir = path.join(fakeHome, '.openclaw', 'extensions', 'principles-disciple', 'console');
    fs.mkdirSync(path.join(consoleDir, 'dist', 'web'), { recursive: true });
    fs.writeFileSync(path.join(consoleDir, 'package.json'), JSON.stringify({ name: 'fake-pd-console', version: '0.0.0', type: 'module' }, null, 2));
    // EP-06 regression guard: dist/web/index.html must exist (PR #1169 fix)
    fs.writeFileSync(path.join(consoleDir, 'dist', 'web', 'index.html'), '<!DOCTYPE html><html></html>');
    // Runtime dependency integrity check: fake console needs minimal node_modules
    // slots so the launcher passes the integrity gate and reaches spawn/health logic.
    const nm = path.join(consoleDir, 'node_modules');
    // principles-disciple: server imports principles-disciple/governance-audit
    fs.mkdirSync(path.join(nm, 'principles-disciple', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(nm, 'principles-disciple', 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2));
    fs.writeFileSync(path.join(nm, 'principles-disciple', 'dist', 'governance-audit.js'), 'export {};\n');
    // @principles/core: server imports TWO subpaths
    //   @principles/core/principle-tree-ledger → dist/principle-tree-ledger.js
    //   @principles/core/runtime            → dist/runtime/index.js
    fs.mkdirSync(path.join(nm, '@principles', 'core', 'dist', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(nm, '@principles', 'core', 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2));
    fs.writeFileSync(path.join(nm, '@principles', 'core', 'dist', 'principle-tree-ledger.js'), 'export {};\n');
    fs.writeFileSync(path.join(nm, '@principles', 'core', 'dist', 'runtime', 'index.js'), 'export {};\n');
    // @principles/host-runtime: uses root entry dist/index.js
    fs.mkdirSync(path.join(nm, '@principles', 'host-runtime', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(nm, '@principles', 'host-runtime', 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2));
    fs.writeFileSync(path.join(nm, '@principles', 'host-runtime', 'dist', 'index.js'), 'export {};\n');
    // @principles/install-layout: uses root entry dist/index.js
    fs.mkdirSync(path.join(nm, '@principles', 'install-layout', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(nm, '@principles', 'install-layout', 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2));
    fs.writeFileSync(path.join(nm, '@principles', 'install-layout', 'dist', 'index.js'), 'export {};\n');
    fs.writeFileSync(path.join(consoleDir, 'dist', 'server.js'), `
      import http from 'node:http';
      import { writeFileSync } from 'node:fs';
      // The test can recover its own child even if the CLI never prints JSON.
      writeFileSync(new URL('./fixture-server.pid', import.meta.url), String(process.pid));
      const args = process.argv.slice(2);
      const portIdx = args.indexOf('--port');
      const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 3100;
      const hostIdx = args.indexOf('--host');
      const host = hostIdx >= 0 ? args[hostIdx + 1] : '127.0.0.1';
      const server = http.createServer((req, res) => {
        if (req.url === '/api/health') {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({success: true, data: {authenticationMode: 'no_auth'}}));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      server.listen(port, host, () => {
        console.log(JSON.stringify({status: 'running', port, host}));
      });
    `);
  });

  afterEach(() => {
    delete process.env.__PD_CONSOLE_TEST_FAKE_HOME;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('pd console open --json (port free) returns a structured JSON object with required fields', async () => {
    await withPdJson(['console', 'open', '--workspace', tmp, '--json', '--no-browser'], workspaceRoot, (out) => {
      const parsed = JSON.parse(out);
      expect(parsed).toHaveProperty('status');
      expect(['started', 'reused', 'failed', 'refused']).toContain(parsed.status);
      expect(parsed).toHaveProperty('port');
      expect(parsed).toHaveProperty('host');
      expect(parsed).toHaveProperty('workspaceDir');
      expect(parsed).toHaveProperty('reused');
      expect(parsed).toHaveProperty('browserOpened');
    });
  }, 15_000);

  it('pd console open --json fresh spawn includes a positive integer serverPid (PRI-526)', async () => {
    // Async stream-parse + guaranteed teardown. execFileSync patterns are
    // unreliable here on Windows: the CLI keeps running after printing JSON
    // (fresh spawn) or may unexpectedly take another branch, and killing via
    // timeout can leave the grandchild server holding pipe handles.
    let run: CliJsonRun | undefined;
    try {
      run = await runPdUntilJson(
        ['console', 'open', '--workspace', tmp, '--port', '49390', '--json', '--no-browser'],
        workspaceRoot,
      );
      if (!isRecord(run.parsed)) throw new Error('CLI JSON output was not an object');
      expect(run.parsed.status).toBe('started');
      expect(run.parsed.reused).toBe(false);
      // Incident 2026-11-13: a Companion build from before the token removal
      // aborted with
      //   console_authentication_mode_mismatch: expected=no_auth, actual=unverified
      // because the launch JSON stopped reporting the health posture. The
      // started result must keep echoing it (always "no_auth" now) so those
      // builds attach instead of refusing the session.
      expect(run.parsed.authenticationMode).toBe('no_auth');
      const serverPid = run.parsed.serverPid;
      expect(typeof serverPid === 'number' && Number.isInteger(serverPid) && serverPid > 0).toBe(true);
    } finally {
      await teardownCliTree(run);
    }
  }, 20_000);

  it('pd console open --json reused path does NOT include serverPid (PRI-526)', async () => {
    // Stand up a fake healthy console in-process, then point the CLI at its
    // port: planConsoleLaunch probes /api/health → 200 → reused, no spawn.
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          data: {
            authenticationMode: 'no_auth',
            instance: { pid: 1, serverEntry: null, webIndexExists: true, workspaceDir: tmp },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    let run: CliJsonRun | undefined;
    try {
      run = await runPdUntilJson(
        ['console', 'open', '--workspace', tmp, '--port', String(addr.port), '--json', '--no-browser'],
        workspaceRoot,
      );
      if (!isRecord(run.parsed)) throw new Error('CLI JSON output was not an object');
      expect(run.parsed.status).toBe('reused');
      expect(run.parsed.reused).toBe(true);
      expect(run.parsed).not.toHaveProperty('serverPid');
      // Same compatibility contract as the started path: the reused result
      // echoes the health posture (see the started-path regression above).
      expect(run.parsed.authenticationMode).toBe('no_auth');
    } finally {
      await teardownCliTree(run);
      server.close();
    }
  }, 20_000);

  it('reuses a healthy running Console even when local dependency slots are broken (reuse-before-integrity contract)', async () => {
    // Regression for the control-flow contract: the integrity gate must only
    // run on the fresh-spawn branch. If a healthy Console is already running,
    // broken on-disk node_modules (dangling junction / empty shell left by an
    // interrupted update) must NOT prevent reusing it — its modules are loaded
    // in memory. This test breaks the @principles/core slot on disk, then
    // verifies the CLI still returns status "reused" (never hits the gate).
    const nm = path.join(
      process.env.__PD_CONSOLE_TEST_FAKE_HOME ?? '',
      '.openclaw', 'extensions', 'principles-disciple', 'console', 'node_modules',
    );
    // Simulate a broken install: remove the @principles/core dist entry entirely.
    const coreDist = path.join(nm, '@principles', 'core', 'dist');
    if (fs.existsSync(coreDist)) fs.rmSync(coreDist, { recursive: true, force: true });

    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = 200;
        // The reuse-before-integrity contract now also requires the workspace
        // identity proof (incident 2026-12-15): the fixture reports the same
        // workspace the CLI is invoked with, exactly like a real console bound
        // to it would.
        res.end(JSON.stringify({
          success: true,
          data: {
            authenticationMode: 'no_auth',
            instance: { pid: 1, serverEntry: null, webIndexExists: true, workspaceDir: tmp },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    let run: CliJsonRun | undefined;
    try {
      run = await runPdUntilJson(
        ['console', 'open', '--workspace', tmp, '--port', String(addr.port), '--json', '--no-browser'],
        workspaceRoot,
      );
      if (!isRecord(run.parsed)) throw new Error('CLI JSON output was not an object');
      expect(run.parsed.status).toBe('reused');
      expect(run.parsed.reused).toBe(true);
    } finally {
      await teardownCliTree(run);
      server.close();
    }
  }, 20_000);

  it('pd console open without --workspace and no env var returns a structured workspace_missing failure', () => {
    const previous = process.env.PD_WORKSPACE_DIR;
    delete process.env.PD_WORKSPACE_DIR;
    try {
      const out = runPd(['console', 'open', '--json', '--no-browser'], workspaceRoot);
      const parsed = JSON.parse(out);
      expect(parsed.status).toBe('failed');
      expect(parsed.reason).toBe('workspace_missing');
      expect(parsed.nextAction).toBeDefined();
    } finally {
      if (previous !== undefined) process.env.PD_WORKSPACE_DIR = previous;
    }
  });

  it('pd console open --json with --no-browser parses options correctly', async () => {
    await withPdJson(['console', 'open', '--workspace', tmp, '--json', '--no-browser'], workspaceRoot, (out) => {
      const parsed = JSON.parse(out);
      expect(parsed).toHaveProperty('status');
      expect(parsed.browserOpened).toBe(false);
    });
  }, 15_000);

  it('pd console --json legacy path parses options correctly', async () => {
    await withPdJson(['console', '--workspace', tmp, '--json'], workspaceRoot, (out) => {
      expect(out.trim()).not.toBe('');
      const parsed = JSON.parse(out);
      expect(parsed).toBeDefined();
    });
  }, 15_000);

  describe('openBrowser', () => {
    afterEach(() => {
      delete (globalThis as any).__mockSpawn;
    });

    it('returns opened: true when spawn does not emit error in the short window', async () => {
      const mockChild = new EventEmitter() as any;
      mockChild.unref = vi.fn();
      let spawnCalled = false;
      (globalThis as any).__mockSpawn = () => {
        spawnCalled = true;
        return mockChild;
      };

      vi.useFakeTimers();
      try {
        const result = openBrowser('http://127.0.0.1:3100');
        await vi.runAllTimersAsync();
        expect((await result).opened).toBe(true);
        expect(spawnCalled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns opened: false when spawn emits an error within the short window', async () => {
      const mockChild = new EventEmitter() as any;
      mockChild.unref = vi.fn();
      let spawnCalled = false;
      (globalThis as any).__mockSpawn = () => {
        spawnCalled = true;
        process.nextTick(() => {
          mockChild.emit('error', new Error('spawn ENOENT'));
        });
        return mockChild;
      };

      const result = await openBrowser('http://127.0.0.1:3100');
      expect(result.opened).toBe(false);
      expect(result.reason).toContain('Failed to spawn browser process: spawn ENOENT');
      expect(spawnCalled).toBe(true);
    });

    it('returns opened: false when spawn throws synchronously', async () => {
      let spawnCalled = false;
      (globalThis as any).__mockSpawn = () => {
        spawnCalled = true;
        throw new Error('Sync spawn failure');
      };

      const result = await openBrowser('http://127.0.0.1:3100');
      expect(result.opened).toBe(false);
      expect(result.reason).toContain('Sync spawn failure');
      expect(spawnCalled).toBe(true);
    });
  });

  describe('handleConsoleOpen browser failure reporting', () => {
    afterEach(() => {
      delete (globalThis as any).__mockSpawn;
      delete (globalThis as any).__mockPlanConsoleLaunch;
      delete (globalThis as any).__mockProbeConsoleHealth;
    });

    it('sets browserOpened: false when browser fails to open', async () => {
      const { handleConsoleOpen } = await import('../../src/commands/console.js');

      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // The in-process handler resolves the console dir via getConsoleDir(),
      // which reads HOME/USERPROFILE directly. Point them at the isolated
      // fake home — a clean CI runner has no real ~/.openclaw console, and
      // relying on one (as this test implicitly did before) makes the result
      // machine-dependent.
      const fakeHome = process.env.__PD_CONSOLE_TEST_FAKE_HOME ?? '';
      const savedHome = process.env.HOME;
      const savedUserProfile = process.env.USERPROFILE;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;

      const mockChild = new EventEmitter() as any;
      mockChild.unref = vi.fn();
      let spawnCalled = false;
      (globalThis as any).__mockSpawn = () => {
        spawnCalled = true;
        process.nextTick(() => {
          mockChild.emit('error', new Error('mock spawn error'));
        });
        return mockChild;
      };

      (globalThis as any).__mockPlanConsoleLaunch = async () => {
        return {
          status: 'reused',
          url: 'http://127.0.0.1:3100',
          port: 3100,
          host: '127.0.0.1',
          reused: true
        };
      };

      (globalThis as any).__mockProbeConsoleHealth = async () => {
        return {
          healthy: true
        };
      };

      try {
        await handleConsoleOpen({
          workspace: tmp,
          json: false,
        });

        await new Promise(resolve => setTimeout(resolve, 150));

        const loggedOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
        expect(exitSpy).not.toHaveBeenCalled();
        expect(spawnCalled).toBe(true);

        expect(loggedOutput).not.toContain('Browser opened');
        expect(loggedOutput).toContain('Open http://127.0.0.1:3100 in your browser');
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        if (savedUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = savedUserProfile;
        exitSpy.mockRestore();
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('Non-loopback host checks before workspace resolution', () => {
    it('[::1] is accepted and normalized to ::1 (not refused)', async (ctx) => {
      // PRI-581 / ERR-111: IPv6 loopback is an optional host capability — a
      // global TUN VPN / WFP filter driver can silently block ::1 connections
      // (bind succeeds, connect returns EACCES) while the IPv6 stack itself is
      // healthy. Probe-and-skip instead of hard-failing for 8s on such hosts.
      if (!(await isIpv6LoopbackUsable())) {
        ctx.skip({ reason: 'IPv6 loopback (::1) is filtered on this machine (VPN/WFP filter driver? — see ERR-111 / PRI-581)' });
        return;
      }
      // With a passing capability probe, no JSON by the same 8s deadline is
      // still a real failure, not a skip (withPdJson rejects in that case).
      await withPdJson(
        ['console', 'open', '--workspace', tmp, '--host', '[::1]', '--json', '--no-browser'],
        workspaceRoot,
        (out) => {
          const parsed = JSON.parse(out);
          // Should NOT be refused — [::1] is loopback
          expect(parsed.status).not.toBe('refused');
          // Host should be normalized to ::1 (without brackets)
          expect(parsed.host).toBe('::1');
        },
      );
    }, 15_000);
  });

  describe('EP-06 regression guard: dist/web/index.html check (PR #1169)', () => {
    it('returns console_web_ui_missing when dist/web/index.html does not exist', () => {
      // beforeEach creates the fake console dir WITH dist/web/index.html.
      // Remove it to simulate a corrupted install (the PR #1169 regression).
      const fakeHome = process.env.__PD_CONSOLE_TEST_FAKE_HOME ?? '';
      const webIndex = path.join(fakeHome, '.openclaw', 'extensions', 'principles-disciple', 'console', 'dist', 'web', 'index.html');
      fs.rmSync(webIndex, { force: true });

      const out = runPd(['console', 'open', '--workspace', tmp, '--json', '--no-browser'], workspaceRoot, 5_000);
      const parsed = JSON.parse(out);
      expect(parsed.status).toBe('failed');
      expect(parsed.reason).toBe('console_web_ui_missing');
      expect(parsed.nextAction).toMatch(/create-principles-disciple/);
    }, 10_000);
  });
});

/**
 * Probe whether IPv6 loopback (::1) is actually usable on this machine.
 * Mirrors the production path (TCP connect), not ICMP ping: on hosts where a
 * VPN/WFP filter driver intercepts ::1 (bind OK + connect EACCES — ERR-111 /
 * PRI-581), the console health probe on ::1 can never succeed, so the CLI
 * test above must skip rather than hard-fail for environmental reasons.
 */
function isIpv6LoopbackUsable(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      server.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 1_500);
    server.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    server.listen(0, '::1', () => {
      const addr = server.address();
      const port = addr !== null && typeof addr === 'object' ? addr.port : 0;
      if (port === 0) {
        clearTimeout(timer);
        finish(false);
        return;
      }
      const socket = net.connect({ port, host: '::1' }, () => {
        socket.destroy();
        clearTimeout(timer);
        finish(true);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        finish(false);
      });
    });
  });
}

function runPd(args: string[], cwd: string, timeoutMs?: number): string {
  try {
    return execFileSync('node', [getBuiltPdCliPath(), ...args], {
      encoding: 'utf8',
      cwd,
      env: buildChildEnv(),
      timeout: timeoutMs,
    });
  } catch (err: unknown) {
    if (err && typeof err === 'object' && Object.hasOwn(err, 'stdout')) {
      const stdoutVal = Reflect.get(err, 'stdout');
      if (typeof stdoutVal === 'string' || stdoutVal instanceof Buffer) {
        return String(stdoutVal);
      }
    }
    throw err;
  }
}

/** Env for spawned CLI processes: isolated fake HOME, no workspace env leaks. */
function buildChildEnv(fakeHome = process.env.__PD_CONSOLE_TEST_FAKE_HOME): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  if (fakeHome) {
    env.USERPROFILE = fakeHome;
    env.HOME = fakeHome;
    delete env.HOMEPATH;
    delete env.HOMEDRIVE;
    delete env.PD_WORKSPACE_DIR;
  }
  return env;
}

/** Runtime type guard for unknown CLI JSON output (rc-1/rc-2). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// ─── Async CLI runner with guaranteed teardown (PRI-526 tests) ───────────────

interface CliJsonRun {
  parsed: unknown;
  child: childProcessModule.ChildProcess;
  stdout: string;
  fixturePidFile?: string;
}

async function withPdJson(args: string[], cwd: string, check: (stdout: string) => void): Promise<void> {
  let run: CliJsonRun | undefined;
  try {
    run = await runPdUntilJson(args, cwd, 8_000);
    check(run.stdout);
  } finally {
    await teardownCliTree(run);
  }
}

/**
 * Spawn the CLI and resolve as soon as stdout contains one parseable JSON
 * object. Fails fast (bounded timeout / early exit) with the collected
 * stdout in the error message. The caller MUST call teardownCliTree(run)
 * in a finally block — the CLI process may still be alive after the JSON
 * is emitted (fresh-spawn mode keeps the console server attached).
 */
async function runPdUntilJson(args: string[], cwd: string, timeoutMs = 12_000): Promise<CliJsonRun> {
  const fakeHome = process.env.__PD_CONSOLE_TEST_FAKE_HOME;
  const fixturePidFile = fakeHome
    ? path.join(fakeHome, '.openclaw', 'extensions', 'principles-disciple', 'console', 'dist', 'fixture-server.pid')
    : undefined;
  const child = childProcessModule.spawn(process.execPath, [getBuiltPdCliPath(), ...args], {
    cwd,
    env: buildChildEnv(),
  });
  let stdout = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.resume();
  try {
    const parsed = await new Promise<unknown>((resolve, reject) => {
      let done = false;
      const fail = (msg: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error(`${msg}; stdout so far: ${stdout.slice(0, 400)}`));
      };
      const timer = setTimeout(() => fail(`no CLI JSON within ${timeoutMs}ms`), timeoutMs);
      child.stdout?.on('data', (chunk: string) => {
        if (done) return;
        stdout += chunk;
        try {
          const trimmed = stdout.trim();
          if (!trimmed.startsWith('{')) return;
          const value: unknown = JSON.parse(trimmed);
          done = true;
          clearTimeout(timer);
          resolve(value);
        } catch { /* partial pretty-printed JSON — wait for more chunks */ }
      });
      child.once('error', (err: Error) => fail(`CLI spawn error: ${err.message}`));
      child.once('close', (code: number | null) => fail(`CLI exited with code ${code} before emitting JSON`));
    });
    return { parsed, child, stdout, fixturePidFile };
  } catch (error) {
    await teardownCliTree({ parsed: undefined, child, stdout, fixturePidFile });
    throw error;
  }
}

function readFixtureServerPid(pidFile: string | undefined): number | undefined {
  if (!pidFile) return undefined;
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/**
 * Deterministic teardown of a runPdUntilJson run: kill the reported console
 * server PID (grandchild) first so the CLI can exit on its own, then wait a
 * bounded time, then force-kill the whole CLI tree. Safe to call multiple
 * times and with undefined.
 */
async function teardownCliTree(run: CliJsonRun | undefined): Promise<void> {
  if (!run) return;
  const record = isRecord(run.parsed) ? run.parsed : undefined;
  const reportedPid = typeof record?.serverPid === 'number' ? record.serverPid : undefined;
  const readPid = () => reportedPid ?? readFixtureServerPid(run.fixturePidFile);
  const stopServer = (pid: number | undefined) => {
    if (pid !== undefined) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
  };
  const serverPid = readPid();
  stopServer(serverPid);
  const { child } = run;
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { killTreeForce(child); resolve(); }, 4_000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      // No server of its own (e.g. reused): don't wait for unrelated HTTP
      // handles to idle out after all CLI output has already been collected.
      if (serverPid === undefined) killTreeForce(child);
    });
  }
  // On an output failure the fixture could have started just before its
  // launcher was stopped. Check its private PID file once more.
  if (serverPid === undefined) stopServer(readPid());
}

/**
 * Last-resort kill of the CLI child process. The console server grandchild is
 * reaped separately via its reported serverPid (see teardownCliTree), so a
 * plain signal kill suffices — no shell/argv command wrapper needed.
 */
function killTreeForce(child: childProcessModule.ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch { /* already gone */ }
}

import { checkConsoleRuntimeDependencies } from '../../src/commands/console.js';

describe('checkConsoleRuntimeDependencies', () => {
  it('returns undefined when all deps are intact', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-integ-'));
    try {
      // @principles/core: entries are dist/principle-tree-ledger.js + dist/runtime/index.js
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'principle-tree-ledger.js'), '');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime', 'index.js'), '');
      // @principles/host-runtime: entry is dist/index.js
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'dist', 'index.js'), '');
      // @principles/install-layout: entry is dist/index.js
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'), '');
      // principles-disciple: entry is dist/governance-audit.js
      fs.mkdirSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist', 'governance-audit.js'), '');

      expect(checkConsoleRuntimeDependencies(tmp)).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns error when a dep is missing package.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-integ-'));
    try {
      // Create all deps intact except host-runtime (no package.json)
      // core
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'principle-tree-ledger.js'), '');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime', 'index.js'), '');
      // install-layout
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'), '');
      // principles-disciple
      fs.mkdirSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist', 'governance-audit.js'), '');
      // @principles/host-runtime without package.json — the broken-shell case
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'dist', 'index.js'), '');

      const err = checkConsoleRuntimeDependencies(tmp);
      expect(err).toContain('host-runtime');
      expect(err).toContain('package.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns error when a dep has package.json but no dist entry (empty shell)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-integ-'));
    try {
      // core intact
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'principle-tree-ledger.js'), '');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime', 'index.js'), '');
      // install-layout intact
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'), '');
      // principles-disciple intact
      fs.mkdirSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist', 'governance-audit.js'), '');
      // host-runtime exists but has no dist/index.js (root entry missing)
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime'));
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'host-runtime', 'package.json'), '{}');

      const err = checkConsoleRuntimeDependencies(tmp);
      expect(err).toContain('host-runtime');
      expect(err).toContain('dist/index.js');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns error when a dep junction is dangling (directory missing)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-integ-'));
    try {
      // Create core, install-layout, principles-disciple; leave host-runtime missing
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'principle-tree-ledger.js'), '');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'core', 'dist', 'runtime', 'index.js'), '');
      fs.mkdirSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'), '');
      fs.mkdirSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'package.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'node_modules', 'principles-disciple', 'dist', 'governance-audit.js'), '');

      const err = checkConsoleRuntimeDependencies(tmp);
      expect(err).toContain('host-runtime');
      expect(err).toContain('package.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── classifyStaleConsoleInstance ────────────────────────────────────────────

describe('classifyStaleConsoleInstance', () => {
  it('flags an instance whose server entry file no longer exists (orphaned fixture)', () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-nonexistent', 'console', 'dist', 'server.js');
    const verdict = classifyStaleConsoleInstance({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    expect(verdict).toEqual({ kind: 'orphaned_entry_removed', pid: 424242, serverEntry: missingEntry });
  });

  it('flags an intact entry whose web bundle is gone (dev-mode server without build:ui)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-entry-'));
    try {
      const entry = path.join(dir, 'pd-console', 'src', 'server', 'index.ts');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, '// fixture');
      const verdict = classifyStaleConsoleInstance({
        pid: 424242, serverEntry: entry, webIndexExists: false,
      });
      expect(verdict).toEqual({ kind: 'web_bundle_missing', pid: 424242, serverEntry: entry });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves an intact console reusable (entry + web bundle present)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-ok-'));
    try {
      const entry = path.join(dir, 'pd-console', 'dist', 'server.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, '// fixture');
      expect(classifyStaleConsoleInstance({
        pid: 424242, serverEntry: entry, webIndexExists: true,
      })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a non-local entry path — a responder must not make us touch a UNC/network share (CWE-73)', () => {
    for (const unc of [
      '\\\\evil-host\\share\\pd-console\\dist\\server.js',
      '//evil-host/share/pd-console/dist/server.js',
      'file:///x/pd-console/dist/server.js',
      'relative/pd-console/dist/server.js',
    ]) {
      expect(classifyStaleConsoleInstance({ pid: 424242, serverEntry: unc, webIndexExists: false })).toBeNull();
    }
  });

  it('does not trust an entry path that does not look like a pd-console server', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-foreign-'));
    try {
      const entry = path.join(dir, 'other-tool', 'server.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, '// fixture');
      expect(classifyStaleConsoleInstance({
        pid: 424242, serverEntry: entry, webIndexExists: false,
      })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a verdict for absent instance, missing pid, or the probe own pid', () => {
    expect(classifyStaleConsoleInstance(undefined)).toBeNull();
    const entry = path.join('x', '.pd', 'runtime', 'console', 'dist', 'server.js');
    expect(classifyStaleConsoleInstance({ pid: process.pid, serverEntry: entry, webIndexExists: false })).toBeNull();
    expect(classifyStaleConsoleInstance({ pid: null, serverEntry: entry, webIndexExists: false })).toBeNull();
  });
});

// ─── planConsoleLaunch: stale console eviction ───────────────────────────────

describe('planConsoleLaunch — stale console eviction', () => {
  afterEach(() => {
    delete (globalThis as any).__mockIsPortInUse;
    delete (globalThis as any).__mockGetProcessIdentity;
    delete (globalThis as any).__mockGetListenPortOwnerPids;
    vi.restoreAllMocks();
  });

  /** Real HTTP responder that is "healthy" at /api/health but 404s the UI — the orphan's exact shape. */
  function serveStaleHealthyConsole(instance: Record<string, unknown>): Promise<{ server: http.Server; port: number }> {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: { overall: 'degraded', instance } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found', message: 'Run npm run build:ui first' }));
    });
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (typeof addr !== 'object' || !addr) throw new Error('no addr');
        resolve({ server, port: addr.port });
      });
    });
  }

  it('evicts an orphaned console whose files were deleted, then binds the preferred port fresh', async () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-e2e-nonexistent', 'console', 'dist', 'server.js');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    let killed = false;
    (globalThis as any).__mockIsPortInUse = async () => !killed;
    // Live cmdline proves pid 424242 runs the reported (deleted) entry, and
    // the OS confirms the same pid owns the listen socket on the port.
    (globalThis as any).__mockGetProcessIdentity = async () => ({ argv: ['node', missingEntry, '--port', String(port)], cwd: null });
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [424242];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => { killed = true; return true; });
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('started');
      expect(result.reused).toBe(false);
      expect(result.replacedStale).toEqual({ kind: 'orphaned_entry_removed', pid: 424242, serverEntry: missingEntry });
      expect(result.port).toBe(port);
      expect(result.reason).toContain('424242');
      expect(killSpy).toHaveBeenCalledWith(424242, 'SIGTERM');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('evicts a console that self-reports its web bundle missing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-dev-'));
    const entry = path.join(dir, 'pd-console', 'dist', 'server.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// fixture');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424243, serverEntry: entry, webIndexExists: false,
    });
    let killed = false;
    (globalThis as any).__mockIsPortInUse = async () => !killed;
    (globalThis as any).__mockGetProcessIdentity = async () => ({ argv: ['node', entry, '--workspace', '/w'], cwd: null });
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [424243];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => { killed = true; return true; });
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('started');
      expect(result.replacedStale).toEqual({ kind: 'web_bundle_missing', pid: 424243, serverEntry: entry });
      expect(killSpy).toHaveBeenCalledWith(424243, 'SIGTERM');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still reuses a healthy console whose instance proves an intact deployment AND the same workspace', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-ok-'));
    const entry = path.join(dir, 'pd-console', 'dist', 'server.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// fixture');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424244, serverEntry: entry, webIndexExists: true, workspaceDir: '/tmp/w',
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('reused');
      expect(result.replacedStale).toBeUndefined();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never evicts nor reuses an intact console bound to a DIFFERENT workspace', async () => {
    // Incident 2026-12-15: an intact healthy console serving another workspace
    // must be left completely alone — not evicted (it is healthy for its own
    // owner), not reused (it cannot show this caller's data).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-other-'));
    const entry = path.join(dir, 'pd-console', 'dist', 'server.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// fixture');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424245, serverEntry: entry, webIndexExists: true, workspaceDir: '/tmp/other-workspace',
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('started');
      expect(result.reused).toBe(false);
      expect(result.port).not.toBe(port);
      expect(result.replacedStale).toBeUndefined();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escalates to SIGKILL and refuses to reuse when eviction cannot free the port', async () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-e2e-nonexistent', 'console', 'dist', 'server.js');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    (globalThis as any).__mockIsPortInUse = async () => true;
    (globalThis as any).__mockGetProcessIdentity = async () => ({ argv: ['node', missingEntry, '--port', String(port)], cwd: null });
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [424242];
    let startClock!: () => void;
    const terminationStarted = new Promise<void>((resolve) => { startClock = resolve; });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM') {
        // Keep the HTTP health probe on real time; only the subsequent
        // mocked port polling needs simulated time.
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        startClock();
      }
      return true;
    });
    try {
      const launch = planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      await Promise.race([terminationStarted, launch]);
      if (vi.isFakeTimers()) await vi.runAllTimersAsync();
      const result = await launch;
      // Port never frees: the stale console is NOT reused, and every fallback
      // port is also busy — the outcome is a structured failure that still
      // names the stale pid, not a silent 404.
      expect(result.status).toBe('failed');
      expect(result.reason).toContain('424242');
      expect(result.nextAction).toContain('424242');
      const signals = killSpy.mock.calls.map((c) => c[1]);
      expect(signals).toContain('SIGTERM');
      expect(signals).toContain('SIGKILL');
    } finally {
      vi.useRealTimers();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('never signals a pid whose live command line does not run the reported entry (crafted responder)', async () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-e2e-nonexistent', 'console', 'dist', 'server.js');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    (globalThis as any).__mockIsPortInUse = async () => true;
    // The responder names pid 424242, but that pid actually runs an
    // unrelated binary — self-reported instance JSON is not proof.
    (globalThis as any).__mockGetProcessIdentity = async () => ({ argv: ['C:\\Tools\\unrelated.exe', '--serve'], cwd: null });
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [424242];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('failed');
      expect(result.reason).toContain('424242');
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never signals a pid whose command line cannot be read (fail closed)', async () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-e2e-nonexistent', 'console', 'dist', 'server.js');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    (globalThis as any).__mockIsPortInUse = async () => true;
    (globalThis as any).__mockGetProcessIdentity = async () => null;
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [424242];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('failed');
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never signals a pid that does not own the listen socket — a responder cannot donate a victim pid', async () => {
    const missingEntry = path.join(os.tmpdir(), 'pd-stale-e2e-nonexistent', 'console', 'dist', 'server.js');
    const { server, port } = await serveStaleHealthyConsole({
      pid: 424242, serverEntry: missingEntry, webIndexExists: null,
    });
    (globalThis as any).__mockIsPortInUse = async () => true;
    // The crafted responder's cmdline claim even matches — but the OS says a
    // different pid owns the socket, so pid 424242 is a victim, not the holder.
    (globalThis as any).__mockGetProcessIdentity = async () => ({ argv: ['node', missingEntry, '--port', String(port)], cwd: null });
    (globalThis as any).__mockGetListenPortOwnerPids = async () => [7777];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
      expect(result.status).toBe('failed');
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Full no-mocks verification: real child process with a relative entry arg,
  // real deleted cwd (procfs ' (deleted)' marker), real /proc identity read,
  // real ss socket-owner query, real SIGTERM. Covers the system path the
  // mock-seam tests cannot.
  it.runIf(process.platform === 'linux')(
    'evicts a console whose cwd was deleted — real /proc, real socket-owner query, real signal',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stale-delcwd-'));
      fs.mkdirSync(path.join(dir, 'console', 'dist'), { recursive: true });
      const entry = path.join(dir, 'console', 'dist', 'server.js');
      fs.writeFileSync(
        entry,
        `require('http').createServer((q,s)=>{` +
          `if(q.url==='/api/health'){s.end(JSON.stringify({success:true,data:{overall:'degraded',` +
          `instance:{pid:process.pid,serverEntry:process.argv[1],webIndexExists:false}}}))}` +
          `else{s.statusCode=404;s.end('{}')}}).listen(0,'127.0.0.1',function(){` +
          `console.log(String(this.address().port))});`,
      );
      const child = childProcessModule.spawn(process.execPath, ['console/dist/server.js'], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const port = await new Promise<number>((resolve, reject) => {
        child.stdout?.once('data', (d: Buffer) => resolve(Number(d.toString().trim())));
        child.once('exit', () => reject(new Error('child exited before binding')));
      });
      // Attach before the kill path — the exit may fire while the launcher is
      // still waiting for the port to free.
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      // The process now runs from a deleted working directory —
      // /proc/<pid>/cwd reads '<dir> (deleted)'.
      fs.rmSync(dir, { recursive: true, force: true });
      try {
        const result = await planConsoleLaunch({ workspaceDir: '/tmp/w', preferredPort: port, host: '127.0.0.1' });
        expect(result.status).toBe('started');
        expect(result.replacedStale?.pid).toBe(child.pid);
        await exited;
        await expect(
          new Promise<void>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            sock.once('connect', () => { sock.destroy(); reject(new Error('port still bound')); });
            sock.once('error', () => resolve());
          }),
        ).resolves.toBeUndefined();
      } finally {
        child.kill('SIGKILL');
      }
    },
    25_000,
  );
});

// ─── procfs cwd sanitization ─────────────────────────────────────────────────

describe('sanitizeProcCwd', () => {
  it('strips the (deleted) marker only when the stripped path is truly gone', () => {
    const gone = path.join(os.tmpdir(), `pd-gone-${process.pid}-${Date.now()}`);
    expect(sanitizeProcCwd(`${gone} (deleted)`)).toBe(gone);
  });

  it('keeps a real directory literally named with a (deleted) suffix', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-realcwd-'));
    const literal = `${base} (deleted)`;
    fs.mkdirSync(literal);
    try {
      // The stripped candidate exists → the marker is part of the real name.
      fs.mkdirSync(base, { recursive: true });
      expect(sanitizeProcCwd(literal)).toBe(literal);
    } finally {
      fs.rmSync(literal, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// ─── probeConsoleHealth: instance block ──────────────────────────────────────

describe('probeConsoleHealth — instance block', () => {
  it('surfaces the responder-reported instance identity', async () => {
    const instance = {
      pid: 7,
      serverEntry: '/x/.pd/runtime/console/dist/server.js',
      webIndexExists: false,
      workspaceDir: '/x/workspace',
    };
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: { instance } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(true);
      expect(h.instance).toEqual(instance);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('parses a missing workspaceDir to null — never reuse-provable (pre-identity builds)', async () => {
    const instance = { pid: 7, serverEntry: '/x/.pd/runtime/console/dist/server.js', webIndexExists: false };
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: { instance } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('no addr');
    try {
      const h = await probeConsoleHealth({ host: '127.0.0.1', port: addr.port });
      expect(h.healthy).toBe(true);
      expect(h.instance).toEqual({ ...instance, workspaceDir: null });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ─── argvMatchesServerEntry ──────────────────────────────────────────────────

describe('argvMatchesServerEntry', () => {
  const entry = '/checkout/packages/pd-console/dist/server.js';

  it('matches an absolute entry argument verbatim', () => {
    expect(argvMatchesServerEntry(['node', entry, '--port', '3100'], entry, null)).toBe(true);
  });

  it('matches an entry path containing spaces — argv boundaries are preserved', () => {
    const spaced = '/home/Alice Smith/.pd/runtime/console/dist/server.js';
    expect(argvMatchesServerEntry(['node', spaced, '--port', '3100'], spaced, null)).toBe(true);
  });

  it('matches a Windows path with backslashes, case-insensitively', () => {
    const winEntry = 'D:\\Users\\用户\\.pd\\runtime\\console\\dist\\server.js';
    const argv = ['D:\\Program Files\\node.exe', 'd:\\users\\用户\\.pd\\runtime\\console\\dist\\server.js', '--port', '3100'];
    expect(argvMatchesServerEntry(argv, winEntry, null)).toBe(true);
  });

  it('resolves a relative dev entry against the live process cwd (npm run dev)', () => {
    const abs = '/checkout/packages/pd-console/src/server/index.ts';
    const cwd = '/checkout/packages/pd-console';
    expect(argvMatchesServerEntry(['node', 'src/server/index.ts', '--port', '3100'], abs, cwd)).toBe(true);
    expect(argvMatchesServerEntry(['node', './src/server/index.ts'], abs, cwd)).toBe(true);
  });

  it('refuses a relative arg whose live cwd resolves elsewhere — no loose suffix when cwd is known', () => {
    const abs = '/checkout/packages/pd-console/src/server/index.ts';
    // Same-shaped relative arg, but the process actually lives in /tmp/other —
    // it is a victim named by a crafted responder, not our console.
    expect(argvMatchesServerEntry(['node', 'src/server/index.ts'], abs, '/tmp/other')).toBe(false);
  });

  it('accepts a strict suffix path only when the OS cannot report the cwd', () => {
    const abs = '/checkout/packages/pd-console/src/server/index.ts';
    expect(argvMatchesServerEntry(['npm', 'run', 'dev', '--', 'node', 'src/server/index.ts'], abs, null)).toBe(true);
  });

  it('refuses a bare basename token — filename alone is not proof', () => {
    expect(argvMatchesServerEntry(['node', 'server.js', '--port', '3100'], entry, null)).toBe(false);
  });

  it('refuses argv running an unrelated binary', () => {
    expect(argvMatchesServerEntry(['C:\\Tools\\unrelated.exe', '--serve'], entry, null)).toBe(false);
  });
});

// ─── socket owner address matching + parsers ─────────────────────────────────

describe('socketAddrAnswersHost', () => {
  it('matches the exact probed address', () => {
    expect(socketAddrAnswersHost('127.0.0.1', '127.0.0.1')).toBe(true);
    expect(socketAddrAnswersHost('::1', '::1')).toBe(true);
  });

  it('refuses a different local address on the same port', () => {
    expect(socketAddrAnswersHost('127.0.0.2', '127.0.0.1')).toBe(false);
    expect(socketAddrAnswersHost('127.0.0.1', '::1')).toBe(false);
  });

  it('treats 0.0.0.0 as IPv4-only wildcard and :: as covering loopback probes', () => {
    expect(socketAddrAnswersHost('0.0.0.0', '127.0.0.1')).toBe(true);
    expect(socketAddrAnswersHost('0.0.0.0', '::1')).toBe(false);
    expect(socketAddrAnswersHost('::', '127.0.0.1')).toBe(true);
    expect(socketAddrAnswersHost('[::]', '::1')).toBe(true);
  });
});

describe('listen-owner parsers', () => {
  const ssFixture = [
    'LISTEN 0      511        127.0.0.1:3100       0.0.0.0:*    users:(("node",pid=111,fd=22))',
    'LISTEN 0      511        127.0.0.2:3100       0.0.0.0:*    users:(("node",pid=222,fd=22))',
    'LISTEN 0      511              [::]:3100          [::]:*    users:(("node",pid=333,fd=22))',
  ].join('\n');

  it('ss: only the owner bound on the probed address counts', () => {
    // A victim on 127.0.0.2 (or the wildcard) must not be donated to a kill.
    expect(parseSsListenOwners(ssFixture, 3100, '127.0.0.1')).toEqual([111, 333]);
    expect(parseSsListenOwners(ssFixture, 3100, '::1')).toEqual([333]);
  });

  it('lsof: parses owner pid with address filtering', () => {
    const lsofFixture = [
      'COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
      'node      111 user   22u  IPv4 0xdeadbeef      0t0  TCP 127.0.0.1:3100 (LISTEN)',
      'node      222 user   22u  IPv4 0xbeefdead      0t0  TCP 127.0.0.2:3100 (LISTEN)',
    ].join('\n');
    expect(parseLsofListenOwners(lsofFixture, 3100, '127.0.0.1')).toEqual([111]);
  });

  it('Get-NetTCPConnection CSV: LocalAddress + OwningProcess filtered by host', () => {
    const csv = [
      '"LocalAddress","OwningProcess"',
      '"127.0.0.1","111"',
      '"::1","222"',
      '"0.0.0.0","333"',
    ].join('\r\n');
    expect(parseNetTcpOwners(csv, '127.0.0.1')).toEqual([111, 333]);
    expect(parseNetTcpOwners(csv, '::1')).toEqual([222]);
  });
});
