// Registry exact-version contract tests (SPEC v1.2 §18/§19 / §31 T1, T17-T20).
//
// T1/T17-T19 are additionally proven LIVE against registry.npmjs.org in the
// implementation PR evidence (see docs/release/changesets-cutover-migration.md);
// these tests pin the contract deterministically with an injected fetch.

import { describe, expect, it } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELEASE_DIR = path.resolve(HERE, '..', 'release');

async function loadClient() {
  return await import(pathToFileURL(path.join(RELEASE_DIR, 'lib', 'registry-client.mjs')).href);
}

async function loadPendingWindow() {
  return await import(pathToFileURL(path.join(RELEASE_DIR, 'lib', 'pending-window.mjs')).href) as {
    rangeHasRegistryMatch: (r: string, v: string[]) => boolean;
    changelogHasVersion: (text: string | null, version?: string) => boolean;
    decidePending: (a: {
      range: string;
      registryVersions?: string[];
      workspaceVersion?: string;
      changelogText?: string | null;
    }) => 'published' | 'pending' | 'broken';
  };
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('registry client: exact-version semantics', () => {
  it('404 packument => null (package absent), not an error', async () => {
    const { fetchPackument } = await loadClient();
    const out = await fetchPackument('@principles/never-existed', { fetchImpl: async () => jsonResponse(404, {}), attempts: 1 });
    expect(out).toBeNull();
  });

  it('5xx is a retryable REGISTRY_ERROR, never interpreted as absent (T20)', async () => {
    const { fetchPackument } = await loadClient();
    let calls = 0;
    await expect(
      fetchPackument('@principles/core', {
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse(503, {});
        },
        attempts: 3,
        delayMs: 1,
      }),
    ).rejects.toThrow(/HTTP 503/);
    expect(calls).toBe(3);
  });

  it('network failure is a bounded retry, then an error', async () => {
    const { fetchExactManifest } = await loadClient();
    let calls = 0;
    await expect(
      fetchExactManifest('@principles/core', '1.0.0', {
        fetchImpl: async () => {
          calls += 1;
          throw new Error('ECONNREFUSED');
        },
        attempts: 2,
        delayMs: 1,
      }),
    ).rejects.toThrow(/network failure/);
    expect(calls).toBe(2);
  });

  it('malformed JSON is an error, not absent', async () => {
    const { fetchPackument } = await loadClient();
    await expect(
      fetchPackument('@principles/core', {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        }),
        attempts: 1,
      }),
    ).rejects.toThrow(/malformed JSON/);
  });

  it('classifyPresence: MATCH / CONFLICT / UNVERIFIED matrix (T18/T19)', async () => {
    const { classifyPresence } = await loadClient();
    const SHA = 'a'.repeat(40);
    expect(classifyPresence(null, { expectGitHead: SHA })).toBe('ABSENT');
    expect(classifyPresence({ gitHead: SHA }, { expectGitHead: SHA })).toBe('PRESENT_MATCH');
    expect(classifyPresence({ gitHead: 'b'.repeat(40) }, { expectGitHead: SHA })).toBe('PRESENT_CONFLICT');
    expect(classifyPresence({ gitHead: null }, { expectGitHead: SHA })).toBe('PRESENT_UNVERIFIED');
    expect(classifyPresence({ gitHead: SHA }, {})).toBe('PRESENT_UNVERIFIED');
  });
});

describe('pending-window: registry range matching (caret/tilde/exact)', () => {
  it('matches across minors for caret, within minor for tilde, exact otherwise', async () => {
    const lib = await loadPendingWindow();
    // The registry never published 1.74.1 — caret still matches later minors.
    expect(lib.rangeHasRegistryMatch('^1.74.1', ['1.74.0', '1.152.10', '1.286.0'])).toBe(true);
    expect(lib.rangeHasRegistryMatch('^1.74.1', ['1.74.0'])).toBe(false);
    expect(lib.rangeHasRegistryMatch('~1.74.1', ['1.74.0'])).toBe(false);
    expect(lib.rangeHasRegistryMatch('~1.74.1', ['1.74.2', '1.75.0'])).toBe(true);
    expect(lib.rangeHasRegistryMatch('1.74.1', ['1.74.1'])).toBe(true);
    expect(lib.rangeHasRegistryMatch('1.74.1', ['1.74.2'])).toBe(false);
    expect(lib.rangeHasRegistryMatch('^0.2.0', ['0.2.6'])).toBe(true);
    expect(lib.rangeHasRegistryMatch('^1.74.1', ['2.0.0'])).toBe(false);
  });
});

describe('pending-window: changelogHasVersion (Version PR materialization proof)', () => {
  it('matches only the changesets `## <version>` heading form, not brackets/prefixes', async () => {
    const { changelogHasVersion } = await loadPendingWindow();
    const log = ['# Changelog', '', '## 1.287.0', '', '### Patch Changes', '', '- fix', '', '## [0.1.0] - 2026-04-17', ''].join('\n');
    expect(changelogHasVersion(log, '1.287.0')).toBe(true);
    // Legacy/manual bracket headings are never treated as materialization proof.
    expect(changelogHasVersion(log, '0.1.0')).toBe(false);
    // A substring of a larger version is not a match (1.287.0 must not match 1.287.0.1-style text).
    expect(changelogHasVersion('## 1.287.10\n', '1.287.1')).toBe(false);
    expect(changelogHasVersion(null, '1.287.0')).toBe(false);
    expect(changelogHasVersion('# Changelog', undefined)).toBe(false);
  });
});

describe('pending-window: decidePending (published / pending / broken)', () => {
  it('classifies a range that resolves on the registry as published', async () => {
    const { decidePending } = await loadPendingWindow();
    expect(
      decidePending({ range: '^1.74.1', registryVersions: ['1.74.1', '1.286.0'], workspaceVersion: '1.286.0', changelogText: '## 1.286.0' }),
    ).toBe('published');
  });

  it('registry-absent + workspace version + changelog materialization => pending', async () => {
    const { decidePending } = await loadPendingWindow();
    expect(
      decidePending({ range: '^1.287.0', registryVersions: ['1.286.0'], workspaceVersion: '1.287.0', changelogText: '## 1.287.0\n\n### Patch Changes' }),
    ).toBe('pending');
  });

  it('a mistyped version equal to the workspace value but NOT materialized fails loud (broken)', async () => {
    const { decidePending } = await loadPendingWindow();
    // The old bug this guards: 9.9.9 with workspace version 9.9.9 but no
    // Version PR changelog entry must NOT be read as a future publish window.
    expect(
      decidePending({ range: '^9.9.9', registryVersions: ['1.286.0'], workspaceVersion: '9.9.9', changelogText: '# Changelog\n\n## 1.286.0' }),
    ).toBe('broken');
  });

  it('registry-absent + workspace version present but no changelog heading => broken', async () => {
    const { decidePending } = await loadPendingWindow();
    expect(
      decidePending({ range: '^1.287.0', registryVersions: [], workspaceVersion: '1.287.0', changelogText: '# Changelog\n\n## [0.1.0] - date' }),
    ).toBe('broken');
  });

  it('registry-absent + range does not equal the workspace version => broken', async () => {
    const { decidePending } = await loadPendingWindow();
    expect(
      decidePending({ range: '^2.0.0', registryVersions: ['1.286.0'], workspaceVersion: '1.287.0', changelogText: '## 1.287.0' }),
    ).toBe('broken');
  });

  it('registry-absent + unknown workspace package => broken', async () => {
    const { decidePending } = await loadPendingWindow();
    expect(
      decidePending({ range: '^1.287.0', registryVersions: [], workspaceVersion: undefined, changelogText: null }),
    ).toBe('broken');
  });
});

describe('registry-exact CLI: LOCAL_BEHIND_REGISTRY (T1 baseline gate)', () => {
  it('committed version behind the registry latest exits 6, not 0', async () => {
    const CLI = path.join(RELEASE_DIR, 'registry-exact.mjs');
    // Serve a packument whose latest is 9.9.9 while the caller asks about 1.0.0.
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          'dist-tags': { latest: '9.9.9' },
          versions: {
            '1.0.0': { name: 'x', version: '1.0.0', gitHead: 'c'.repeat(40) },
          },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [CLI, '@principles/core', '1.0.0', '--expect-git-head', 'c'.repeat(40)],
          {
            env: {
              ...process.env,
              PD_RELEASE_REGISTRY: `http://127.0.0.1:${port}`,
              PD_RELEASE_RETRY_DELAY_MS: '1',
            },
          },
          (err, stdout) => {
            if (err && (err as { code?: number }).code !== 6) reject(err);
            else resolve({ stdout: String(stdout) });
          },
        );
        void child;
      });
      expect(stdout).toContain('LOCAL_BEHIND_REGISTRY');
      expect(stdout).toContain('9.9.9');
    } finally {
      server.close();
    }
  });
});

// PRI-1103: a cohort query must not read a cached packument. `?write=true` is
// the mechanism npm's own client documents for "give me the current value";
// the no-cache headers are a complement, never the sole argument.
describe('registry client: cohort freshness', () => {
  it('fresh packument reads append ?write=true and no-cache headers without disturbing the scoped path', async () => {
    const { fetchPackument } = await loadClient();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const out = await fetchPackument('@principles/core', {
      fresh: true,
      attempts: 1,
      fetchImpl: async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers });
        return jsonResponse(200, { 'dist-tags': { latest: '1.0.0' }, versions: {} });
      },
    });

    expect(out).not.toBeNull();
    const parsed = new URL(seen[0].url);
    expect(parsed.pathname).toBe('/@principles/core');
    expect(parsed.searchParams.get('write')).toBe('true');
    expect(seen[0].headers['cache-control']).toBe('no-cache');
    expect(seen[0].headers.pragma).toBe('no-cache');
  });

  it('ordinary packument reads keep the existing default behaviour', async () => {
    const { fetchPackument } = await loadClient();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    await fetchPackument('@principles/core', {
      attempts: 1,
      fetchImpl: async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers });
        return jsonResponse(200, { 'dist-tags': { latest: '1.0.0' }, versions: {} });
      },
    });

    const parsed = new URL(seen[0].url);
    expect(parsed.searchParams.has('write')).toBe(false);
    expect(seen[0].headers['cache-control']).toBeUndefined();
  });

  it('fresh exact-manifest reads append ?write=true and no-cache headers without disturbing the scoped version path', async () => {
    const { fetchExactManifest } = await loadClient();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const out = await fetchExactManifest('@principles/core', '14.2.1', {
      fresh: true,
      attempts: 1,
      fetchImpl: async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers });
        return jsonResponse(200, { name: '@principles/core', version: '14.2.1' });
      },
    });

    expect(out).not.toBeNull();
    const parsed = new URL(seen[0].url);
    expect(parsed.pathname).toBe('/@principles/core/14.2.1');
    expect(parsed.searchParams.get('write')).toBe('true');
    expect(seen[0].headers['cache-control']).toBe('no-cache');
    expect(seen[0].headers.pragma).toBe('no-cache');
  });

  it('ordinary exact-manifest reads keep the existing default behaviour', async () => {
    const { fetchExactManifest } = await loadClient();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    await fetchExactManifest('@principles/core', '14.2.1', {
      attempts: 1,
      fetchImpl: async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers });
        return jsonResponse(200, { name: '@principles/core', version: '14.2.1' });
      },
    });

    const parsed = new URL(seen[0].url);
    expect(parsed.pathname).toBe('/@principles/core/14.2.1');
    expect(parsed.searchParams.has('write')).toBe(false);
    expect(seen[0].headers['cache-control']).toBeUndefined();
  });
});
